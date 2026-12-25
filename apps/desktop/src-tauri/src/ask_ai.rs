//! Ask AI's commands: preview, share, stop, check an answer and keep the record.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use talaris_core::ask::{
    self, Answer, AskRecord, CheckedFinding, Found, Hiding, Scope, Share, ShareRecord, ShareRequest,
};
use talaris_core::manifest::Manifest;
use talaris_core::transcript::Review;
use tauri::{AppHandle, Manager, State};

use crate::ask_share::{Active, unix_ms};
use crate::commands::{AppState, current_my_words};
use crate::storage::{ensure_safe_jobs_root, resolve_job_dir};

/// Installed through Claude's own screens; Talaris writes nothing of Claude's.
const EXTENSION_FILE: &str = "Talaris.mcpb";
const READER_ADDED: &str = "claude-reader-added";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiApp {
    Claude,
    Other,
}

impl AiApp {
    fn name(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Other => "Another AI",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ActiveDto {
    app: String,
    record_id: String,
    ends_unix_ms: u64,
    /// The interview being shared, which may be another one.
    job_id: String,
}

#[derive(Debug, Serialize)]
pub struct AskStatusDto {
    record: AskRecord,
    findings: Vec<CheckedFinding>,
    active: Option<ActiveDto>,
    reader_added: bool,
}

fn job_dir(state: &AppState, job_id: &str) -> Result<PathBuf, String> {
    resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, job_id)
}

fn load_review(state: &AppState, dir: &Path) -> Result<Review, String> {
    Review::load_hiding(dir, &current_my_words(state)).map_err(|e| e.to_string())
}

fn status(state: &AppState, job_id: &str) -> Result<AskStatusDto, String> {
    let dir = job_dir(state, job_id)?;
    let record = AskRecord::load(&dir).map_err(|e| e.to_string())?;
    let findings = match &record.answer {
        Some(answer) => {
            ask::check_findings(&load_review(state, &dir)?, &answer.hidden, &answer.findings)
        }
        None => Vec::new(),
    };
    Ok(AskStatusDto {
        findings,
        active: state.asks.current().map(|a| ActiveDto {
            app: a.app,
            record_id: a.record_id,
            ends_unix_ms: a.ends_unix_ms,
            job_id: a.job_id,
        }),
        reader_added: state.app_root.join(READER_ADDED).is_file(),
        record,
    })
}

fn share(state: &AppState, dir: &Path, request: &ShareRequest) -> Result<Share, String> {
    let manifest = Manifest::load(dir).map_err(|e| e.to_string())?;
    ask::build_share(&load_review(state, dir)?, &manifest, request).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ask_status(state: State<'_, AppState>, job_id: String) -> Result<AskStatusDto, String> {
    status(&state, &job_id)
}

#[tauri::command]
pub fn ask_preview(
    state: State<'_, AppState>,
    job_id: String,
    request: ShareRequest,
) -> Result<Share, String> {
    share(&state, &job_dir(&state, &job_id)?, &request)
}

/// What the student ticked before the button came on.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Agreed {
    consent: bool,
    training_off: bool,
    read_to_end: bool,
}

#[tauri::command]
pub fn ask_start(
    state: State<'_, AppState>,
    job_id: String,
    app: AiApp,
    request: ShareRequest,
    shown: String,
    agreed: Agreed,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    if AskRecord::load(&dir).map_err(|e| e.to_string())?.keep_on_pc {
        return Err("This interview stays on this PC".into());
    }
    if !agreed.consent || !agreed.training_off {
        return Err("Tick what this person agreed to and the training setting".into());
    }
    if request.scope == Scope::Whole && !agreed.read_to_end {
        return Err("Read the text to its end".into());
    }
    // Taken before the text is built, so a name hidden in between ends the share.
    let hiding = Hiding::now(&dir, &current_my_words(&state)).map_err(|e| e.to_string())?;
    let share = share(&state, &dir, &request)?;
    if share.text != shown {
        return Err("The text changed. Read it again.".into());
    }
    if app == AiApp::Claude {
        if !claude_installed() {
            return Err("no_app".into());
        }
        if !online() {
            return Err("offline".into());
        }
        state
            .asks
            .listen(&crate::ask_pipe::pipe_name())
            .map_err(|_| {
                "Claude cannot reach Talaris. Close any other copy of Talaris and try again."
                    .to_string()
            })?;
    } else {
        let copied = crate::clipboard::copy_privately(&share.text);
        if !copied.ok {
            return Err(copied.message);
        }
    }

    let at = unix_ms();
    let id = at.to_string();
    AskRecord::update(&dir, |record| {
        record.shares.push(ShareRecord {
            id: id.clone(),
            app: app.name().into(),
            at_unix_ms: at,
            scope: request.scope,
            passages: share.passages,
            hidden: share.hidden,
            text: share.text.clone(),
            terms: request.hidden.clone(),
            read: app == AiApp::Other,
        });
    })
    .map_err(|e| e.to_string())?;

    if app == AiApp::Claude {
        state.asks.start(Active::new(
            &job_id,
            &dir,
            &id,
            app.name(),
            &share.text,
            &request.hidden,
            hiding,
        ));
        if let Err(error) = open(&claude_link(&share.question)) {
            state.asks.stop();
            let _ = AskRecord::update(&dir, |record| record.shares.retain(|s| s.id != id));
            return Err(error);
        }
    }
    status(&state, &job_id)
}

#[tauri::command]
pub fn ask_stop(state: State<'_, AppState>, job_id: String) -> Result<AskStatusDto, String> {
    state.asks.stop();
    status(&state, &job_id)
}

/// Opens Claude on the question again, while its share is still on.
#[tauri::command]
pub fn ask_reopen(state: State<'_, AppState>) -> Result<(), String> {
    let active = state.asks.current().ok_or("Nothing is shared")?;
    let question = active
        .text
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("Question: "))
        .unwrap_or_default();
    open(&claude_link(question))
}

/// Claude's own download page, in the student's browser.
#[tauri::command]
pub fn ask_get_claude() -> Result<(), String> {
    open("https://claude.com/download")
}

#[tauri::command]
pub fn ask_keep(
    state: State<'_, AppState>,
    job_id: String,
    keep: bool,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    AskRecord::update(&dir, |record| record.keep_on_pc = keep).map_err(|e| e.to_string())?;
    if keep {
        state.asks.stop_job(&job_id);
    }
    status(&state, &job_id)
}

/// An answer copied back from any AI.
#[tauri::command]
pub fn ask_paste(
    state: State<'_, AppState>,
    job_id: String,
    answer: String,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    let findings = ask::parse_answer(&answer);
    if findings.is_empty() {
        return Err("No quotes found. Copy the whole answer, with its quotation marks.".into());
    }
    AskRecord::update(&dir, |record| {
        // The answer is checked with what was hidden in the text it answers.
        let hidden = record
            .shares
            .iter()
            .rev()
            .find(|s| s.app == AiApp::Other.name())
            .map(|s| s.terms.clone())
            .unwrap_or_default();
        record.answer = Some(Answer {
            app: AiApp::Other.name().into(),
            at_unix_ms: unix_ms(),
            findings,
            hidden,
        });
    })
    .map_err(|e| e.to_string())?;
    status(&state, &job_id)
}

/// Remembers a passage the student opened from an answer.
#[tauri::command]
pub fn ask_found(
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    let review = load_review(&state, &dir)?;
    let (Some(first), Some(last)) = (review.words.get(first), review.words.get(last)) else {
        return Err("That passage is no longer there".into());
    };
    let (start_ms, end_ms) = (first.start_ms, last.end_ms);
    AskRecord::update(&dir, |record| {
        let app = record
            .answer
            .as_ref()
            .map_or_else(String::new, |a| a.app.clone());
        if !record
            .found
            .iter()
            .any(|f| f.start_ms == start_ms && f.end_ms == end_ms)
        {
            record.found.push(Found {
                start_ms,
                end_ms,
                app,
            });
        }
    })
    .map_err(|e| e.to_string())?;
    status(&state, &job_id)
}

#[derive(Debug, Serialize)]
pub struct ReaderDto {
    /// Claude was handed the file itself.
    opened: bool,
    path: String,
}

/// Puts the reader's file where the student can give it to Claude.
#[tauri::command]
pub fn ask_add_to_claude(app: AppHandle, state: State<'_, AppState>) -> Result<ReaderDto, String> {
    if !claude_installed() {
        return Err("no_app".into());
    }
    // A test run keeps the file with its own data.
    let folder = match std::env::var_os("TALARIS_DATA_DIR") {
        Some(_) => state.app_root.clone(),
        None => app.path().download_dir().map_err(|e| e.to_string())?,
    };
    let path = folder.join(EXTENSION_FILE);
    write_extension(&path)?;
    std::fs::write(state.app_root.join(READER_ADDED), b"").map_err(|e| e.to_string())?;
    let opened = opens_extensions() && open(&path.to_string_lossy()).is_ok();
    if !opened {
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(ReaderDto {
        opened,
        path: path.display().to_string(),
    })
}

pub fn write_extension(path: &Path) -> Result<(), String> {
    let files = [
        (
            "manifest.json",
            include_str!("../../../claude-extension/manifest.json"),
        ),
        (
            "server/index.js",
            include_str!("../../../claude-extension/server/index.js"),
        ),
    ];
    let failed = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
    let mut zip = zip::ZipWriter::new(std::fs::File::create(path).map_err(|e| failed(&e))?);
    for (name, content) in files {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .map_err(|e| failed(&e))?;
        zip.write_all(content.as_bytes()).map_err(|e| failed(&e))?;
    }
    zip.finish().map_err(|e| failed(&e))?;
    Ok(())
}

/// The published link that opens a new chat with the question typed in. The
/// student presses Send.
fn claude_link(question: &str) -> String {
    let prompt = format!(
        "Use Talaris to read the interview I shared. {question} Give up to 5 findings, each with \
         word-for-word quotes, then save them to Talaris."
    );
    let mut link = String::from("claude://claude.ai/new?q=");
    for byte in prompt.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            link.push(byte as char);
        } else {
            link.push_str(&format!("%{byte:02X}"));
        }
    }
    link
}

/// What Windows would run for a link scheme or a file type.
fn associated(of: &str, protocol: bool) -> Option<String> {
    use windows::Win32::UI::Shell::{
        ASSOCF_IS_PROTOCOL, ASSOCF_NONE, ASSOCSTR_FRIENDLYAPPNAME, AssocQueryStringW,
    };
    use windows::core::{HSTRING, PWSTR};

    let flags = if protocol {
        ASSOCF_IS_PROTOCOL
    } else {
        ASSOCF_NONE
    };
    let of = HSTRING::from(of);
    let mut buffer = [0u16; 512];
    let mut length = buffer.len() as u32;
    unsafe {
        AssocQueryStringW(
            flags,
            ASSOCSTR_FRIENDLYAPPNAME,
            &of,
            None,
            Some(PWSTR(buffer.as_mut_ptr())),
            &mut length,
        )
    }
    .is_ok()
    .then(|| String::from_utf16_lossy(&buffer[..(length as usize).saturating_sub(1)]))
}

fn claude_installed() -> bool {
    associated("claude", true).is_some()
}

/// Whether double-clicking the extension file would reach Claude. Without a
/// handler Windows answers with its own "Open with" picker.
fn opens_extensions() -> bool {
    associated(".mcpb", false).is_some_and(|name| name.contains("Claude"))
}

/// Windows' own reading of its connection. Talaris opens none to find out.
fn online() -> bool {
    use windows::Networking::Connectivity::{NetworkConnectivityLevel, NetworkInformation};
    match NetworkInformation::GetInternetConnectionProfile() {
        Ok(profile) => profile.GetNetworkConnectivityLevel().map_or(true, |level| {
            level == NetworkConnectivityLevel::InternetAccess
        }),
        Err(_) => false,
    }
}

fn open(target: &str) -> Result<(), String> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{HSTRING, w};

    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(target),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    // ShellExecute reports failure as a number of 32 or less.
    if result.0 as isize > 32 {
        Ok(())
    } else {
        Err("Claude did not open".into())
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use super::*;

    /// Intent: TALA-62, Claude gets one small reader that opens in its own app
    /// through its published link, with the question already typed.
    #[test]
    fn the_extension_and_the_link_are_what_claude_takes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(EXTENSION_FILE);
        write_extension(&path).unwrap();
        let mut zip = zip::ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
        let mut manifest = String::new();
        zip.by_name("manifest.json")
            .unwrap()
            .read_to_string(&mut manifest)
            .unwrap();
        let manifest: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        let entry = manifest["server"]["entry_point"].as_str().unwrap();
        assert!(zip.by_name(entry).is_ok());
        assert_eq!(
            claude_link("Do my quotes hold up? 50% & more"),
            "claude://claude.ai/new?q=Use%20Talaris%20to%20read%20the%20interview%20I%20shared.%20\
             Do%20my%20quotes%20hold%20up%3F%2050%25%20%26%20more%20Give%20up%20to%205%20findings%2C%20\
             each%20with%20word-for-word%20quotes%2C%20then%20save%20them%20to%20Talaris."
        );
    }
}
