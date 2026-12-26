//! Ask AI's commands: preview, share, stop, check an answer and keep the record.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use talaris_core::ask::{
    self, Answer, AskRecord, CheckedFinding, Draft, Found, Hiding, Scope, Share, ShareRecord,
    ShareRequest,
};
use talaris_core::manifest::Manifest;
use talaris_core::my_words::MyWordEntry;
use talaris_core::transcript::Review;
use tauri::{AppHandle, Manager, State};

use crate::ask_share::{Active, Stage, Unanswered, next_id, unix_ms};
use crate::commands::{AppState, current_my_words};
use crate::inside::{self, Company, Failed, Program, Watch};
use crate::storage::{ensure_safe_jobs_root, resolve_job_dir};

/// Installed through Claude's own screens; Talaris writes nothing of Claude's.
const EXTENSION_FILE: &str = "Talaris.mcpb";
const READER_ADDED: &str = "claude-reader-added";
/// The app last asked on this PC, where the sheet opens next.
const LAST_APP: &str = "ask-ai-last";
/// The apps answering inside Talaris, each set up once on a PC.
const INSIDE: [AiApp; 2] = [AiApp::Chatgpt, AiApp::Antigravity];

/// The last quotes checked, keyed on everything a verdict depends on, so asking
/// for the status again costs no matching.
static CHECKED: Mutex<Option<(u64, Vec<CheckedFinding>)>> = Mutex::new(None);

/// The one sign-in being waited for, or the one that just failed.
static SIGN_IN: Mutex<Option<SignIn>> = Mutex::new(None);

#[derive(Clone, Copy)]
struct SignIn {
    id: u64,
    app: AiApp,
    failed: bool,
}

fn sign_in_slot() -> std::sync::MutexGuard<'static, Option<SignIn>> {
    SIGN_IN.lock().unwrap_or_else(|e| e.into_inner())
}

/// A sign-in that failed is old news once the student goes on to anything else.
fn forget_failed_sign_in() {
    sign_in_slot().take_if(|s| s.failed);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiApp {
    Claude,
    Chatgpt,
    Antigravity,
    Other,
}

impl AiApp {
    const ALL: [Self; 4] = [Self::Claude, Self::Chatgpt, Self::Antigravity, Self::Other];

    fn from_slug(slug: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|app| app.slug() == slug)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Chatgpt => "ChatGPT",
            Self::Antigravity => "Antigravity",
            Self::Other => "Another AI",
        }
    }

    /// Whose program answers inside Talaris, for the apps that do.
    fn company(self) -> Option<Company> {
        match self {
            Self::Chatgpt => Some(Company::OpenAi),
            Self::Antigravity => Some(Company::Google),
            Self::Claude | Self::Other => None,
        }
    }

    fn slug(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Chatgpt => "chatgpt",
            Self::Antigravity => "antigravity",
            Self::Other => "other",
        }
    }
}

fn set_up_marker(app: AiApp) -> String {
    format!("ask-ai-{}", app.slug())
}

#[derive(Debug, Serialize)]
pub struct ActiveDto {
    app: String,
    record_id: String,
    ends_unix_ms: u64,
    job_id: String,
    stage: Stage,
}

#[derive(Debug, Serialize)]
pub struct DraftDto {
    app: String,
    at_unix_ms: u64,
    /// Every word that would be read.
    text: String,
    /// The words the student listed to hide in it.
    hidden: Vec<String>,
    /// The words or what is hidden changed, so it can no longer be sent.
    changed: bool,
}

#[derive(Debug, Serialize)]
pub struct SignInDto {
    app: &'static str,
    failed: bool,
}

#[derive(Debug, Serialize)]
pub struct AskStatusDto {
    record: AskRecord,
    findings: Vec<CheckedFinding>,
    /// When the answer whose findings these are came.
    viewing: Option<u64>,
    /// This interview's share.
    active: Option<ActiveDto>,
    reader_added: bool,
    /// The apps set up to answer inside Talaris.
    set_up: Vec<&'static str>,
    /// The apps whose program is on this PC.
    installed: Vec<&'static str>,
    unanswered: Option<Unanswered>,
    draft: Option<DraftDto>,
    sign_in: Option<SignInDto>,
    last_app: Option<&'static str>,
    online: bool,
}

fn job_dir(state: &AppState, job_id: &str) -> Result<PathBuf, String> {
    resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, job_id)
}

fn load_review(state: &AppState, dir: &Path) -> Result<Review, String> {
    Review::load_hiding(dir, &current_my_words(state)).map_err(|e| e.to_string())
}

fn checked(
    review: &Review,
    words: &[MyWordEntry],
    answer: &Answer,
) -> Result<Vec<CheckedFinding>, String> {
    let mut hasher = DefaultHasher::new();
    serde_json::to_vec(&(review, words, answer))
        .map_err(|e| e.to_string())?
        .hash(&mut hasher);
    let key = hasher.finish();
    if let Some((seen, findings)) = &*CHECKED.lock().unwrap_or_else(|e| e.into_inner())
        && *seen == key
    {
        return Ok(findings.clone());
    }
    let findings = ask::check_findings(review, &answer.hidden, &answer.findings);
    *CHECKED.lock().unwrap_or_else(|e| e.into_inner()) = Some((key, findings.clone()));
    Ok(findings)
}

fn status(state: &AppState, job_id: &str, viewing: Option<u64>) -> Result<AskStatusDto, String> {
    let dir = job_dir(state, job_id)?;
    // The share is read before the record, so that one found ended already has
    // its answer in the record read after it.
    let active = state.asks.current(job_id);
    let unanswered = state.asks.unanswered(job_id);
    let mut record = AskRecord::load(&dir).map_err(|e| e.to_string())?;
    let draft = match record.draft.take() {
        Some(draft) => Some(DraftDto {
            changed: draft_now(state, &dir, &draft).is_err(),
            app: draft.app,
            at_unix_ms: draft.at_unix_ms,
            text: draft.text,
            hidden: draft.request.hidden,
        }),
        None => None,
    };
    let shown = viewing
        .and_then(|at| record.answered_at(at))
        .or(record.answer.as_ref());
    let findings = match shown {
        Some(answer) => {
            let words = current_my_words(state);
            let review = Review::load_hiding(&dir, &words).map_err(|e| e.to_string())?;
            checked(&review, &words, answer)?
        }
        None => Vec::new(),
    };
    Ok(AskStatusDto {
        viewing: shown.map(|a| a.at_unix_ms),
        findings,
        active: active.map(|a| ActiveDto {
            app: a.app,
            record_id: a.record_id,
            ends_unix_ms: a.ends_unix_ms,
            job_id: a.job_id,
            stage: a.stage,
        }),
        reader_added: state.app_root.join(READER_ADDED).is_file(),
        set_up: INSIDE
            .into_iter()
            .filter(|app| state.app_root.join(set_up_marker(*app)).is_file())
            .map(AiApp::slug)
            .collect(),
        installed: INSIDE
            .into_iter()
            .filter(|app| app.company().and_then(inside::find).is_some())
            .map(AiApp::slug)
            .collect(),
        unanswered,
        draft,
        sign_in: sign_in_slot().map(|s| SignInDto {
            app: s.app.slug(),
            failed: s.failed,
        }),
        last_app: std::fs::read_to_string(state.app_root.join(LAST_APP))
            .ok()
            .and_then(|slug| AiApp::from_slug(&slug))
            .map(AiApp::slug),
        online: online(),
        record,
    })
}

/// What sending this draft would put out, only while it is still what the
/// student saw when it was saved.
fn draft_now(state: &AppState, dir: &Path, draft: &Draft) -> Result<(AiApp, Outgoing), String> {
    let changed = "changed".to_string();
    let app = AiApp::from_slug(&draft.app).ok_or_else(|| changed.clone())?;
    let hiding = Hiding::now(dir, &current_my_words(state)).map_err(|e| e.to_string())?;
    let out = outgoing(state, dir, app, &draft.request).map_err(|_| changed.clone())?;
    if out.read != draft.text || hiding.adds_to(&draft.hiding) {
        return Err(changed);
    }
    Ok((app, out))
}

/// Everything one send would put out, as the sheet shows it.
struct Outgoing {
    /// `text` is every word that leaves: the typed prompt first, for Claude.
    shown: Share,
    prompt: String,
    /// What the reader is given, or what is copied.
    read: String,
    /// Claude's share is named by the code in its prompt.
    code: Option<String>,
}

fn outgoing(
    state: &AppState,
    dir: &Path,
    app: AiApp,
    request: &ShareRequest,
) -> Result<Outgoing, String> {
    let manifest = Manifest::load(dir).map_err(|e| e.to_string())?;
    // Google asks for nothing confidential, so Antigravity reads locked quotes only.
    let build = match app {
        AiApp::Antigravity => ask::build_locked_share,
        _ => ask::build_share,
    };
    let mut shown =
        build(&load_review(state, dir)?, &manifest, request).map_err(|e| e.to_string())?;
    let read = shown.text.clone();
    let (prompt, code) = match app {
        AiApp::Claude => {
            let code = state.asks.next_code()?;
            let prompt = ask::claude_prompt(&code, &shown.question);
            shown.text = format!("{prompt}\n\n{read}");
            (prompt, Some(code))
        }
        AiApp::Chatgpt | AiApp::Antigravity | AiApp::Other => (String::new(), None),
    };
    Ok(Outgoing {
        shown,
        prompt,
        read,
        code,
    })
}

// Async commands run off the thread that draws, since checking quotes can take a while.
#[tauri::command]
pub async fn ask_status(
    state: State<'_, AppState>,
    job_id: String,
    viewing: Option<u64>,
) -> Result<AskStatusDto, String> {
    status(&state, &job_id, viewing)
}

#[tauri::command]
pub async fn ask_preview(
    state: State<'_, AppState>,
    job_id: String,
    app: AiApp,
    request: ShareRequest,
) -> Result<Share, String> {
    Ok(outgoing(&state, &job_dir(&state, &job_id)?, app, &request)?.shown)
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
    handle: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    app: AiApp,
    request: ShareRequest,
    shown: String,
    agreed: Agreed,
) -> Result<(), String> {
    if !agreed.consent || !agreed.training_off {
        return Err("Tick what this person agreed to and the training setting".into());
    }
    if request.scope == Scope::Whole && !agreed.read_to_end {
        return Err("Read the text to its end".into());
    }
    let dir = job_dir(&state, &job_id)?;
    // Taken before the text is built, so a name hidden in between ends the share.
    let hiding = Hiding::now(&dir, &current_my_words(&state)).map_err(|e| e.to_string())?;
    let out = outgoing(&state, &dir, app, &request)?;
    if out.shown.text != shown {
        return Err("The text changed. Read it again.".into());
    }
    send(&handle, &state, job_id, app, request, out, hiding)
}

/// Sends a question saved without internet, exactly as it was saved.
#[tauri::command]
pub fn ask_send_draft(
    handle: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<(), String> {
    let dir = job_dir(&state, &job_id)?;
    let draft = AskRecord::load(&dir)
        .map_err(|e| e.to_string())?
        .draft
        .ok_or("Nothing is saved to send")?;
    if !online() {
        return Err("offline".into());
    }
    let hiding = Hiding::now(&dir, &current_my_words(&state)).map_err(|e| e.to_string())?;
    let (app, out) = draft_now(&state, &dir, &draft)?;
    send(&handle, &state, job_id, app, draft.request, out, hiding)
}

#[tauri::command]
pub async fn ask_discard_draft(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    AskRecord::update(&dir, |record| record.draft = None).map_err(|e| e.to_string())?;
    status(&state, &job_id, None)
}

/// Hands the text over, or keeps it as a draft while there is no internet.
fn send(
    handle: &AppHandle,
    state: &AppState,
    job_id: String,
    app: AiApp,
    request: ShareRequest,
    out: Outgoing,
    hiding: Hiding,
) -> Result<(), String> {
    let dir = job_dir(state, &job_id)?;
    if AskRecord::load(&dir).map_err(|e| e.to_string())?.keep_on_pc {
        return Err("This interview stays on this PC".into());
    }
    if app == AiApp::Claude && !claude_installed() {
        return Err("no_app".into());
    }
    let program = match app.company() {
        Some(company) => Some((company, inside::find(company).ok_or("no_app")?)),
        None => None,
    };
    forget_failed_sign_in();
    let remember = || {
        // Only where the sheet opens next, so failing to write it loses nothing.
        let _ = std::fs::write(state.app_root.join(LAST_APP), app.slug());
    };
    if app != AiApp::Other && !online() {
        let draft = Draft {
            app: app.slug().into(),
            request,
            text: out.read,
            hiding,
            at_unix_ms: unix_ms(),
        };
        AskRecord::update(&dir, |record| record.draft = Some(draft)).map_err(|e| e.to_string())?;
        // The saved question takes the place of whatever stood here.
        state.asks.stop_job(&job_id);
        remember();
        state.asks.notify(&job_id);
        return Ok(());
    }
    if program.is_some() && !state.asks.has_room(&job_id) {
        return Err("busy".into());
    }
    if app == AiApp::Claude {
        state
            .asks
            .listen(&crate::ask_pipe::pipe_name())
            .map_err(|_| {
                "Claude cannot reach Talaris. Close any other copy of Talaris and try again."
                    .to_string()
            })?;
    }

    // Recorded before anything can leave, and kept whenever it may have.
    let at = next_id();
    let id = out.code.clone().unwrap_or_else(|| at.to_string());
    let share = ShareRecord {
        id: id.clone(),
        app: app.name().into(),
        at_unix_ms: at,
        scope: request.scope,
        passages: out.shown.passages,
        hidden: out.shown.hidden,
        text: out.shown.text.clone(),
        terms: request.hidden.clone(),
        read: false,
        question: out.shown.question.clone(),
    };
    AskRecord::update(&dir, |record| {
        record.shares.push(share.clone());
        record.draft = None;
    })
    .map_err(|e| e.to_string())?;

    if app == AiApp::Claude {
        state.asks.start(Active::new(
            &job_id,
            &dir,
            &share,
            &out.prompt,
            &out.read,
            hiding,
        ));
        if let Err(error) = open(&claude_link(&out.prompt)) {
            state.asks.stop_job(&job_id);
            let _ = AskRecord::update(&dir, |record| {
                record.shares.retain(|s| s.id != id || s.read);
            });
            return Err(error);
        }
    } else if let Some((company, program)) = program {
        state.asks.start(Active::new(
            &job_id,
            &dir,
            &share,
            &out.prompt,
            &out.read,
            hiding,
        ));
        let (handle, job_id) = (handle.clone(), job_id.clone());
        std::thread::spawn(move || {
            answer_inside(&handle, &job_id, &dir, &share, company, &program);
        });
    } else {
        let copied = crate::clipboard::copy_privately(&out.read);
        if !copied.ok {
            return Err(copied.message);
        }
    }
    remember();
    state.asks.notify(&job_id);
    // The status is asked for apart, so that nothing about reading it can make
    // a handoff that happened look like a failed one.
    Ok(())
}

fn answer_to(share: &ShareRecord, findings: Vec<ask::Finding>) -> Answer {
    Answer {
        app: share.app.clone(),
        at_unix_ms: unix_ms(),
        findings,
        hidden: share.terms.clone(),
        share_id: Some(share.id.clone()),
        question: share.question.clone(),
    }
}

/// Runs the company's program for one share, on a thread of its own, and keeps
/// what comes back only if the share was never stopped.
fn answer_inside(
    handle: &AppHandle,
    job_id: &str,
    dir: &Path,
    share: &ShareRecord,
    company: Company,
    program: &Program,
) {
    let state = handle.state::<AppState>();
    let hub = &state.asks;
    let folder = std::env::temp_dir().join(format!("talaris-ask-{}", share.id));
    let stopped = || hub.current(job_id).is_none_or(|a| a.record_id != share.id);
    let leaving = || {
        if stopped() {
            return Err(());
        }
        AskRecord::update(dir, |record| {
            if let Some(s) = record.shares.iter_mut().find(|s| s.id == share.id) {
                s.read = true;
            }
        })
        .map_err(|_| ())?;
        hub.notify(job_id);
        Ok(())
    };
    let writing = || {
        hub.stage(job_id, &share.id, Stage::Writing);
        hub.notify(job_id);
    };
    let watch = Watch {
        stopped: &stopped,
        leaving: &leaving,
        writing: &writing,
    };
    let answered = std::fs::create_dir(&folder)
        .map_err(|_| Failed::Other)
        .and_then(|()| inside::ask(company, program, &folder, &share.text, &watch))
        .and_then(|text| match ask::parse_answer(&text) {
            Ok(findings) if !findings.is_empty() => Ok(findings),
            _ => Err(Failed::NoQuotes),
        });
    let _ = std::fs::remove_dir_all(&folder);

    // One answer, since its time names it in what was checked.
    let answer = answered.as_ref().ok().map(|f| answer_to(share, f.clone()));
    if let Some(answer) = &answer {
        hub.stage(job_id, &share.id, Stage::Checking);
        hub.notify(job_id);
        // Checked before anything says they are ready; the sheet reuses this.
        let words = current_my_words(&state);
        if let Ok(review) = Review::load_hiding(dir, &words) {
            let _ = checked(&review, &words, answer);
        }
    }

    hub.finish(job_id, &share.id, |on| {
        let saved = AskRecord::update(dir, |record| match &answer {
            Some(answer) if on => record.take_answer(answer.clone()),
            // A share whose text never left is not one to remember.
            _ => record.shares.retain(|s| s.id != share.id || s.read),
        });
        let why = match &answered {
            Ok(findings) if saved.is_ok() => return Ok(findings.len()),
            Ok(_) => Failed::Other,
            Err(why) => why.clone(),
        };
        Err(Unanswered {
            app: share.app.clone(),
            why,
        })
    });
    hub.notify(job_id);
}

#[tauri::command]
pub async fn ask_stop(state: State<'_, AppState>, job_id: String) -> Result<AskStatusDto, String> {
    state.asks.stop_job(&job_id);
    state.asks.notify(&job_id);
    status(&state, &job_id, None)
}

/// The student has looked at what came for this interview.
#[tauri::command]
pub fn ask_seen(state: State<'_, AppState>, job_id: String) {
    // The sheet calls this again on the change it announces, so only a mark
    // that was there is announced.
    if state.asks.seen(&job_id) {
        state.asks.notify(&job_id);
    }
}

/// Starts the company's own sign-in and returns; the status says how it goes.
#[tauri::command]
pub fn ask_sign_in(
    handle: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    app: AiApp,
) -> Result<(), String> {
    let company = app.company().ok_or("That app has no sign-in here")?;
    let program = inside::find(company).ok_or("no_app")?;
    if !online() {
        return Err("offline".into());
    }
    let marker = state.app_root.join(set_up_marker(app));
    let id = next_id();
    *sign_in_slot() = Some(SignIn {
        id,
        app,
        failed: false,
    });
    std::thread::spawn(move || {
        let folder = std::env::temp_dir().join(format!("talaris-sign-in-{id}"));
        // Another press or Cancel takes the place of this wait.
        let cancelled = || sign_in_slot().is_none_or(|s| s.id != id);
        let page = |page: &str| {
            // A debug build pointed at a stand-in has no page to show.
            #[cfg(debug_assertions)]
            if std::env::var_os("TALARIS_CODEX").is_some() {
                return Ok(());
            }
            open(page).map_err(|_| ())
        };
        let came = std::fs::create_dir(&folder)
            .map_err(|_| Failed::Other)
            .and_then(|()| inside::sign_in(company, &program, &folder, &page, &cancelled));
        let _ = std::fs::remove_dir_all(&folder);
        let mut signed = false;
        {
            let mut slot = sign_in_slot();
            if let Some(waiting) = slot.as_mut().filter(|s| s.id == id) {
                if came.is_ok() && std::fs::write(&marker, "").is_ok() {
                    *slot = None;
                    signed = true;
                } else {
                    waiting.failed = true;
                }
            }
        }
        // Told with the slot let go, since what is told reads it.
        let state = handle.state::<AppState>();
        if signed {
            state.asks.signed_in(app.name());
        }
        state.asks.notify(&job_id);
    });
    Ok(())
}

#[tauri::command]
pub async fn ask_cancel_sign_in(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<AskStatusDto, String> {
    *sign_in_slot() = None;
    status(&state, &job_id, None)
}

/// The student chose this app for this PC.
#[tauri::command]
pub fn ask_use(state: State<'_, AppState>, app: AiApp) -> Result<(), String> {
    if app.company().is_none() {
        return Err("That app needs no setting up".into());
    }
    forget_failed_sign_in();
    std::fs::write(state.app_root.join(set_up_marker(app)), "").map_err(|e| e.to_string())
}

/// The company's own page for its program, in the student's browser.
#[tauri::command]
pub fn ask_get_program(app: AiApp) -> Result<(), String> {
    let page = match app.company() {
        Some(Company::OpenAi) => "https://developers.openai.com/codex/cli",
        Some(Company::Google) => "https://antigravity.google/download",
        None => return Err("That app has no program to get".into()),
    };
    open(page).map_err(|_| "The page did not open".into())
}

/// Opens Claude on the question again, while its share is still on.
#[tauri::command]
pub fn ask_reopen(state: State<'_, AppState>, job_id: String) -> Result<(), String> {
    let active = state.asks.current(&job_id).ok_or("Nothing is shared")?;
    open(&claude_link(&active.prompt))
}

/// Claude's own download page, in the student's browser.
#[tauri::command]
pub fn ask_get_claude() -> Result<(), String> {
    open("https://claude.com/download")
}

#[tauri::command]
pub async fn ask_keep(
    state: State<'_, AppState>,
    job_id: String,
    keep: bool,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    record_keep(&dir, keep)?;
    if keep {
        state.asks.stop_job(&job_id);
        state.asks.notify(&job_id);
    }
    status(&state, &job_id, None)
}

/// An interview kept on this PC has no question waiting to leave it.
fn record_keep(dir: &Path, keep: bool) -> Result<(), String> {
    AskRecord::update(dir, |record| {
        record.keep_on_pc = keep;
        if keep {
            record.draft = None;
        }
    })
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// An answer copied back from any AI.
#[tauri::command]
pub async fn ask_paste(
    state: State<'_, AppState>,
    job_id: String,
    answer: String,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    let findings = ask::parse_answer(&answer).map_err(|e| e.to_string())?;
    if findings.is_empty() {
        return Err("No quotes found. Copy the whole answer, with its quotation marks.".into());
    }
    AskRecord::update(&dir, |record| {
        // The answer is checked with what was hidden in the text it answers.
        let mut question = String::new();
        let copied = record
            .shares
            .iter_mut()
            .rev()
            .find(|s| s.app == AiApp::Other.name());
        // An answer brought back is what shows an AI had the copied text.
        let hidden = copied.map_or_else(Vec::new, |share| {
            share.read = true;
            question = share.question.clone();
            share.terms.clone()
        });
        record.take_answer(Answer {
            app: AiApp::Other.name().into(),
            at_unix_ms: unix_ms(),
            findings,
            hidden,
            share_id: None,
            question,
        });
    })
    .map_err(|e| e.to_string())?;
    status(&state, &job_id, None)
}

/// The quote the student pressed, as the sheet showed it.
#[derive(Debug, Deserialize)]
pub struct Pressed {
    finding: usize,
    quote: usize,
    answered_at_unix_ms: u64,
    text: String,
    first: usize,
    last: usize,
}

/// Credits the pressed quote's passage to the AI app, only while the answer and
/// the words are still the ones the student pressed.
fn remember_found(dir: &Path, words: &[MyWordEntry], pressed: &Pressed) -> Result<(), String> {
    let gone = "Those words changed. Read the results again.";
    let answer = AskRecord::load(dir)
        .map_err(|e| e.to_string())?
        .answered_at(pressed.answered_at_unix_ms)
        .cloned()
        .ok_or(gone)?;
    // One reading of the transcript both checks the quote and times the passage.
    let review = Review::load_hiding(dir, words).map_err(|e| e.to_string())?;
    let findings = checked(&review, words, &answer)?;
    let still = findings
        .get(pressed.finding)
        .and_then(|f| f.quotes.get(pressed.quote))
        .is_some_and(|q| {
            q.text == pressed.text
                && matches!(q.verdict, ask::Verdict::Exact { first, last, .. }
                    if first == pressed.first && last == pressed.last)
        });
    if !still {
        return Err(gone.into());
    }
    let start_ms = review.words[pressed.first].start_ms;
    let end_ms = review.words[pressed.last].end_ms;
    let mut replaced = false;
    AskRecord::update(dir, |record| {
        if record.answered_at(answer.at_unix_ms) != Some(&answer) {
            replaced = true;
            return;
        }
        if !record
            .found
            .iter()
            .any(|f| f.start_ms == start_ms && f.end_ms == end_ms)
        {
            record.found.push(Found {
                start_ms,
                end_ms,
                app: answer.app.clone(),
            });
        }
    })
    .map_err(|e| e.to_string())?;
    if replaced { Err(gone.into()) } else { Ok(()) }
}

#[tauri::command]
pub async fn ask_found(
    state: State<'_, AppState>,
    job_id: String,
    pressed: Pressed,
) -> Result<AskStatusDto, String> {
    let dir = job_dir(&state, &job_id)?;
    remember_found(&dir, &current_my_words(&state), &pressed)?;
    status(&state, &job_id, Some(pressed.answered_at_unix_ms))
}

#[derive(Debug, Serialize)]
pub struct ReaderDto {
    /// Claude was handed the file itself.
    opened: bool,
    path: String,
    name: String,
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
    let path = write_extension(&folder)?;
    let opened = opens_extensions() && open(&path.to_string_lossy()).is_ok();
    if !opened {
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(ReaderDto {
        opened,
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
        path: path.display().to_string(),
    })
}

/// The person says Claude has the reader; only they can know.
#[tauri::command]
pub fn ask_reader_added(state: State<'_, AppState>) -> Result<(), String> {
    std::fs::write(state.app_root.join(READER_ADDED), b"").map_err(|e| e.to_string())
}

/// Puts the reader in `folder` without writing over any file there, and gives
/// back the one already saved when it is the same.
pub fn write_extension(folder: &Path) -> Result<PathBuf, String> {
    let bytes = extension()?;
    for number in 1..100 {
        let name = match number {
            1 => EXTENSION_FILE.to_string(),
            n => EXTENSION_FILE.replace('.', &format!(" ({n}).")),
        };
        let path = folder.join(name);
        let failed = |e: std::io::Error| format!("{}: {e}", path.display());
        match std::fs::File::create_new(&path) {
            Ok(mut file) => {
                file.write_all(&bytes).map_err(failed)?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if std::fs::read(&path).is_ok_and(|there| there == bytes) {
                    return Ok(path);
                }
            }
            Err(e) => return Err(failed(e)),
        }
    }
    Err(format!(
        "No free name for {EXTENSION_FILE} in {}",
        folder.display()
    ))
}

fn extension() -> Result<Vec<u8>, String> {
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
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, content) in files {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .map_err(|e| e.to_string())?;
        zip.write_all(content.as_bytes())
            .map_err(|e| e.to_string())?;
    }
    Ok(zip.finish().map_err(|e| e.to_string())?.into_inner())
}

/// The published link that opens a new chat with the prompt typed in. The
/// student presses Send.
fn claude_link(prompt: &str) -> String {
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
    // A debug build can be told it is offline, to try the draft without
    // unplugging the PC.
    #[cfg(debug_assertions)]
    if std::env::var_os("TALARIS_OFFLINE_FILE").is_some_and(|file| Path::new(&file).exists()) {
        return false;
    }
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

    use serde_json::json;
    use talaris_core::ask::Finding;
    use talaris_core::transcript::Word;

    use super::*;

    /// Intent: TALA-81, a question saved while offline is sent only while it is
    /// still what the student saw: not after the words it holds change or are
    /// hidden, and never once the interview is kept on this PC.
    #[test]
    fn a_saved_question_is_sent_only_while_it_stands_as_it_was_seen() {
        let home = tempfile::tempdir().unwrap();
        let state = AppState::new(home.path().to_path_buf());
        let dir = home.path().join("interview");
        std::fs::create_dir(&dir).unwrap();
        let words: Vec<Word> = "Ana says it is quiet at home"
            .split(' ')
            .enumerate()
            .map(|(at, text)| Word {
                text: text.into(),
                start_ms: at as u64 * 500,
                end_ms: at as u64 * 500 + 400,
                segment: 0,
                speaker: Some("P01".into()),
                p: None,
                speaker_source: None,
                speaker_unsure: false,
            })
            .collect();
        let write = |name: &str, value: serde_json::Value| {
            std::fs::write(dir.join(name), value.to_string()).unwrap();
        };
        let save_review = |words: &[Word]| {
            let review = Review {
                words: words.to_vec(),
                ..Review::default()
            };
            write("transcript.json", serde_json::to_value(&review).unwrap());
        };
        save_review(&words);
        write(
            "raw_transcript.json",
            json!({"schema_version": 1, "model": "ggml-small.bin", "language": "en", "words": words}),
        );
        write(
            "run_manifest.json",
            json!({"interview_id": "INT-Library-01"}),
        );

        let request: ShareRequest = serde_json::from_value(json!({
            "question": "missed", "own_question": "", "scope": "whole", "picked": [], "hidden": [],
        }))
        .unwrap();
        let seen = outgoing(&state, &dir, AiApp::Chatgpt, &request).unwrap();
        let draft = Draft {
            app: "chatgpt".into(),
            request,
            text: seen.read,
            hiding: Hiding::now(&dir, &[]).unwrap(),
            at_unix_ms: 1,
        };
        let sends = || draft_now(&state, &dir, &draft).map(|(app, out)| (app, out.read));
        let as_saved = Ok((AiApp::Chatgpt, draft.text.clone()));
        assert!(draft.text.contains("Ana says it is quiet at home"));
        assert_eq!(sends(), as_saved);

        // A word corrected.
        let mut corrected = words.clone();
        corrected[4].text = "loud".into();
        save_review(&corrected);
        assert_eq!(sends().map(|_| ()), Err("changed".into()));
        save_review(&words);
        assert_eq!(sends(), as_saved);

        // A name hidden in My words.
        state.settings.lock().unwrap().my_words =
            serde_json::from_value(json!([{"text": "Ana", "hidden": true}])).unwrap();
        assert_eq!(sends().map(|_| ()), Err("changed".into()));
        state.settings.lock().unwrap().my_words.clear();

        // A name the text does not hold is still newly hidden since it was seen.
        state.settings.lock().unwrap().my_words =
            serde_json::from_value(json!([{"text": "Bea", "hidden": true}])).unwrap();
        assert_eq!(sends().map(|_| ()), Err("changed".into()));
        state.settings.lock().unwrap().my_words.clear();

        // A word hidden in a quote.
        let mut review = Review {
            words: words.clone(),
            ..Review::default()
        };
        review.highlights.push(
            serde_json::from_value(json!({"first": 0, "last": 7, "checked": true, "hidden": [4]}))
                .unwrap(),
        );
        write("transcript.json", serde_json::to_value(&review).unwrap());
        assert_eq!(sends().map(|_| ()), Err("changed".into()));

        AskRecord::update(&dir, |r| r.draft = Some(draft.clone())).unwrap();
        record_keep(&dir, false).unwrap();
        assert!(AskRecord::load(&dir).unwrap().draft.is_some());
        record_keep(&dir, true).unwrap();
        assert!(AskRecord::load(&dir).unwrap().draft.is_none());
    }

    /// Intent: TALA-62, only a matching quote can be used, and the AI app is
    /// credited with the passage the student pressed and no other.
    #[test]
    fn a_pressed_quote_is_credited_only_while_it_still_stands_as_shown() {
        let dir = tempfile::tempdir().unwrap();
        let words: Vec<Word> = "It is quiet and she helps"
            .split(' ')
            .enumerate()
            .map(|(at, text)| Word {
                text: text.into(),
                start_ms: at as u64 * 500,
                end_ms: at as u64 * 500 + 400,
                segment: 0,
                speaker: None,
                p: None,
                speaker_source: None,
                speaker_unsure: false,
            })
            .collect();
        let review = Review {
            words: words.clone(),
            ..Review::default()
        };
        let write = |name: &str, value: serde_json::Value| {
            std::fs::write(dir.path().join(name), value.to_string()).unwrap();
        };
        write("transcript.json", serde_json::to_value(&review).unwrap());
        write(
            "raw_transcript.json",
            json!({"schema_version": 1, "model": "ggml-small.bin", "language": "en", "words": words}),
        );
        AskRecord::update(dir.path(), |record| {
            record.answer = Some(Answer {
                app: "Claude".into(),
                at_unix_ms: 7,
                findings: vec![Finding {
                    finding: "Quiet.".into(),
                    quotes: vec!["It is quiet".into()],
                }],
                hidden: Vec::new(),
                share_id: None,
                question: String::new(),
            });
        })
        .unwrap();
        let pressed = |answered_at_unix_ms, text: &str, last| Pressed {
            finding: 0,
            quote: 0,
            answered_at_unix_ms,
            text: text.into(),
            first: 0,
            last,
        };
        let found = || AskRecord::load(dir.path()).unwrap().found;

        for stale in [
            pressed(6, "It is quiet", 2),
            pressed(7, "It is loud", 2),
            pressed(7, "It is quiet", 3),
        ] {
            assert_eq!(
                remember_found(dir.path(), &[], &stale),
                Err("Those words changed. Read the results again.".into())
            );
        }
        assert!(found().is_empty());

        remember_found(dir.path(), &[], &pressed(7, "It is quiet", 2)).unwrap();
        remember_found(dir.path(), &[], &pressed(7, "It is quiet", 2)).unwrap();
        assert_eq!(
            found(),
            [Found {
                start_ms: 0,
                end_ms: 1400,
                app: "Claude".into()
            }]
        );
    }

    /// Intent: TALA-62, Claude gets one small reader that opens in its own app
    /// through its published link, with the question already typed.
    #[test]
    fn the_extension_and_the_link_are_what_claude_takes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(EXTENSION_FILE), "the student's own file").unwrap();
        let path = write_extension(dir.path()).unwrap();
        // Nothing is written over, and showing it again makes no second copy.
        assert_eq!(path, dir.path().join("Talaris (2).mcpb"));
        assert_eq!(write_extension(dir.path()).unwrap(), path);
        assert_eq!(
            std::fs::read_to_string(dir.path().join(EXTENSION_FILE)).unwrap(),
            "the student's own file"
        );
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
            claude_link(&ask::claude_prompt("7f3a", "50% & more?")),
            "claude://claude.ai/new?q=Use%20Talaris%20to%20read%20share%207f3a.%2050%25%20%26%20more%3F\
             %20Give%20up%20to%205%20findings%2C%20each%20with%20word-for-word%20quotes%2C%20then%20save\
             %20them%20to%20Talaris."
        );
    }
}
