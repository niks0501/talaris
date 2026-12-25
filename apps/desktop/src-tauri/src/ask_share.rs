//! The one share that is on, and what an AI app's reader may do with it.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use talaris_core::ask::{Answer, AskRecord, Finding, Hiding, bounded_findings};

pub const SHARE_LASTS: Duration = Duration::from_secs(24 * 60 * 60);

const NOTHING: &str = "Nothing is shared.";

pub fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[derive(Clone)]
pub struct Active {
    pub job_id: String,
    pub job_dir: PathBuf,
    pub record_id: String,
    pub app: String,
    pub text: String,
    pub hidden: Vec<String>,
    /// What was hidden when the text was built.
    hiding: Hiding,
    started: Instant,
    pub ends_unix_ms: u64,
}

impl Active {
    pub fn new(
        job_id: &str,
        job_dir: &Path,
        record_id: &str,
        app: &str,
        text: &str,
        hidden: &[String],
        hiding: Hiding,
    ) -> Self {
        Self {
            hiding,
            job_id: job_id.into(),
            job_dir: job_dir.into(),
            record_id: record_id.into(),
            app: app.into(),
            text: text.into(),
            hidden: hidden.to_vec(),
            started: Instant::now(),
            ends_unix_ms: unix_ms() + SHARE_LASTS.as_millis() as u64,
        }
    }

    /// Both clocks, so neither a changed PC clock nor sleep stretches it.
    fn over(&self) -> bool {
        self.started.elapsed() >= SHARE_LASTS || unix_ms() >= self.ends_unix_ms
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Read,
    Save { findings: Vec<Finding> },
}

#[derive(Serialize)]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'static str>,
}

impl Reply {
    fn refused(message: &'static str) -> Self {
        Self {
            ok: false,
            text: None,
            message: Some(message),
        }
    }
}

type Changed = Box<dyn Fn(&str) + Send + Sync>;
type HidingNow = Box<dyn Fn(&Path) -> Option<Hiding> + Send + Sync>;

/// Held in memory only, so closing Talaris ends every share.
#[derive(Default)]
pub struct ShareHub {
    active: Mutex<Option<Active>>,
    listening: Mutex<bool>,
    /// Told the interview whose record the reader changed.
    changed: OnceLock<Changed>,
    /// What is hidden in an interview now, My words included.
    hiding: OnceLock<HidingNow>,
}

impl ShareHub {
    pub fn on_change(&self, changed: impl Fn(&str) + Send + Sync + 'static) {
        let _ = self.changed.set(Box::new(changed));
    }

    pub fn on_hiding(&self, now: impl Fn(&Path) -> Option<Hiding> + Send + Sync + 'static) {
        let _ = self.hiding.set(Box::new(now));
    }

    /// Whether more is hidden now than in the text being shared. Unreadable
    /// counts as more, so a doubt ends the share.
    fn hides_more(&self, active: &Active) -> bool {
        self.hiding
            .get()
            .is_some_and(|now| now(&active.job_dir).is_none_or(|now| now.adds_to(&active.hiding)))
    }

    /// Opens the pipe once; a share set afterwards can be read through it.
    pub fn listen(self: &Arc<Self>, name: &str) -> Result<(), String> {
        let mut listening = self.listening.lock().unwrap_or_else(|e| e.into_inner());
        if !*listening {
            let hub = self.clone();
            crate::ask_pipe::serve(name, move |line| hub.answer(line))?;
            *listening = true;
        }
        Ok(())
    }

    pub fn start(&self, active: Active) {
        *self.lock() = Some(active);
    }

    pub fn stop(&self) {
        *self.lock() = None;
    }

    pub fn stop_job(&self, job_id: &str) {
        self.lock().take_if(|a| a.job_id == job_id);
    }

    pub fn current(&self) -> Option<Active> {
        let mut active = self.lock();
        active.take_if(|a| a.over() || self.hides_more(a));
        active.clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Active>> {
        self.active.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn answer(&self, line: &str) -> String {
        let (reply, changed) = self.handle(line);
        if let (Some(job_id), Some(notify)) = (changed, self.changed.get()) {
            notify(&job_id);
        }
        serde_json::to_string(&reply).unwrap_or_default()
    }

    fn handle(&self, line: &str) -> (Reply, Option<String>) {
        let Ok(request) = serde_json::from_str::<Request>(line) else {
            return (Reply::refused("Talaris did not understand that."), None);
        };
        // Held to the end, so a read cannot finish after Stop sharing returned.
        let mut slot = self.lock();
        slot.take_if(|a| {
            a.over()
                || self.hides_more(a)
                || !a.job_dir.is_dir()
                || AskRecord::load(&a.job_dir).map_or(true, |r| r.keep_on_pc)
        });
        let Some(active) = slot.as_ref() else {
            return (Reply::refused(NOTHING), None);
        };
        let job_id = active.job_id.clone();
        match request {
            Request::Read => {
                // Recorded before the text goes: a read the record missed
                // would be a share the student cannot see.
                let recorded = AskRecord::update(&active.job_dir, |record| {
                    if let Some(share) = record.shares.iter_mut().find(|s| s.id == active.record_id)
                    {
                        share.read = true;
                    }
                });
                if recorded.is_err() {
                    return (Reply::refused(NOTHING), None);
                }
                let reply = Reply {
                    ok: true,
                    text: Some(active.text.clone()),
                    message: None,
                };
                (reply, Some(job_id))
            }
            Request::Save { findings } => {
                let findings = bounded_findings(findings);
                if findings.is_empty() {
                    return (Reply::refused("There are no findings to save."), None);
                }
                let saved = AskRecord::update(&active.job_dir, |record| {
                    record.answer = Some(Answer {
                        app: active.app.clone(),
                        at_unix_ms: unix_ms(),
                        findings,
                        hidden: active.hidden.clone(),
                    });
                });
                if saved.is_err() {
                    return (Reply::refused("Talaris could not save the findings."), None);
                }
                let reply = Reply {
                    ok: true,
                    text: None,
                    message: Some("Saved. Talaris checks each quote on this PC."),
                };
                (reply, Some(job_id))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    use serde_json::{Value, json};
    use talaris_core::ask::{Scope, ShareRecord};
    use talaris_core::my_words::MyWordEntry;
    use talaris_core::transcript::{Review, Word};

    use super::*;

    const TEXT: &str = "Question: What did I miss?\n\nP02 0:04  It is quiet.";

    fn share(job_dir: &Path) {
        AskRecord::update(job_dir, |record| {
            record.shares.push(ShareRecord {
                id: "one".into(),
                app: "Claude".into(),
                at_unix_ms: 1,
                scope: Scope::Whole,
                passages: 1,
                hidden: 0,
                text: TEXT.into(),
                terms: Vec::new(),
                read: false,
            });
        })
        .unwrap();
    }

    /// Intent: TALA-62, Claude reads the share through the extension's two
    /// tools and nothing else, gets exactly the shown text, and after stop, the
    /// time limit or deleting the interview the next read answers "Nothing is
    /// shared". The extension runs under Node here as Claude runs it.
    #[test]
    fn the_claude_extension_reads_and_saves_only_while_a_share_is_on() {
        let dir = tempfile::tempdir().unwrap();
        share(dir.path());
        let hub = Arc::new(ShareHub::default());
        let name = format!(
            r"\\.\pipe\talaris-test-{}-{}",
            std::process::id(),
            unix_ms()
        );
        hub.listen(&name).unwrap();
        // Someone else's pipe is never joined.
        assert!(Arc::new(ShareHub::default()).listen(&name).is_err());

        let mut node = Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../claude-extension/server/index.js"
            ))
            .env("TALARIS_PIPE", &name)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = node.stdin.take().unwrap();
        let mut output = BufReader::new(node.stdout.take().unwrap());
        let mut ask = |method: &str, params: Value| -> Value {
            let message = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
            writeln!(input, "{message}").unwrap();
            let mut line = String::new();
            output.read_line(&mut line).unwrap();
            serde_json::from_str::<Value>(&line).unwrap()["result"].clone()
        };
        let read = json!({"name": "read_share", "arguments": {}});
        let said = |result: &Value| result["content"][0]["text"].as_str().unwrap().to_string();

        let tools = ask("tools/list", json!({}));
        let names: Vec<&str> = tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["read_share", "save_findings"]);

        assert_eq!(said(&ask("tools/call", read.clone())), "Nothing is shared.");

        let active = Active::new(
            "job",
            dir.path(),
            "one",
            "Claude",
            TEXT,
            &[],
            Hiding::default(),
        );
        hub.start(active.clone());
        assert_eq!(said(&ask("tools/call", read.clone())), TEXT);
        assert!(AskRecord::load(dir.path()).unwrap().shares[0].read);

        let findings = json!([{"finding": "Home is loud.", "quotes": ["It is quiet."]}]);
        let saved = ask(
            "tools/call",
            json!({"name": "save_findings", "arguments": {"findings": findings}}),
        );
        assert_eq!(saved["isError"], false);
        let answer = AskRecord::load(dir.path()).unwrap().answer.unwrap();
        assert_eq!(answer.app, "Claude");
        assert_eq!(answer.findings[0].quotes, ["It is quiet."]);

        hub.stop();
        assert_eq!(said(&ask("tools/call", read.clone())), "Nothing is shared.");

        let mut old = active.clone();
        old.ends_unix_ms = unix_ms();
        hub.start(old);
        assert_eq!(said(&ask("tools/call", read.clone())), "Nothing is shared.");

        hub.start(active.clone());
        AskRecord::update(dir.path(), |r| r.keep_on_pc = true).unwrap();
        assert_eq!(said(&ask("tools/call", read.clone())), "Nothing is shared.");

        AskRecord::update(dir.path(), |r| r.keep_on_pc = false).unwrap();
        hub.start(active);
        drop(dir);
        assert_eq!(said(&ask("tools/call", read)), "Nothing is shared.");

        drop(input);
        assert!(node.wait().unwrap().success());
    }

    /// Intent: the TALA-46 review's fault, not to be carried into Ask AI: text
    /// built before a name was hidden in My words must never leave afterwards.
    #[test]
    fn hiding_a_name_in_my_words_ends_the_share_that_still_holds_it() {
        let dir = tempfile::tempdir().unwrap();
        share(dir.path());
        let words: Vec<Word> = "It is quiet."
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
        let write = |name: &str, value: Value| {
            std::fs::write(dir.path().join(name), value.to_string()).unwrap();
        };
        write("transcript.json", serde_json::to_value(&review).unwrap());
        write(
            "raw_transcript.json",
            json!({"schema_version": 1, "model": "ggml-small.bin", "language": "en", "words": words}),
        );

        let my_words = Arc::new(Mutex::new(Vec::<MyWordEntry>::new()));
        let hub = ShareHub::default();
        let locked = my_words.clone();
        hub.on_hiding(move |dir| Hiding::now(dir, &locked.lock().unwrap()).ok());
        let start = || {
            hub.start(Active::new(
                "job",
                dir.path(),
                "one",
                "Claude",
                TEXT,
                &[],
                Hiding::now(dir.path(), &my_words.lock().unwrap()).unwrap(),
            ));
        };
        let read = || hub.answer(r#"{"op":"read"}"#);

        start();
        assert!(read().contains("It is quiet."));
        *my_words.lock().unwrap() =
            serde_json::from_value(json!([{"text": "quiet", "hidden": true}])).unwrap();
        assert_eq!(read(), r#"{"ok":false,"message":"Nothing is shared."}"#);
        assert!(hub.current().is_none());

        // Shared again with the name hidden, and unhiding it leaks nothing.
        start();
        my_words.lock().unwrap().clear();
        assert!(hub.current().is_some());
    }
}
