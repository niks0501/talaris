use std::cell::Cell;

use super::*;

// Intent, from the task's ask: the company's program is started only for one
// question, in an empty folder and read-only, is refused whatever it asks
// to do, gets only the text shown on the sheet and is stopped afterwards.

const TEXT: &str = "Question: Do my quotes hold up?\n\nP02 0:04  It is quiet, and nobody asks me to help with the dishes.";
const ANSWER: &str = "Quiet matters.\n\"nobody asks me to help with the dishes\"";

struct Run {
    answer: Result<String, Failed>,
    left: bool,
    /// How often the sheet was told the answer had begun.
    began: usize,
    log: PathBuf,
    folder: tempfile::TempDir,
    _home: tempfile::TempDir,
}

impl Run {
    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.log)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    /// What the program was sent under this method.
    fn sent(&self, method: &str) -> Option<Value> {
        self.log()
            .into_iter()
            .find(|e| e["got"]["method"] == method)
            .map(|e| e["got"]["params"].clone())
    }

    fn reply(&self, id: &str) -> Value {
        self.log()
            .into_iter()
            .find(|e| e["got"]["id"] == id)
            .map(|e| e["got"].clone())
            .unwrap()
    }

    fn outlived(&self) -> bool {
        std::thread::sleep(Duration::from_secs(3));
        self.log().iter().any(|e| e["outlived"] == true)
    }
}

fn stand_in_program(mode: &str, log: &Path) -> Program {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("stand-in/agent.mjs");
    Program {
        path: "node".into(),
        lead: vec![
            script.display().to_string(),
            mode.into(),
            log.display().to_string(),
        ],
    }
}

/// The stand-in is not Anthropic's and this PC may be managed, so both are
/// answered here.
const UNMANAGED: claude::Rules<'static> = claude::Rules {
    signed: &|_| true,
    managed: &|| false,
};

fn run_stopping(company: Company, mode: &str, stopped: &dyn Fn(&Path) -> bool) -> Run {
    let home = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let log = home.path().join("log.jsonl");
    let program = stand_in_program(mode, &log);
    let left = Cell::new(false);
    let leaving = || {
        left.set(true);
        Ok(())
    };
    let stopped = || stopped(&log);
    let began = Cell::new(0);
    let writing = || began.set(began.get() + 1);
    let watch = Watch {
        stopped: &stopped,
        leaving: &leaving,
        writing: &writing,
    };
    Run {
        answer: match company {
            Company::Anthropic => claude::ask(&program, folder.path(), TEXT, &UNMANAGED, &watch),
            _ => ask(company, &program, folder.path(), TEXT, &watch),
        },
        left: left.get(),
        began: began.get(),
        log,
        folder,
        _home: home,
    }
}

fn run(company: Company, mode: &str) -> Run {
    run_stopping(company, mode, &|_| false)
}

#[test]
fn chatgpt_gets_only_the_shown_text_and_codex_is_stopped() {
    let run = run(Company::OpenAi, "ok");
    // Once, however many pieces the answer came in.
    assert_eq!(run.began, 1);
    assert_eq!(run.answer, Ok(ANSWER.into()));
    assert!(run.left);
    assert_eq!(
        run.sent("turn/start").unwrap()["input"],
        json!([{ "type": "text", "text": TEXT }])
    );
    let thread = run.sent("thread/start").unwrap();
    assert_eq!(thread["sandbox"], "read-only");
    assert_eq!(thread["approvalPolicy"], "untrusted");
    assert_eq!(thread["ephemeral"], true);
    assert_eq!(thread["environments"], json!([]));
    assert_eq!(thread["modelProvider"], "openai");
    assert_eq!(thread["cwd"], json!(run.folder.path()));
    assert_eq!(thread["config"]["features"]["shell_tool"], false);
    assert_eq!(
        thread["config"]["mcp_servers"]["users_own"]["enabled"],
        false
    );
    assert_eq!(run.log()[0]["started"], "app-server");
    assert!(!run.outlived(), "Codex was left running");
}

#[test]
fn codex_is_refused_whatever_it_asks_to_do() {
    let run = run(Company::OpenAi, "asks");
    assert_eq!(run.answer, Ok(ANSWER.into()));
    assert_eq!(run.reply("ask-0")["result"]["decision"], "decline");
    assert_eq!(run.reply("ask-1")["error"]["code"], -32601);
}

#[test]
fn a_codex_that_runs_something_gives_no_answer() {
    assert_eq!(run(Company::OpenAi, "runs").answer, Err(Failed::Refused));
}

#[test]
fn nothing_leaves_codex_without_a_chatgpt_sign_in() {
    for mode in ["signed_out", "api_key"] {
        let run = run(Company::OpenAi, mode);
        assert_eq!(run.answer, Err(Failed::SignedOut), "{mode}");
        assert!(!run.left, "{mode}");
        assert_eq!(run.sent("turn/start"), None, "{mode}");
    }
}

#[test]
fn codex_says_why_there_is_no_answer() {
    assert_eq!(
        run(Company::OpenAi, "limit").answer,
        Err(Failed::Limit {
            resets_unix_ms: Some(1_798_230_000_000)
        })
    );
    assert_eq!(run(Company::OpenAi, "offline").answer, Err(Failed::Offline));
    assert_eq!(run(Company::OpenAi, "quiet").answer, Err(Failed::NoQuotes));
    assert_eq!(
        run(Company::OpenAi, "turned_down").answer,
        Err(Failed::Limit {
            resets_unix_ms: Some(1_798_230_000_000)
        })
    );
}

#[test]
fn stopping_ends_codex_and_whatever_it_started() {
    // Stopped once the program has the question.
    let run = run_stopping(Company::OpenAi, "hang", &|log| {
        std::fs::read_to_string(log).is_ok_and(|log| log.contains("turn/start"))
    });
    assert_eq!(run.answer, Err(Failed::Stopped));
    assert!(!run.outlived(), "something was left running");
}

#[test]
fn antigravity_gets_only_the_shown_text_and_agy_is_stopped() {
    let run = run(Company::Google, "ok");
    assert_eq!(run.began, 1);
    assert_eq!(run.answer, Ok(ANSWER.into()));
    assert_eq!(
        run.sent("session/prompt").unwrap()["prompt"],
        json!([{ "type": "text", "text": TEXT }])
    );
    assert_eq!(
        run.sent("initialize").unwrap()["clientCapabilities"],
        json!({ "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false })
    );
    assert_eq!(run.sent("session/new").unwrap()["mcpServers"], json!([]));
    assert_eq!(run.sent("session/set_mode").unwrap()["modeId"], "default");
    assert_eq!(run.log()[0]["started"], "acp");
    assert_eq!(
        run.log()[0]["flags"],
        json!([
            "--include-default-customizations=false",
            "--sandbox",
            "--disable-telemetry"
        ])
    );
    assert!(!run.outlived(), "agy was left running");
}

#[test]
fn agy_is_refused_whatever_it_asks_to_do() {
    let run = run(Company::Google, "asks");
    assert_eq!(run.answer, Ok(ANSWER.into()));
    assert_eq!(
        run.reply("ask-0")["result"]["outcome"],
        json!({ "outcome": "selected", "optionId": "no" })
    );
    assert_eq!(run.reply("ask-1")["error"]["code"], -32601);
}

#[test]
fn antigravity_says_why_there_is_no_answer() {
    for mode in ["runs", "unnamed", "unannounced"] {
        assert_eq!(
            run(Company::Google, mode).answer,
            Err(Failed::Refused),
            "{mode}"
        );
    }
    assert_eq!(run(Company::Google, "thinks").answer, Ok(ANSWER.into()));
    assert_eq!(
        run(Company::Google, "limit").answer,
        Err(Failed::Limit {
            resets_unix_ms: None
        })
    );
    let signed_out = run(Company::Google, "signed_out");
    assert_eq!(signed_out.answer, Err(Failed::SignedOut));
    assert!(!signed_out.left);
}

/// What the stand-in wrote down, nothing when it was never started.
fn noted(log: &Path) -> Vec<Value> {
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

/// One question to the stand-in under other rules, text or stop.
fn claude_with(
    mode: &str,
    text: &str,
    rules: &claude::Rules<'_>,
    leaving: Result<(), ()>,
    stop_at: Option<&str>,
) -> (Result<String, Failed>, Vec<Value>) {
    let home = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let log = home.path().join("log.jsonl");
    let program = stand_in_program(mode, &log);
    let stopped = || {
        stop_at
            .is_some_and(|word| std::fs::read_to_string(&log).is_ok_and(|log| log.contains(word)))
    };
    let watch = Watch {
        stopped: &stopped,
        leaving: &|| leaving,
        writing: &|| {},
    };
    let answer = claude::ask(&program, folder.path(), text, rules, &watch);
    (answer, noted(&log))
}

// Intent, TALA-113: Claude Code gets the shown text once it is on record,
// and nothing it can do but answer.
#[test]
fn claude_gets_only_the_shown_text_and_is_stopped() {
    let run = run(Company::Anthropic, "ok");
    assert_eq!(run.answer, Ok(ANSWER.into()));
    assert_eq!(run.began, 1);
    assert!(run.left);
    let log = run.log();
    let asked = log.iter().find(|e| e["started"] == "-p").unwrap();
    let flags: Vec<&str> = asked["flags"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for kept in [
        &["--safe-mode"][..],
        &["--tools", ""],
        &["--disallowedTools", "*"],
        &["--strict-mcp-config"],
        &["--no-session-persistence"],
        &["--permission-prompts", "none"],
    ] {
        assert!(flags.windows(kept.len()).any(|w| w == kept), "{kept:?}");
    }
    let cwd = PathBuf::from(asked["cwd"].as_str().unwrap());
    assert_eq!(
        cwd.canonicalize().unwrap(),
        run.folder.path().canonicalize().unwrap()
    );
    let sent = log.iter().find(|e| !e["stdin"].is_null()).unwrap();
    assert_eq!(sent["stdin"], TEXT);
    assert_eq!(sent["env"]["CLAUDE_CODE_DISABLE_ARTIFACT"], "1");
    assert!(!run.outlived(), "Claude Code was left running");
}

#[test]
fn claude_code_gets_nothing_that_could_not_be_put_on_record() {
    let (answer, log) = claude_with("ok", TEXT, &UNMANAGED, Err(()), None);
    assert_eq!(answer, Err(Failed::Stopped));
    assert!(
        log.iter()
            .all(|e| e["stdin"].as_str().unwrap_or_default().is_empty())
    );
}

#[test]
fn claude_code_gives_no_answer_when_it_could_do_more() {
    for mode in ["runs", "tool_offered"] {
        assert_eq!(
            run(Company::Anthropic, mode).answer,
            Err(Failed::Refused),
            "{mode}"
        );
    }
    assert_eq!(run(Company::Anthropic, "hook").answer, Err(Failed::Managed));
}

#[test]
fn claude_code_says_why_there_is_no_answer() {
    let turned_away = run(Company::Anthropic, "turned_away");
    assert_eq!(turned_away.answer, Err(Failed::SignedOut));
    assert_eq!(turned_away.began, 0);

    let why = |mode| run(Company::Anthropic, mode).answer;
    assert_eq!(
        why("limit"),
        Err(Failed::Limit {
            resets_unix_ms: Some(1_798_230_000_000)
        })
    );
    assert_eq!(why("offline"), Err(Failed::Offline));
    assert_eq!(why("quiet"), Err(Failed::NoQuotes));
    // Text without its final line, or a failed exit after one, is not an answer.
    assert_eq!(why("unfinished"), Err(Failed::Other));
    assert_eq!(why("fails_after"), Err(Failed::Other));
}

#[test]
fn nothing_leaves_claude_code_unless_it_may_be_asked() {
    let managed = claude::Rules {
        signed: &|_| true,
        managed: &|| true,
    };
    let unsigned = claude::Rules {
        signed: &|_| false,
        managed: &|| false,
    };
    let long = "a".repeat(10 * 1024 * 1024 + 1);
    for (text, rules, why) in [
        (TEXT, &managed, Failed::Managed),
        (TEXT, &unsigned, Failed::Unverified),
        (&long, &UNMANAGED, Failed::TooLong),
    ] {
        let (answer, log) = claude_with("ok", text, rules, Ok(()), None);
        assert_eq!(answer, Err(why.clone()));
        assert!(log.is_empty(), "{why:?}: the program was started");
    }
    for (mode, why) in [("old", Failed::Outdated), ("signed_out", Failed::SignedOut)] {
        let run = run(Company::Anthropic, mode);
        assert_eq!(run.answer, Err(why), "{mode}");
        assert!(!run.left, "{mode}");
        assert!(run.log().iter().all(|e| e["started"] != "-p"), "{mode}");
    }
}

#[test]
fn stopping_ends_claude_code_and_whatever_it_started() {
    let run = run_stopping(Company::Anthropic, "hang", &|log| {
        std::fs::read_to_string(log).is_ok_and(|log| log.contains("\"left\""))
    });
    assert_eq!(run.answer, Err(Failed::Stopped));
    assert!(!run.outlived(), "something was left running");
}

#[test]
fn stop_is_heard_while_claude_code_takes_no_text() {
    // More than a pipe holds.
    let long = "a".repeat(4 * 1024 * 1024);
    let (answer, _) = claude_with("stalled", &long, &UNMANAGED, Ok(()), Some("stalled"));
    assert_eq!(answer, Err(Failed::Stopped));
}

/// Intent, TALA-113: what Claude Code leaves running is ended rather than
/// waited for, past every time limit and Stop.
#[test]
fn what_claude_code_leaves_running_is_not_waited_for() {
    // More than a pipe holds, so the writing is still going when it ends.
    let long = "a".repeat(4 * 1024 * 1024);
    for mode in ["holds_output", "holds_input"] {
        let started = Instant::now();
        let _ = claude_with(mode, &long, &UNMANAGED, Ok(()), None);
        // Far under the half minute either is left running for.
        assert!(started.elapsed() < Duration::from_secs(15), "{mode}");
    }
}

#[test]
fn claude_code_is_looked_for_only_as_its_own_program() {
    let shims = tempfile::tempdir().unwrap();
    let installed = tempfile::tempdir().unwrap();
    for name in ["claude.cmd", "claude.ps1", "claude"] {
        std::fs::write(shims.path().join(name), "").unwrap();
    }
    std::fs::write(installed.path().join("claude.exe"), "").unwrap();
    let folders = [shims.path().to_path_buf(), installed.path().to_path_buf()];
    assert_eq!(
        first_of(folders.into_iter(), installed_as(Company::Anthropic).2),
        Some(installed.path().join("claude.exe"))
    );
}

#[test]
fn settings_an_organisation_left_are_noticed() {
    let folder = tempfile::tempdir().unwrap();
    let files = [
        folder.path().join("managed-settings.json"),
        folder.path().join("managed-settings.d"),
    ];
    assert!(!claude::any_there(&files));
    std::fs::create_dir(&files[1]).unwrap();
    assert!(claude::any_there(&files));
}

/// Intent, TALA-113: one press signs in through Claude Code and ticks only
/// once it says it is signed in.
#[test]
fn signing_in_to_claude_code_is_its_own_and_says_how_it_went() {
    let sign_in = |mode: &str, rules: &claude::Rules<'_>, waits: Duration| {
        let home = tempfile::tempdir().unwrap();
        let log = home.path().join("log.jsonl");
        let program = stand_in_program(mode, &log);
        let started = Instant::now();
        let cancelled = || started.elapsed() >= waits;
        let came = claude::sign_in(&program, home.path(), rules, &cancelled);
        let steps: Vec<String> = noted(&log)
            .iter()
            .filter(|e| e["started"] == "auth")
            .map(|e| e["flags"][0].as_str().unwrap().to_string())
            .collect();
        (came, steps)
    };
    let long = Duration::from_secs(60);
    let both = vec!["login".to_string(), "status".to_string()];
    assert_eq!(sign_in("ok", &UNMANAGED, long), (Ok(()), both.clone()));
    assert_eq!(
        sign_in("login_fails", &UNMANAGED, long),
        (Err(Failed::SignedOut), vec!["login".to_string()])
    );
    assert_eq!(
        sign_in("login_unfinished", &UNMANAGED, long),
        (Err(Failed::SignedOut), both)
    );
    assert_eq!(
        sign_in("login_waits", &UNMANAGED, Duration::from_secs(2)).0,
        Err(Failed::Stopped)
    );
    let unsigned = claude::Rules {
        signed: &|_| false,
        managed: &|| false,
    };
    assert_eq!(
        sign_in("ok", &unsigned, long),
        (Err(Failed::Unverified), Vec::new())
    );
}

// Intent, TALA-113: the installed Claude Code takes the chosen settings
// together, and the person's own hooks, instructions, add-ons and telemetry
// neither run nor receive the text.
#[test]
#[ignore = "needs Claude Code installed"]
fn the_installed_claude_code_does_nothing_but_answer() {
    let claude = find(Company::Anthropic).expect("Claude Code is installed");
    assert!(claude::signed_by_anthropic(&claude.path));
    let scratch = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("stand-in/lockdown-claude.mjs");
    let program = Program {
        path: "node".into(),
        lead: [script.as_path(), scratch.path(), &claude.path]
            .map(|p| p.display().to_string())
            .into(),
    };
    let began = Cell::new(false);
    let watch = Watch {
        stopped: &|| false,
        leaving: &|| Ok(()),
        writing: &|| began.set(true),
    };
    let answer = claude::ask(&program, folder.path(), TEXT, &UNMANAGED, &watch);
    assert_eq!(answer, Ok("Finding. \"hello there\"".into()));
    assert!(began.get(), "the answer's first piece was not noticed");

    let requests = std::fs::read_to_string(scratch.path().join("requests.jsonl")).unwrap();
    println!("{requests}");
    let asked: Vec<Value> = requests
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|request| request.to_string().contains("nobody asks me"))
        .collect();
    assert_eq!(asked.len(), 1, "the text went somewhere else too");
    let url = asked[0]["url"].as_str().unwrap();
    assert!(url.starts_with("/v1/messages"), "{url}");
    let body: Value = serde_json::from_str(asked[0]["body"].as_str().unwrap()).unwrap();
    assert!(body["tools"].as_array().is_none_or(Vec::is_empty));
    let folder_name = folder.path().file_name().unwrap().to_str().unwrap();
    for kept_here in [folder_name, "USERS-OWN-INSTRUCTIONS-MARKER"] {
        assert!(!requests.contains(kept_here), "{kept_here} was sent");
    }
    // Claude Code calls Anthropic on its own too, now and then; no other host.
    for line in requests.lines() {
        let reached: Value = serde_json::from_str(line).unwrap();
        if let Some(host) = reached["connect"].as_str() {
            assert_eq!(host, "api.anthropic.com:443", "something else was reached");
        }
    }
    assert!(!requests.contains("/telemetry"), "telemetry was sent");
    assert!(!scratch.path().join("add-on-ran.txt").exists());

    // No copy of the conversation is left in Claude Code's own folder.
    let mut folders = vec![scratch.path().join("claude-config")];
    while let Some(next) = folders.pop() {
        for entry in std::fs::read_dir(next).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
            } else {
                let kept = String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into_owned();
                assert!(!kept.contains("nobody asks me"), "{}", path.display());
            }
        }
    }
}

#[test]
#[ignore = "needs Claude Code installed"]
fn only_anthropics_own_program_counts_as_claude_code() {
    let claude = find(Company::Anthropic).expect("Claude Code is installed");
    assert!(claude::signed_by_anthropic(&claude.path));
    // Signed by others, or not at all.
    let windows = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    assert!(!claude::signed_by_anthropic(
        &windows.join(r"System32\cmd.exe")
    ));
    assert!(!claude::signed_by_anthropic(
        &std::env::current_exe().unwrap()
    ));
}

/// Signs in through the stand-in and gives back what Talaris opened.
fn sign_in_to(company: Company, mode: &str, waits: Duration) -> (Result<(), Failed>, Vec<String>) {
    let home = tempfile::tempdir().unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("stand-in/agent.mjs");
    let program = Program {
        path: "node".into(),
        lead: vec![
            script.display().to_string(),
            mode.into(),
            home.path().join("log.jsonl").display().to_string(),
        ],
    };
    let opened = std::cell::RefCell::new(Vec::new());
    let open = |page: &str| {
        opened.borrow_mut().push(page.to_string());
        Ok(())
    };
    let started = Instant::now();
    let cancelled = || started.elapsed() >= waits;
    let came = sign_in(company, &program, home.path(), &open, &cancelled);
    (came, opened.into_inner())
}

/// Intent: TALA-81, one press signs in through the company's own program,
/// Talaris opening only its web page, and Cancel ends the wait.
#[test]
fn signing_in_is_the_companys_own_and_says_how_it_went() {
    let long = Duration::from_secs(60);
    let page = vec!["https://sign-in.invalid/start".to_string()];
    assert_eq!(
        sign_in_to(Company::OpenAi, "ok", long),
        (Ok(()), page.clone())
    );
    assert_eq!(
        sign_in_to(Company::OpenAi, "login_fails", long),
        (Err(Failed::SignedOut), page.clone())
    );
    assert_eq!(
        sign_in_to(Company::OpenAi, "odd_page", long),
        (Err(Failed::Other), Vec::new())
    );
    assert_eq!(
        sign_in_to(Company::OpenAi, "login_waits", Duration::from_secs(2)),
        (Err(Failed::Stopped), page)
    );

    assert_eq!(
        sign_in_to(Company::Google, "ok", long),
        (Ok(()), Vec::new())
    );
    for mode in ["login_fails", "login_unfinished"] {
        assert_eq!(
            sign_in_to(Company::Google, mode, long).0,
            Err(Failed::SignedOut),
            "{mode}"
        );
    }
    assert_eq!(
        sign_in_to(Company::Google, "login_waits", Duration::from_secs(1)).0,
        Err(Failed::Stopped)
    );
}

/// Intent: TALA-81, the installed Codex offers a web page to sign in on, and
/// stops waiting when cancelled. Run with CODEX_HOME set to an empty folder,
/// so that no sign-in of the person's is read or replaced. No page is opened.
#[test]
#[ignore = "needs Codex installed and internet"]
fn the_installed_codex_offers_a_page_to_sign_in_on() {
    let codex = find(Company::OpenAi).expect("Codex is installed");
    let home = std::env::var("CODEX_HOME").expect("CODEX_HOME names an empty folder");
    assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0, "{home}");
    let folder = tempfile::tempdir().unwrap();
    let opened = std::cell::RefCell::new(String::new());
    let open = |page: &str| {
        opened.replace(page.to_string());
        Ok(())
    };
    let cancelled = || !opened.borrow().is_empty();
    let came = sign_in(Company::OpenAi, &codex, folder.path(), &open, &cancelled);
    assert_eq!(came, Err(Failed::Stopped));
    // Only the site is shown: the rest of the address belongs to this attempt.
    let page = opened.into_inner();
    let site: String = page.split('/').take(3).collect::<Vec<_>>().join("/");
    assert_eq!(site, "https://auth.openai.com");
}

/// The installed Codex, against a model on this PC: it takes no sign-in and
/// no internet, and is run by hand since it needs Codex installed.
#[test]
#[ignore = "needs Codex installed"]
fn the_installed_codex_runs_nothing_for_a_model_that_asks() {
    let codex = find(Company::OpenAi).expect("Codex is installed");
    let scratch = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("stand-in/lockdown.mjs");
    let program = Program {
        path: "node".into(),
        lead: [script.as_path(), scratch.path(), &codex.path]
            .map(|p| p.display().to_string())
            .into(),
    };
    let service = CodexService {
        provider: "mock",
        plan_only: false,
    };
    let began = Cell::new(false);
    let watch = Watch {
        stopped: &|| false,
        leaving: &|| Ok(()),
        writing: &|| began.set(true),
    };
    let answer = ask_codex(&program, folder.path(), TEXT, &service, &watch);
    assert_eq!(answer, Ok("Finding. \"hello there\"".into()));
    assert!(began.get(), "the answer's first piece was not noticed");

    let requests = std::fs::read_to_string(scratch.path().join("requests.jsonl")).unwrap();
    let first: Value = serde_json::from_str(requests.lines().next().unwrap()).unwrap();
    let tools: Vec<&str> = first["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str().or(t["type"].as_str()))
        .collect();
    println!("tools offered: {tools:?}");
    for item in first["input"].as_array().unwrap() {
        let words = item["content"][0]["text"].as_str().unwrap_or_default();
        let start: String = words.chars().take(90).collect();
        println!("input {}: {} chars: {start:?}", item["role"], words.len());
    }
    assert_eq!(tools, ["apply_patch", "tool_search"]);
    assert_eq!(
        first["input"].as_array().unwrap().last().unwrap()["content"],
        json!([{ "type": "input_text", "text": TEXT }])
    );
    let folder_name = folder.path().file_name().unwrap().to_str().unwrap();
    assert!(
        !requests.contains(folder_name),
        "the folder's path was sent"
    );
    assert!(!scratch.path().join("add-on-started.txt").exists());
    assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0);

    let pid = std::fs::read_to_string(scratch.path().join("codex.pid")).unwrap();
    let list = Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .unwrap();
    assert!(
        !String::from_utf8_lossy(&list.stdout).contains("codex"),
        "Codex was left running"
    );
}
