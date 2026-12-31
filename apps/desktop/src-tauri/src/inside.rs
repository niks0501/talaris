//! Claude, ChatGPT and Antigravity answering inside Talaris, each through its
//! company's own program. The program keeps the sign-in: Talaris starts it
//! unchanged for one question, refuses whatever it asks to do, and stops it
//! after the answer.

mod claude;

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};

/// Longer than any answer seen; a program that says nothing is stopped.
const LIMIT: Duration = Duration::from_secs(5 * 60);
/// Codex retries a lost connection for ever, so this long without progress ends it.
const LOST: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 20 });
const TICK: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Company {
    Anthropic,
    OpenAi,
    Google,
}

/// The program to start, and what stands before its own arguments.
#[derive(Debug, Clone)]
pub struct Program {
    pub path: PathBuf,
    pub lead: Vec<String>,
}

/// Why there is no answer.
#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Failed {
    SignedOut,
    Limit {
        resets_unix_ms: Option<u64>,
    },
    Offline,
    /// The program tried to do more than answer.
    Refused,
    NoQuotes,
    /// Settings an organisation put on this PC would reach the text.
    Managed,
    /// Too old to be kept to answering.
    Outdated,
    /// Not the company's signed program.
    Unverified,
    /// More than the program reads; nothing was sent.
    TooLong,
    /// The student stopped it.
    Stopped,
    Other,
}

/// How the run is watched from outside.
pub struct Watch<'a> {
    /// The student has stopped it.
    pub stopped: &'a dyn Fn() -> bool,
    /// The text is about to leave this PC.
    pub leaving: &'a dyn Fn() -> Result<(), ()>,
    /// The first piece of the answer has arrived. No piece is handed out: its
    /// quotes are not checked yet.
    pub writing: &'a dyn Fn(),
}

/// The settings that leave Codex with nothing to do but answer. They go with the
/// conversation, where a name one version does not know is skipped, not fatal.
fn codex_settings(servers: &[String]) -> Value {
    let off = [
        "shell_tool",
        "unified_exec",
        "apps",
        "plugins",
        "hooks",
        "multi_agent",
        "goals",
        "browser_use",
        "computer_use",
        "image_generation",
        "tool_suggest",
        "skill_mcp_dependency_install",
        "view_image",
    ];
    let features: serde_json::Map<String, Value> = off
        .iter()
        .map(|name| (name.to_string(), json!(false)))
        .collect();
    let servers: serde_json::Map<String, Value> = servers
        .iter()
        .map(|name| (name.clone(), json!({ "enabled": false })))
        .collect();
    json!({
        "features": features,
        "mcp_servers": servers,
        "web_search": "disabled",
        "project_doc_max_bytes": 0,
        "skills": { "include_instructions": false, "bundled": { "enabled": false } },
        "include_permissions_instructions": false,
        "include_environment_context": false,
        "include_apps_instructions": false,
    })
}

/// Whose service and sign-in Codex answers with.
pub struct CodexService<'a> {
    /// Forced over the person's own setting, so the text goes where the sheet says.
    pub provider: &'a str,
    /// An API key is billed apart from the plan the sheet names.
    pub plan_only: bool,
}

pub const CHATGPT: CodexService<'static> = CodexService {
    provider: "openai",
    plan_only: true,
};

/// Asks one question and stops the program. `folder` is empty and is the only
/// one the program is pointed at.
pub fn ask(
    company: Company,
    program: &Program,
    folder: &Path,
    text: &str,
    watch: &Watch<'_>,
) -> Result<String, Failed> {
    match company {
        Company::Anthropic => claude::ask(program, folder, text, &claude::RULES, watch),
        Company::OpenAi => ask_codex(program, folder, text, &CHATGPT, watch),
        Company::Google => ask_agy(program, folder, text, watch),
    }
}

pub fn ask_codex(
    program: &Program,
    folder: &Path,
    text: &str,
    service: &CodexService<'_>,
    watch: &Watch<'_>,
) -> Result<String, Failed> {
    let mut line = Line::start(program, &["app-server"], folder, watch.stopped)?;
    line.greet()?;

    let account = line.call("account/read", json!({ "refreshToken": false }))?;
    if service.plan_only && account["account"]["type"] != "chatgpt" {
        return Err(Failed::SignedOut);
    }
    // Only the names of the person's own add-on servers are used, to switch each off.
    let config = line.call("config/read", json!({}))?;
    let servers: Vec<String> = config["config"]["mcp_servers"]
        .as_object()
        .map(|servers| servers.keys().cloned().collect())
        .unwrap_or_default();

    let thread = line.call(
        "thread/start",
        json!({
            "cwd": folder,
            "sandbox": "read-only",
            "approvalPolicy": "untrusted",
            "ephemeral": true,
            "environments": [],
            "modelProvider": service.provider,
            "config": codex_settings(&servers),
        }),
    )?;
    let id = thread["thread"]["id"]
        .as_str()
        .ok_or(Failed::Other)?
        .to_string();

    (watch.leaving)().map_err(|()| Failed::Stopped)?;
    let asked = line.request(
        "turn/start",
        json!({ "threadId": id, "input": [{ "type": "text", "text": text }] }),
    )?;

    let mut answer = None;
    let mut wrote = false;
    let mut lost: Option<Instant> = None;
    loop {
        if lost.is_some_and(|since| since.elapsed() >= LOST) {
            return Err(Failed::Offline);
        }
        let Some(message) = line.read()? else {
            continue;
        };
        // A turn Codex will not start is answered with an error and nothing more.
        if message["id"] == asked
            && let Some(error) = message.get("error")
        {
            return Err(with_reset(&mut line, agy_why(error)));
        }
        let params = &message["params"];
        match message["method"].as_str() {
            Some("item/started" | "item/completed") => {
                lost = None;
                let item = &params["item"];
                match item["type"].as_str() {
                    Some("agentMessage") => {
                        let words = item["text"].as_str().unwrap_or_default();
                        let last = item["phase"] != "commentary";
                        if message["method"] == "item/completed" && last && !words.is_empty() {
                            answer = Some(words.to_string());
                        }
                    }
                    Some("userMessage" | "reasoning" | "plan" | "contextCompaction") => {}
                    _ => return Err(Failed::Refused),
                }
            }
            // One of the person's own add-on servers started after all.
            Some("mcpServer/startupStatus/updated") => return Err(Failed::Refused),
            Some("item/agentMessage/delta") => {
                lost = None;
                if !std::mem::replace(&mut wrote, true) {
                    (watch.writing)();
                }
            }
            Some("error") => {
                let why = codex_why(&params["error"]);
                if params["willRetry"] == true {
                    if why == Failed::Offline {
                        lost.get_or_insert_with(Instant::now);
                    }
                } else {
                    return Err(with_reset(&mut line, why));
                }
            }
            Some("turn/completed") => {
                let turn = &params["turn"];
                return match turn["status"].as_str() {
                    Some("completed") => answer.ok_or(Failed::NoQuotes),
                    _ => Err(with_reset(&mut line, codex_why(&turn["error"]))),
                };
            }
            _ => {}
        }
    }
}

/// Starts the company's own sign-in and waits for it to end. The program keeps
/// what signs the person in; Talaris reads none of it. `open` shows Codex's
/// page, which only the person can fill in.
pub fn sign_in(
    company: Company,
    program: &Program,
    folder: &Path,
    open: &dyn Fn(&str) -> Result<(), ()>,
    stopped: &dyn Fn() -> bool,
) -> Result<(), Failed> {
    match company {
        Company::Anthropic => claude::sign_in(program, folder, &claude::RULES, stopped),
        Company::OpenAi => sign_in_codex(program, folder, open, stopped),
        Company::Google => sign_in_agy(program, folder, stopped),
    }
}

fn sign_in_codex(
    program: &Program,
    folder: &Path,
    open: &dyn Fn(&str) -> Result<(), ()>,
    stopped: &dyn Fn() -> bool,
) -> Result<(), Failed> {
    let mut line = Line::start(program, &["app-server"], folder, stopped)?;
    line.greet()?;
    let login = line.call("account/login/start", json!({ "type": "chatgpt" }))?;
    let page = login["authUrl"]
        .as_str()
        // A program's words are never run as anything but a web page.
        .filter(|url| url.starts_with("https://"))
        .ok_or(Failed::Other)?;
    open(page).map_err(|()| Failed::Other)?;
    loop {
        let Some(message) = line.read()? else {
            continue;
        };
        if message["method"] == "account/login/completed" {
            return match message["params"]["success"].as_bool() {
                Some(true) => Ok(()),
                _ => Err(Failed::SignedOut),
            };
        }
    }
}

/// Antigravity signs in from its own console window. Nothing it prints is read,
/// since that names the account.
fn sign_in_agy(program: &Program, folder: &Path, stopped: &dyn Fn() -> bool) -> Result<(), Failed> {
    sign_in_console(program, folder, &["login"], &["login", "--status"], stopped)
}

/// A sign-in in the program's own console, then a question whose exit alone
/// says whether it worked: closing the window is not a sign-in.
fn sign_in_console(
    program: &Program,
    folder: &Path,
    login: &[&str],
    status: &[&str],
    stopped: &dyn Fn() -> bool,
) -> Result<(), Failed> {
    let command = quiet(program, login, folder);
    #[cfg(windows)]
    let flags = {
        use windows::Win32::System::Threading::{CREATE_NEW_CONSOLE, CREATE_NO_WINDOW};
        // A test run shows no window.
        if cfg!(test) {
            CREATE_NO_WINDOW.0
        } else {
            CREATE_NEW_CONSOLE.0
        }
    };
    #[cfg(not(windows))]
    let flags = 0;
    if !ran(command, flags, stopped)? {
        return Err(Failed::SignedOut);
    }
    signed_in(program, folder, status, stopped)
}

fn signed_in(
    program: &Program,
    folder: &Path,
    status: &[&str],
    stopped: &dyn Fn() -> bool,
) -> Result<(), Failed> {
    let mut command = quiet(program, status, folder);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match ran(command, hidden(), stopped)? {
        true => Ok(()),
        false => Err(Failed::SignedOut),
    }
}

fn quiet(program: &Program, args: &[&str], folder: &Path) -> Command {
    let mut command = Command::new(&program.path);
    command.args(&program.lead).args(args).current_dir(folder);
    command
}

fn hidden() -> u32 {
    #[cfg(windows)]
    return windows::Win32::System::Threading::CREATE_NO_WINDOW.0;
    #[cfg(not(windows))]
    0
}

/// A program and whatever it starts. Dropping it ends them all.
struct Held {
    child: Child,
    #[cfg(windows)]
    job: Job,
}

impl Held {
    /// Started suspended and let go only once its job holds it, so nothing it
    /// starts can be left outside.
    fn start(mut command: Command, flags: u32) -> Result<Self, Failed> {
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(
            &mut command,
            flags | windows::Win32::System::Threading::CREATE_SUSPENDED.0,
        );
        #[cfg(not(windows))]
        let _ = flags;
        Self::hold(command.spawn().map_err(|_| Failed::Other)?)
    }

    #[cfg(windows)]
    fn hold(mut child: Child) -> Result<Self, Failed> {
        let held = Job::holding(&child).and_then(|job| resume(child.id()).map(|()| job));
        match held {
            Ok(job) => Ok(Self { child, job }),
            Err(_) => {
                // reason: a program that could not be held must not run on.
                let _ = child.kill();
                // reason: the failure returned below is the one worth telling.
                let _ = child.wait();
                Err(Failed::Other)
            }
        }
    }

    #[cfg(not(windows))]
    fn hold(child: Child) -> Result<Self, Failed> {
        Ok(Self { child })
    }

    /// Whether it succeeded, once it has ended.
    fn ended(&mut self, ends: Instant, stopped: &dyn Fn() -> bool) -> Result<bool, Failed> {
        loop {
            if let Some(status) = self.child.try_wait().map_err(|_| Failed::Other)? {
                return Ok(status.success());
            }
            if stopped() {
                return Err(Failed::Stopped);
            }
            if Instant::now() >= ends {
                return Err(Failed::Other);
            }
            std::thread::sleep(TICK);
        }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        #[cfg(windows)]
        self.job.end();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Lets a suspended process go. It has one thread until it runs.
#[cfg(windows)]
fn resume(process: u32) -> windows::core::Result<()> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    use windows::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)? };
    let mut entry = THREADENTRY32 {
        dwSize: size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    let mut next = unsafe { Thread32First(snapshot, &mut entry) };
    let mut resumed = Err(windows::core::Error::from(
        windows::Win32::Foundation::E_FAIL,
    ));
    while next.is_ok() {
        if entry.th32OwnerProcessID == process {
            resumed = unsafe {
                OpenThread(THREAD_SUSPEND_RESUME, false, entry.th32ThreadID).and_then(|thread| {
                    let was = ResumeThread(thread);
                    let _ = CloseHandle(thread);
                    match was {
                        u32::MAX => Err(windows::core::Error::from_win32()),
                        _ => Ok(()),
                    }
                })
            };
            break;
        }
        next = unsafe { Thread32Next(snapshot, &mut entry) };
    }
    let _ = unsafe { CloseHandle(snapshot) };
    resumed
}

/// Runs a command to its end, and ends it with whatever it started when the
/// person cancels or it takes too long. True when it succeeded.
fn ran(command: Command, flags: u32, stopped: &dyn Fn() -> bool) -> Result<bool, Failed> {
    Held::start(command, flags)?.ended(Instant::now() + LIMIT, stopped)
}

fn codex_why(error: &Value) -> Failed {
    let info = &error["codexErrorInfo"];
    let name = info
        .as_str()
        .or_else(|| {
            info.as_object()
                .and_then(|o| o.keys().next().map(String::as_str))
        })
        .unwrap_or_default();
    let status = info[name]["httpStatusCode"].as_u64();
    match (name, status) {
        ("usageLimitExceeded", _) => Failed::Limit {
            resets_unix_ms: None,
        },
        ("unauthorized", _) | (_, Some(401)) => Failed::SignedOut,
        (
            "responseStreamDisconnected"
            | "httpConnectionFailed"
            | "responseStreamConnectionFailed",
            None,
        ) => Failed::Offline,
        _ => Failed::Other,
    }
}

/// Adds when the plan opens again, if Codex can say.
fn with_reset(line: &mut Line<'_>, why: Failed) -> Failed {
    if !matches!(why, Failed::Limit { .. }) {
        return why;
    }
    let resets_unix_ms = line
        .call("account/rateLimits/read", json!({}))
        .ok()
        .and_then(|reply| {
            ["primary", "secondary"]
                .iter()
                .map(|window| &reply["rateLimits"][window])
                .filter(|window| window["usedPercent"].as_f64().is_some_and(|p| p >= 100.0))
                .filter_map(|window| window["resetsAt"].as_u64())
                .max()
        })
        .map(|seconds| seconds * 1000);
    Failed::Limit { resets_unix_ms }
}

fn ask_agy(
    program: &Program,
    folder: &Path,
    text: &str,
    watch: &Watch<'_>,
) -> Result<String, Failed> {
    // Its own sandbox, none of the person's add-ons or rules, and no telemetry.
    let flags = [
        "acp",
        "--include-default-customizations=false",
        "--sandbox",
        "--disable-telemetry",
    ];
    let mut line = Line::start(program, &flags, folder, watch.stopped)?;
    line.call(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false,
            },
            "clientInfo": { "name": "talaris", "title": "Talaris", "version": env!("CARGO_PKG_VERSION") },
        }),
    )?;
    let session = line.call("session/new", json!({ "cwd": folder, "mcpServers": [] }))?;
    let id = session["sessionId"]
        .as_str()
        .ok_or(Failed::Other)?
        .to_string();
    // The mode that asks before it acts, so that everything asked can be refused.
    let mode = session["modes"]["currentModeId"].as_str();
    if mode.is_some_and(|mode| mode != "default") {
        line.call(
            "session/set_mode",
            json!({ "sessionId": id, "modeId": "default" }),
        )?;
    }

    (watch.leaving)().map_err(|()| Failed::Stopped)?;
    let asked = line.request(
        "session/prompt",
        json!({ "sessionId": id, "prompt": [{ "type": "text", "text": text }] }),
    )?;

    let mut answer = String::new();
    let mut wrote = false;
    // A later word about a call may leave out its kind, so thinking calls are kept.
    let mut thinking = Vec::new();
    loop {
        let Some(message) = line.read()? else {
            continue;
        };
        if message["method"] == "session/update" {
            let update = &message["params"]["update"];
            match update["sessionUpdate"].as_str() {
                Some("agent_message_chunk") => {
                    if !std::mem::replace(&mut wrote, true) {
                        (watch.writing)();
                    }
                    answer.push_str(update["content"]["text"].as_str().unwrap_or_default());
                }
                // Refused unless known to be thinking: a kind left out may be
                // any tool's.
                Some("tool_call") => {
                    if update["kind"] != "think" {
                        return Err(Failed::Refused);
                    }
                    thinking.push(update["toolCallId"].clone());
                }
                Some("tool_call_update") => {
                    let kind = &update["kind"];
                    if !thinking.contains(&update["toolCallId"])
                        || !(kind.is_null() || kind == "think")
                    {
                        return Err(Failed::Refused);
                    }
                }
                _ => {}
            }
        } else if message["id"] == asked && message.get("method").is_none() {
            if let Some(error) = message.get("error") {
                return Err(agy_why(error));
            }
            return match message["result"]["stopReason"].as_str() {
                Some("end_turn" | "max_tokens") if !answer.is_empty() => Ok(answer),
                Some("end_turn" | "max_tokens") => Err(Failed::NoQuotes),
                _ => Err(Failed::Other),
            };
        }
    }
}

/// ACP names one error, a missing sign-in; the rest are known only by their words.
fn agy_why(error: &Value) -> Failed {
    let words = format!(
        "{} {}",
        error["message"].as_str().unwrap_or_default(),
        error["data"]
    )
    .to_lowercase();
    let has = |any: &[&str]| any.iter().any(|w| words.contains(w));
    if error["code"] == -32000 || has(&["authentication required", "unauthenticated"]) {
        Failed::SignedOut
    } else if has(&[
        "quota",
        "rate limit",
        "resource_exhausted",
        "resource exhausted",
        "429",
    ]) {
        Failed::Limit {
            resets_unix_ms: None,
        }
    } else if has(&["network", "dns", "offline", "connection", "unreachable"]) {
        Failed::Offline
    } else {
        Failed::Other
    }
}

/// How a program's request to do something is turned down.
fn refusal(request: &Value) -> Value {
    let id = &request["id"];
    let result = match request["method"].as_str().unwrap_or_default() {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            json!({ "decision": "decline" })
        }
        "execCommandApproval" | "applyPatchApproval" => json!({ "decision": "denied" }),
        "mcpServer/elicitation/request" => json!({ "action": "decline" }),
        "session/request_permission" => {
            let no = request["params"]["options"]
                .as_array()
                .and_then(|all| all.iter().find(|o| o["kind"] == "reject_once"));
            match no {
                Some(option) => json!({
                    "outcome": { "outcome": "selected", "optionId": option["optionId"] }
                }),
                None => json!({ "outcome": { "outcome": "cancelled" } }),
            }
        }
        _ => {
            return json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": "Talaris does not allow this." },
            });
        }
    };
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// One running program and the JSON lines to and from it.
struct Line<'a> {
    input: ChildStdin,
    output: Receiver<String>,
    /// Ends the program and whatever it started, also if Talaris dies.
    _held: Held,
    stopped: &'a dyn Fn() -> bool,
    ends: Instant,
    last: u64,
}

impl<'a> Line<'a> {
    fn start(
        program: &Program,
        args: &[&str],
        folder: &Path,
        stopped: &'a dyn Fn() -> bool,
    ) -> Result<Self, Failed> {
        let mut command = quiet(program, args, folder);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Its own notes can name the account.
            .stderr(Stdio::null());
        let mut held = Held::start(command, hidden())?;
        let input = held.child.stdin.take().ok_or(Failed::Other)?;
        let lines = BufReader::new(held.child.stdout.take().ok_or(Failed::Other)?).lines();
        let (sender, output) = channel();
        std::thread::spawn(move || {
            for line in lines.map_while(Result::ok) {
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            input,
            output,
            _held: held,
            stopped,
            ends: Instant::now() + LIMIT,
            last: 0,
        })
    }

    /// What `codex app-server` is told before anything is asked of it.
    fn greet(&mut self) -> Result<(), Failed> {
        let hello = json!({
            "clientInfo": { "name": "talaris", "title": "Talaris", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true },
        });
        self.call("initialize", hello)?;
        self.send(&json!({ "method": "initialized" }))
    }

    fn send(&mut self, message: &Value) -> Result<(), Failed> {
        let mut line = message.to_string();
        line.push('\n');
        self.input
            .write_all(line.as_bytes())
            .and_then(|()| self.input.flush())
            .map_err(|_| Failed::Other)
    }

    fn request(&mut self, method: &str, params: Value) -> Result<u64, Failed> {
        self.last += 1;
        let id = self.last;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        Ok(id)
    }

    /// The next message, or none within a tick. What the program asks to do is
    /// refused here, whenever it asks.
    fn read(&mut self) -> Result<Option<Value>, Failed> {
        if (self.stopped)() {
            return Err(Failed::Stopped);
        }
        if Instant::now() >= self.ends {
            return Err(Failed::Other);
        }
        let line = match self.output.recv_timeout(TICK) {
            Ok(line) => line,
            Err(RecvTimeoutError::Timeout) => return Ok(None),
            Err(RecvTimeoutError::Disconnected) => return Err(Failed::Other),
        };
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            return Ok(None);
        };
        if message.get("id").is_some() && message.get("method").is_some() {
            self.send(&refusal(&message))?;
            return Ok(None);
        }
        Ok(Some(message))
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, Failed> {
        let id = self.request(method, params)?;
        loop {
            let Some(mut message) = self.read()? else {
                continue;
            };
            if message["id"] == id {
                if let Some(error) = message.get("error") {
                    return Err(agy_why(error));
                }
                return Ok(message["result"].take());
            }
        }
    }
}

/// A Windows job object: closing it ends every process in it.
#[cfg(windows)]
struct Job(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Job {
    fn holding(child: &Child) -> windows::core::Result<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };

        let job = Self(unsafe { CreateJobObjectW(None, None)? });
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                size_of_val(&limits) as u32,
            )?;
            AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle()))?;
        }
        Ok(job)
    }

    fn end(&self) {
        let _ = unsafe { windows::Win32::System::JobObjects::TerminateJobObject(self.0, 1) };
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        let _ = unsafe { windows::Win32::Foundation::CloseHandle(self.0) };
    }
}

/// Where the company's own installer puts the program, else wherever `PATH` has it.
pub fn find(company: Company) -> Option<Program> {
    // A debug build may be pointed at a stand-in.
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os(stand_in(company)) {
        let path = PathBuf::from(path);
        return path.is_file().then_some(Program {
            path,
            lead: Vec::new(),
        });
    }
    let (root, home, names) = installed_as(company);
    let installed = std::env::var_os(root).map(|root| PathBuf::from(root).join(home));
    let path = std::env::var_os("PATH").unwrap_or_default();
    first_of(
        installed.into_iter().chain(std::env::split_paths(&path)),
        names,
    )
    .map(|path| Program {
        path,
        lead: Vec::new(),
    })
}

/// The folder the company's installer uses, and the names looked for. Claude
/// Code only as its own program: a command shim would run a shell.
fn installed_as(company: Company) -> (&'static str, &'static str, &'static [&'static str]) {
    match company {
        Company::Anthropic => ("USERPROFILE", r".local\bin", &["claude.exe"]),
        Company::OpenAi => (
            "LOCALAPPDATA",
            r"Programs\OpenAI\Codex\bin",
            &["codex.exe", "codex.cmd"],
        ),
        Company::Google => ("LOCALAPPDATA", r"agy\bin", &["agy.exe"]),
    }
}

fn first_of(folders: impl Iterator<Item = PathBuf>, names: &[&str]) -> Option<PathBuf> {
    folders
        .filter(|folder| folder.is_absolute())
        .flat_map(|folder| names.iter().map(move |name| folder.join(name)))
        .find(|path| path.is_file())
}

#[cfg(debug_assertions)]
fn stand_in(company: Company) -> &'static str {
    match company {
        Company::Anthropic => "TALARIS_CLAUDE",
        Company::OpenAi => "TALARIS_CODEX",
        Company::Google => "TALARIS_AGY",
    }
}

#[cfg(test)]
mod tests;
