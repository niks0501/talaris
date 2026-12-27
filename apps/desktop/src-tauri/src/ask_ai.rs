//! Ask AI's commands: preview, share, stop, check an answer and keep the record.

use std::hash::{DefaultHasher, Hash, Hasher};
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

/// The app last asked on this PC, where the sheet opens next.
const LAST_APP: &str = "ask-ai-last";
/// The apps answering inside Talaris, each set up once on a PC.
const INSIDE: [AiApp; 3] = [AiApp::Claude, AiApp::Chatgpt, AiApp::Antigravity];
/// Raised when what a saved question agreed to changes: one saved for the Claude
/// app holds the same words as one for Claude Code, but not the same consent.
const DRAFT_VERSION: u8 = 1;

/// The last quotes checked, keyed on everything a verdict depends on, so asking
/// for the status again costs no matching.
static CHECKED: Mutex<Option<(u64, Vec<CheckedFinding>)>> = Mutex::new(None);

/// The one sign-in being waited for, or the one that just failed.
static SIGN_IN: Mutex<Option<SignIn>> = Mutex::new(None);

#[derive(Clone)]
struct SignIn {
    id: u64,
    app: AiApp,
    failed: Option<Failed>,
}

fn sign_in_slot() -> std::sync::MutexGuard<'static, Option<SignIn>> {
    SIGN_IN.lock().unwrap_or_else(|e| e.into_inner())
}

/// A sign-in that failed is old news once the student goes on to anything else.
fn forget_failed_sign_in() {
    sign_in_slot().take_if(|s| s.failed.is_some());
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
            Self::Claude => Some(Company::Anthropic),
            Self::Chatgpt => Some(Company::OpenAi),
            Self::Antigravity => Some(Company::Google),
            Self::Other => None,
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
    /// Saved for a way of asking that is gone, so it needs a fresh look.
    outdated: bool,
}

#[derive(Debug, Serialize)]
pub struct SignInDto {
    app: &'static str,
    failed: Option<Failed>,
}

#[derive(Debug, Serialize)]
pub struct AskStatusDto {
    record: AskRecord,
    findings: Vec<CheckedFinding>,
    /// When the answer whose findings these are came.
    viewing: Option<u64>,
    /// This interview's share.
    active: Option<ActiveDto>,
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
            // Its words alone: one too old to send is told apart by `outdated`.
            changed: draft_now(
                state,
                &dir,
                &Draft {
                    version: DRAFT_VERSION,
                    ..draft.clone()
                },
            )
            .is_err(),
            outdated: outdated(&draft),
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
            job_id: a.job_id,
            stage: a.stage,
        }),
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
        sign_in: sign_in_slot().as_ref().map(|s| SignInDto {
            app: s.app.slug(),
            failed: s.failed.clone(),
        }),
        last_app: std::fs::read_to_string(state.app_root.join(LAST_APP))
            .ok()
            .and_then(|slug| AiApp::from_slug(&slug))
            .map(AiApp::slug),
        online: online(),
        record,
    })
}

fn outdated(draft: &Draft) -> bool {
    draft.app == AiApp::Claude.slug() && draft.version < DRAFT_VERSION
}

/// What sending this draft would put out, only while it is still what the
/// student saw when it was saved.
fn draft_now(state: &AppState, dir: &Path, draft: &Draft) -> Result<(AiApp, Share), String> {
    let changed = "changed".to_string();
    let app = AiApp::from_slug(&draft.app).ok_or_else(|| changed.clone())?;
    let hiding = Hiding::now(dir, &current_my_words(state)).map_err(|e| e.to_string())?;
    let out = outgoing(state, dir, app, &draft.request).map_err(|_| changed.clone())?;
    if outdated(draft) || out.text != draft.text || hiding.adds_to(&draft.hiding) {
        return Err(changed);
    }
    Ok((app, out))
}

/// Everything one send would put out, as the sheet shows it.
fn outgoing(
    state: &AppState,
    dir: &Path,
    app: AiApp,
    request: &ShareRequest,
) -> Result<Share, String> {
    let manifest = Manifest::load(dir).map_err(|e| e.to_string())?;
    // Google asks for nothing confidential, so Antigravity reads locked quotes only.
    let build = match app {
        AiApp::Antigravity => ask::build_locked_share,
        _ => ask::build_share,
    };
    build(&load_review(state, dir)?, &manifest, request).map_err(|e| e.to_string())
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
    outgoing(&state, &job_dir(&state, &job_id)?, app, &request)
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
    if out.text != shown {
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
    out: Share,
    hiding: Hiding,
) -> Result<(), String> {
    let dir = job_dir(state, &job_id)?;
    if AskRecord::load(&dir).map_err(|e| e.to_string())?.keep_on_pc {
        return Err("This interview stays on this PC".into());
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
            text: out.text,
            version: DRAFT_VERSION,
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

    // Recorded before anything can leave, and kept whenever it may have.
    let at = next_id();
    let share = ShareRecord {
        id: at.to_string(),
        app: app.name().into(),
        at_unix_ms: at,
        scope: request.scope,
        passages: out.passages,
        hidden: out.hidden,
        text: out.text.clone(),
        terms: request.hidden.clone(),
        read: false,
        question: out.question.clone(),
    };
    AskRecord::update(&dir, |record| {
        record.shares.push(share.clone());
        record.draft = None;
    })
    .map_err(|e| e.to_string())?;

    if let Some((company, program)) = program {
        // Another send may have taken the last place since it was looked at.
        if !state.asks.start(Active::new(&job_id, &dir, &share, hiding)) {
            let _ = AskRecord::update(&dir, |record| record.shares.retain(|s| s.id != share.id));
            return Err("busy".into());
        }
        let (handle, job_id) = (handle.clone(), job_id.clone());
        std::thread::spawn(move || {
            answer_inside(&handle, &job_id, &dir, &share, company, &program);
        });
    } else {
        let copied = crate::clipboard::copy_privately(&share.text);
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

/// An answer whose quotes cannot be checked is no answer.
fn quotes_checked(dir: &Path, words: &[MyWordEntry], answer: Answer) -> Result<Answer, Failed> {
    Review::load_hiding(dir, words)
        .map_err(|e| e.to_string())
        .and_then(|review| checked(&review, words, &answer))
        .map(|_| answer)
        .map_err(|_| Failed::Other)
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
        // The record has to name the text before the text goes.
        let mut recorded = false;
        AskRecord::update(dir, |record| {
            if record.keep_on_pc {
                return;
            }
            if let Some(s) = record.shares.iter_mut().find(|s| s.id == share.id) {
                s.read = true;
                recorded = true;
            }
        })
        .map_err(|_| ())?;
        if !recorded {
            return Err(());
        }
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

    // One answer, since its time names it in what was checked. Quotes are checked
    // before anything says they are ready, and the sheet reuses the check.
    let answered = answered.and_then(|findings| {
        let answer = answer_to(share, findings);
        hub.stage(job_id, &share.id, Stage::Checking);
        hub.notify(job_id);
        let words = current_my_words(&state);
        quotes_checked(dir, &words, answer)
    });

    hub.finish(job_id, &share.id, |on| {
        let mut taken = 0;
        let saved = AskRecord::update(dir, |record| match &answered {
            Ok(answer) if on && !record.keep_on_pc => {
                taken = answer.findings.len();
                record.take_answer(answer.clone());
            }
            // A share whose text never left is not one to remember.
            _ => record.shares.retain(|s| s.id != share.id || s.read),
        });
        let why = match &answered {
            Ok(_) if saved.is_ok() && taken > 0 => return Ok(taken),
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
        failed: None,
    });
    std::thread::spawn(move || {
        let folder = std::env::temp_dir().join(format!("talaris-sign-in-{id}"));
        // Another press or Cancel takes the place of this wait.
        let cancelled = || sign_in_slot().as_ref().is_none_or(|s| s.id != id);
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
                match came.and_then(|()| std::fs::write(&marker, "").map_err(|_| Failed::Other)) {
                    Ok(()) => {
                        *slot = None;
                        signed = true;
                    }
                    Err(why) => waiting.failed = Some(why),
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
        Some(Company::Anthropic) => "https://code.claude.com/docs/en/setup",
        Some(Company::OpenAi) => "https://developers.openai.com/codex/cli",
        Some(Company::Google) => "https://antigravity.google/download",
        None => return Err("That app has no program to get".into()),
    };
    open(page).map_err(|_| "The page did not open".into())
}

/// A new public issue for the student to finish and send. It takes only which
/// app answered, so nothing from an interview can reach the address.
#[tauri::command]
pub fn ask_report(app: AiApp) -> Result<(), String> {
    open(&report_page(app)).map_err(|_| "The page did not open".into())
}

fn report_page(app: AiApp) -> String {
    let body = format!(
        "This report is public. Leave out interview words and names.\n\n\
         AI app: {}\nTalaris version: {}\n\nWhat is wrong with the answer:\n",
        app.name(),
        env!("CARGO_PKG_VERSION"),
    );
    format!(
        "https://github.com/niks0501/talaris/issues/new?title={}&body={}",
        encoded("Report an AI answer"),
        encoded(&body)
    )
}

fn encoded(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                char::from(byte).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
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
        Err("It did not open".into())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use talaris_core::ask::Finding;
    use talaris_core::transcript::Word;

    use super::*;

    /// Intent: TALA-121, a report opens a new public issue holding the AI app's
    /// name and the Talaris version and nothing from any interview.
    #[test]
    fn a_report_address_holds_only_the_ai_app_and_the_version() {
        assert_eq!(
            report_page(AiApp::Claude),
            format!(
                "https://github.com/niks0501/talaris/issues/new\
                 ?title=Report%20an%20AI%20answer\
                 &body=This%20report%20is%20public.%20Leave%20out%20interview%20words%20and%20names.%0A%0A\
                 AI%20app%3A%20Claude%0ATalaris%20version%3A%20{}%0A%0A\
                 What%20is%20wrong%20with%20the%20answer%3A%0A",
                env!("CARGO_PKG_VERSION")
            )
        );
    }

    /// Intent: TALA-81, a question saved while offline is sent only while it is
    /// still what the student saw: not after the words it holds change or are
    /// hidden, and never once the interview is kept on this PC.
    #[test]
    fn a_saved_question_is_sent_only_while_it_stands_as_it_was_seen() {
        let home = tempfile::tempdir().unwrap();
        let state = AppState::new(home.path().to_path_buf());
        let dir = ensure_safe_jobs_root(home.path())
            .unwrap()
            .join("interview");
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
            text: seen.text,
            version: DRAFT_VERSION,
            hiding: Hiding::now(&dir, &[]).unwrap(),
            at_unix_ms: 1,
        };
        let sends = || draft_now(&state, &dir, &draft).map(|(app, out)| (app, out.text));
        let as_saved = Ok((AiApp::Chatgpt, draft.text.clone()));
        assert!(draft.text.contains("Ana says it is quiet at home"));
        assert_eq!(sends(), as_saved);

        // One saved for the Claude app holds the same words, not the same yes.
        let for_claude = |version| {
            let draft = Draft {
                app: "claude".into(),
                version,
                ..draft.clone()
            };
            draft_now(&state, &dir, &draft).map(|_| ())
        };
        assert_eq!(for_claude(0), Err("changed".into()));
        assert_eq!(for_claude(DRAFT_VERSION), Ok(()));
        // The sheet says why: it was saved for the app, not that its words changed.
        AskRecord::update(&dir, |r| {
            r.draft = Some(Draft {
                app: "claude".into(),
                version: 0,
                ..draft.clone()
            })
        })
        .unwrap();
        let job = dir.file_name().unwrap().to_str().unwrap();
        let shown = status(&state, job, None).unwrap().draft.unwrap();
        assert_eq!((shown.outdated, shown.changed), (true, false));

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

    /// Intent: TALA-113, no answer is shown before every quote in it is checked.
    #[test]
    fn an_answer_is_dropped_when_its_quotes_cannot_be_checked() {
        let dir = tempfile::tempdir().unwrap();
        let answer = Answer {
            app: "Claude".into(),
            at_unix_ms: 7,
            findings: vec![Finding {
                finding: "Quiet.".into(),
                quotes: vec!["It is quiet".into()],
            }],
            hidden: Vec::new(),
            share_id: None,
            question: String::new(),
        };
        let came = || quotes_checked(dir.path(), &[], answer.clone()).map(|a| a.at_unix_ms);
        // The interview's words cannot be read.
        std::fs::write(dir.path().join("transcript.json"), "{").unwrap();
        assert_eq!(came(), Err(Failed::Other));
        std::fs::write(
            dir.path().join("transcript.json"),
            serde_json::to_string(&Review::default()).unwrap(),
        )
        .unwrap();
        assert_eq!(came(), Ok(7));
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
}
