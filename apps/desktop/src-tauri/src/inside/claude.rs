//! Claude Code, asked once through `claude -p` with nothing it can do but
//! answer. Talaris reads none of its credentials, files or notes: it takes the
//! answer and the kind of error from its output, and drops the rest.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc::{RecvTimeoutError, sync_channel};
use std::time::Instant;

use serde_json::Value;

use super::{Failed, Held, LIMIT, LOST, Program, TICK, Watch, hidden, quiet, signed_in};

/// Claude Code reads no more than this from a pipe.
const INPUT: usize = 10 * 1024 * 1024;
/// Far past any answer; a program that writes this much is stopped.
const OUTPUT: u64 = 16 * 1024 * 1024;
/// The first version that knows `--permission-prompts none`.
const OLDEST: (u64, u64, u64) = (2, 1, 259);

/// Every tool, add-on and saved copy off. `--safe-mode` leaves out the person's
/// hooks, instructions and add-ons while keeping their sign-in, which `--bare`
/// would not.
const FLAGS: [&str; 17] = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--no-session-persistence",
    "--safe-mode",
    "--tools",
    "",
    "--disallowedTools",
    "*",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--permission-prompts",
    "none",
    "--max-turns",
    "1",
];

/// Replaces Claude Code's own instructions, which name this PC's folders.
const SYSTEM: &str = "Answer from the text you are given. You have no tools and no files.";

/// `--safe-mode` still applies the `env` block of the person's own settings,
/// which can send what is asked to a telemetry address of theirs. Settings
/// given here win over it.
const SETTINGS: &str = r#"{"disableAllHooks":true,"env":{"CLAUDE_CODE_ENABLE_TELEMETRY":"0","ENABLE_BETA_TRACING_DETAILED":"0","OTEL_LOG_USER_PROMPTS":"0"}}"#;

const ENVIRONMENT: [(&str, &str); 3] = [
    ("CLAUDE_CODE_DISABLE_ARTIFACT", "1"),
    // No calls beyond the question itself.
    ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
    // Keeps the folder's path, and so the account's name, out of the question.
    ("CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO", "1"),
];

/// What must hold before any text leaves.
pub struct Rules<'a> {
    /// The program is the one Anthropic signed.
    pub signed: &'a dyn Fn(&Path) -> bool,
    /// An organisation's settings apply here. Its hooks run in safe mode too.
    pub managed: &'a dyn Fn() -> bool,
}

pub const RULES: Rules<'static> = Rules {
    signed: &signed_by_anthropic,
    managed: &managed_here,
};

pub(super) fn sign_in(
    program: &Program,
    folder: &Path,
    rules: &Rules<'_>,
    stopped: &dyn Fn() -> bool,
) -> Result<(), Failed> {
    check(program, folder, rules, stopped)?;
    super::sign_in_console(
        program,
        folder,
        &["auth", "login"],
        &["auth", "status"],
        stopped,
    )
}

fn check(
    program: &Program,
    folder: &Path,
    rules: &Rules<'_>,
    stopped: &dyn Fn() -> bool,
) -> Result<(), Failed> {
    if !(rules.signed)(&program.path) {
        return Err(Failed::Unverified);
    }
    if version(program, folder, stopped)? < OLDEST {
        return Err(Failed::Outdated);
    }
    Ok(())
}

fn version(
    program: &Program,
    folder: &Path,
    stopped: &dyn Fn() -> bool,
) -> Result<(u64, u64, u64), Failed> {
    let mut command = quiet(program, &["--version"], folder);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut held = Held::start(command, hidden())?;
    let output = held.child.stdout.take().ok_or(Failed::Other)?;
    // One short line: it cannot fill the pipe and hold the program up.
    let succeeded = held.ended(Instant::now() + LIMIT, stopped)?;
    // Whatever it left running may hold the pipe open.
    drop(held);
    if !succeeded {
        return Err(Failed::Other);
    }
    let mut words = String::new();
    output
        .take(256)
        .read_to_string(&mut words)
        .map_err(|_| Failed::Other)?;
    let mut parts = words
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .split('.')
        .map(|part| part.parse::<u64>().map_err(|_| Failed::Other));
    let mut next = || parts.next().unwrap_or(Err(Failed::Other));
    Ok((next()?, next()?, next()?))
}

/// What the program has said so far.
#[derive(Default)]
struct Said {
    wrote: bool,
    /// The kind of error its own message carried.
    error: Option<String>,
    /// It could not reach the service.
    unreached: bool,
    /// When a used-up plan opens again.
    resets_unix_ms: Option<u64>,
    result: Option<Result<String, Failed>>,
}

pub fn ask(
    program: &Program,
    folder: &Path,
    text: &str,
    rules: &Rules<'_>,
    watch: &Watch<'_>,
) -> Result<String, Failed> {
    if text.len() > INPUT {
        return Err(Failed::TooLong);
    }
    if (rules.managed)() {
        return Err(Failed::Managed);
    }
    check(program, folder, rules, watch.stopped)?;
    // Asked first, so that no text is handed to a signed-out program.
    signed_in(program, folder, &["auth", "status"], watch.stopped)?;

    let mut command = quiet(program, &FLAGS, folder);
    command
        .args(["--system-prompt", SYSTEM, "--settings", SETTINGS])
        .envs(ENVIRONMENT)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Its own notes can name the account.
        .stderr(Stdio::null());
    let mut held = Held::start(command, hidden())?;
    let mut input = held.child.stdin.take().ok_or(Failed::Other)?;
    let output = held.child.stdout.take().ok_or(Failed::Other)?;
    let ends = Instant::now() + LIMIT;

    let (sender, lines) = sync_channel(64);
    std::thread::spawn(move || {
        for line in BufReader::new(output.take(OUTPUT)).split(b'\n') {
            let Ok(line) = line else { break };
            if sender.send(line).is_err() {
                break;
            }
        }
    });

    (watch.leaving)().map_err(|()| Failed::Stopped)?;
    let text = text.to_owned();
    // Written beside the reading, so a program that stops taking it cannot hold
    // Stop or the time limit. Dropping the pipe ends the input.
    let writer = std::thread::spawn(move || {
        input
            .write_all(text.as_bytes())
            .and_then(|()| input.flush())
            .is_ok()
    });

    let mut said = Said::default();
    let mut read = 0;
    let mut lost: Option<Instant> = None;
    loop {
        if (watch.stopped)() {
            return Err(Failed::Stopped);
        }
        if lost.is_some_and(|since| since.elapsed() >= LOST) {
            return Err(Failed::Offline);
        }
        if Instant::now() >= ends {
            return Err(Failed::Other);
        }
        let line = match lines.recv_timeout(TICK) {
            Ok(line) => line,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        read += line.len() as u64 + 1;
        if read >= OUTPUT {
            return Err(Failed::Other);
        }
        let Ok(message) = serde_json::from_slice::<Value>(&line) else {
            return Err(Failed::Other);
        };
        take(&message, &mut said, &mut lost, watch)?;
    }

    let succeeded = held.ended(ends, watch.stopped)?;
    // Whatever it left running may hold the input, and the writer with it.
    drop(held);
    let wrote_all = writer.join().unwrap_or(false);
    match said.result {
        Some(Ok(answer)) if succeeded && wrote_all => Ok(answer),
        Some(Err(why)) => Err(why),
        _ => Err(Failed::Other),
    }
}

/// One line of the program's output.
fn take(
    message: &Value,
    said: &mut Said,
    lost: &mut Option<Instant>,
    watch: &Watch<'_>,
) -> Result<(), Failed> {
    let writing = |said: &mut Said, words: &Value| {
        if words.as_str().is_some_and(|words| !words.is_empty())
            && !std::mem::replace(&mut said.wrote, true)
        {
            (watch.writing)();
        }
    };
    match message["type"].as_str() {
        Some("system") => match message["subtype"].as_str() {
            Some("init") => {
                for given in ["tools", "mcp_servers"] {
                    if message[given].as_array().is_none_or(|all| !all.is_empty()) {
                        return Err(Failed::Refused);
                    }
                }
            }
            Some("api_retry") if message["error_status"].is_null() => {
                said.unreached = true;
                lost.get_or_insert_with(Instant::now);
            }
            // A hook ran although none may.
            Some("hook_started" | "hook_progress" | "hook_response") => {
                return Err(Failed::Managed);
            }
            _ => {}
        },
        Some("stream_event") => {
            let event = &message["event"];
            if event["type"] == "content_block_start" {
                words_only(&event["content_block"])?;
            }
            if event["delta"]["type"] == "text_delta" {
                *lost = None;
                writing(said, &event["delta"]["text"]);
            }
        }
        Some("assistant") => {
            let blocks = message["message"]["content"].as_array();
            for block in blocks.into_iter().flatten() {
                words_only(block)?;
            }
            // A message standing for an error is not the answer beginning.
            match message["error"].as_str() {
                Some(error) => said.error = Some(error.to_string()),
                None => {
                    for block in blocks.into_iter().flatten() {
                        writing(said, &block["text"]);
                    }
                }
            }
        }
        // Only a tool's outcome comes back as a turn of the person's.
        Some("user") => return Err(Failed::Refused),
        Some("rate_limit_event") => {
            let info = &message["rate_limit_info"];
            if info["status"] == "rejected" {
                said.resets_unix_ms = info["resetsAt"].as_u64().map(|seconds| seconds * 1000);
            }
        }
        Some("result") => {
            if said.result.is_some() {
                return Err(Failed::Other);
            }
            said.result = Some(outcome(message, said)?);
        }
        _ => {}
    }
    Ok(())
}

fn words_only(block: &Value) -> Result<(), Failed> {
    match block["type"].as_str() {
        Some("text" | "thinking" | "redacted_thinking") => Ok(()),
        _ => Err(Failed::Refused),
    }
}

/// The final line: its error first, since a failed run can still say "success".
fn outcome(result: &Value, said: &Said) -> Result<Result<String, Failed>, Failed> {
    if result["permission_denials"]
        .as_array()
        .is_some_and(|denied| !denied.is_empty())
    {
        return Err(Failed::Refused);
    }
    let is_error = result["is_error"].as_bool().ok_or(Failed::Other)?;
    if is_error || result["subtype"] != "success" {
        return Ok(Err(why(result, said)));
    }
    Ok(match result["result"].as_str() {
        Some(answer) if !answer.trim().is_empty() => Ok(answer.to_string()),
        _ => Err(Failed::NoQuotes),
    })
}

/// Read from the error fields alone, never from an answer's own words.
fn why(result: &Value, said: &Said) -> Failed {
    let status = result["api_error_status"].as_u64();
    let kind = said.error.as_deref().unwrap_or_default();
    let words = format!(
        "{} {}",
        result["result"].as_str().unwrap_or_default(),
        result["errors"]
    )
    .to_lowercase();
    let has = |any: &[&str]| any.iter().any(|w| words.contains(w));
    if matches!(status, Some(401 | 403))
        || matches!(kind, "authentication_failed" | "oauth_org_not_allowed")
        || has(&["not logged in", "please run /login", "invalid api key"])
    {
        Failed::SignedOut
    } else if status == Some(429)
        || matches!(kind, "rate_limit" | "billing_error")
        || said.resets_unix_ms.is_some()
        || has(&["usage limit", "credit balance is too low"])
    {
        Failed::Limit {
            resets_unix_ms: said.resets_unix_ms,
        }
    } else if status.is_none()
        && (said.unreached
            || has(&[
                "econnrefused",
                "enotfound",
                "unable to connect",
                "connection error",
                "fetch failed",
            ]))
    {
        Failed::Offline
    } else {
        Failed::Other
    }
}

/// Where Claude Code reads an organisation's settings from. Only whether they
/// are there is looked at, never what they hold.
fn managed_files() -> Vec<PathBuf> {
    let mut files = Vec::new();
    for (root, folder) in [
        ("ProgramFiles", "ClaudeCode"),
        ("ProgramW6432", "ClaudeCode"),
        ("ProgramData", "ClaudeCode"),
    ] {
        if let Some(root) = std::env::var_os(root) {
            let folder = PathBuf::from(root).join(folder);
            for name in [
                "managed-settings.json",
                "managed-settings.d",
                "managed-mcp.json",
            ] {
                files.push(folder.join(name));
            }
        }
    }
    // Settings an organisation's account sends down are kept here.
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join(".claude"))
        });
    if let Some(config) = config {
        files.push(config.join("remote-settings.json"));
    }
    files
}

/// A file that cannot be looked at counts as there.
pub(super) fn any_there(files: &[PathBuf]) -> bool {
    files.iter().any(|file| file.try_exists().unwrap_or(true))
}

fn managed_here() -> bool {
    any_there(&managed_files()) || managed_by_policy()
}

/// Group policy or device management.
#[cfg(windows)]
fn managed_by_policy() -> bool {
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_ANY, RRF_SUBKEY_WOW6464KEY, RegGetValueW,
    };
    use windows::core::w;

    [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER]
        .into_iter()
        .any(|hive| {
            let found = unsafe {
                RegGetValueW(
                    hive,
                    w!(r"SOFTWARE\Policies\ClaudeCode"),
                    w!("Settings"),
                    RRF_RT_ANY | RRF_SUBKEY_WOW6464KEY,
                    None,
                    None,
                    None,
                )
            };
            found == ERROR_SUCCESS || found != ERROR_FILE_NOT_FOUND
        })
}

#[cfg(not(windows))]
fn managed_by_policy() -> bool {
    false
}

/// Whether Windows finds the file signed, unchanged, by Anthropic.
#[cfg(windows)]
pub(super) fn signed_by_anthropic(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::{HANDLE, HWND};
    use windows::Win32::Security::Cryptography::{
        CERT_NAME_SIMPLE_DISPLAY_TYPE, CertGetNameStringW,
    };
    use windows::Win32::Security::WinTrust::{
        WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
        WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE,
        WTD_STATEACTION_VERIFY, WTD_UI_NONE, WTHelperGetProvSignerFromChain,
        WTHelperProvDataFromStateData, WinVerifyTrust,
    };
    use windows::core::PCWSTR;

    // A debug build pointed at a stand-in has nothing to check.
    #[cfg(debug_assertions)]
    if std::env::var_os("TALARIS_CLAUDE").is_some() {
        return true;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut file = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(wide.as_ptr()),
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_VERIFY,
        // Works without internet.
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let window = HWND(-1_isize as *mut _);
    let verify = |data: &mut WINTRUST_DATA, action: &mut windows::core::GUID| unsafe {
        WinVerifyTrust(window, action, std::ptr::from_mut(data).cast())
    };
    let trusted = verify(&mut data, &mut action) == 0;
    let mut name = [0u16; 128];
    if trusted {
        // SAFETY: the chain belongs to the state data, which stands until the
        // close below, and each step is checked for null.
        unsafe {
            let provider = WTHelperProvDataFromStateData(HANDLE(data.hWVTStateData.0));
            if !provider.is_null() {
                let signer = WTHelperGetProvSignerFromChain(provider, 0, false, 0);
                if !signer.is_null() && (*signer).csCertChain > 0 {
                    let certificate = (*(*signer).pasCertChain).pCert;
                    CertGetNameStringW(
                        certificate,
                        CERT_NAME_SIMPLE_DISPLAY_TYPE,
                        0,
                        None,
                        Some(&mut name),
                    );
                }
            }
        }
    }
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    verify(&mut data, &mut action);
    let end = name.iter().position(|&c| c == 0).unwrap_or(0);
    String::from_utf16_lossy(&name[..end]) == "Anthropic, PBC"
}

#[cfg(not(windows))]
pub(super) fn signed_by_anthropic(_: &Path) -> bool {
    false
}
