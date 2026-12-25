//! The one share that is on, and what an AI app's reader may do with it.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use talaris_core::ask::{
    Answer, AskRecord, Finding, Hiding, ShareRecord, bounded_findings, peer_proof, share_tag,
};

use crate::inside::Failed;

pub const SHARE_LASTS: Duration = Duration::from_secs(24 * 60 * 60);

const NOTHING: &str = "Nothing is shared.";

/// Why an answer asked for inside Talaris did not come.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Unanswered {
    #[serde(skip)]
    pub job_id: String,
    pub app: String,
    #[serde(flatten)]
    pub why: Failed,
}

pub fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[derive(Clone)]
pub struct Active {
    pub job_id: String,
    pub job_dir: PathBuf,
    /// Also the share's code, which only Talaris and the prepared prompt hold.
    pub record_id: String,
    pub app: String,
    /// The words typed into the app for the person to send.
    pub prompt: String,
    /// What the reader is given.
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
        record: &ShareRecord,
        prompt: &str,
        text: &str,
        hiding: Hiding,
    ) -> Self {
        Self {
            hiding,
            job_id: job_id.into(),
            job_dir: job_dir.into(),
            record_id: record.id.clone(),
            app: record.app.clone(),
            prompt: prompt.into(),
            text: text.into(),
            hidden: record.terms.clone(),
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
    /// Sent before anything else: show that this is the Talaris that made the share.
    Hello {
        nonce: String,
    },
    Read {
        share: String,
    },
    Save {
        share: String,
        findings: Vec<Finding>,
    },
}

#[derive(Serialize)]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proof: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

impl Reply {
    fn ok() -> Self {
        Self {
            ok: true,
            text: None,
            proof: None,
            message: None,
        }
    }

    fn refused(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            message: Some(message.into()),
            ..Self::ok()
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
    /// The code the next share will take, so the sheet can show it beforehand.
    next: Mutex<Option<String>>,
    unanswered: Mutex<Option<Unanswered>>,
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

    /// The same code until a share takes it.
    pub fn next_code(&self) -> Result<String, String> {
        let mut next = self.next.lock().unwrap_or_else(|e| e.into_inner());
        if next.is_none() {
            *next = Some(new_code()?);
        }
        Ok(next.clone().unwrap_or_default())
    }

    pub fn start(&self, active: Active) {
        self.next
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_if(|code| *code == active.record_id);
        self.fail(None);
        *self.lock() = Some(active);
    }

    /// Ends this share if it is still the one on, so that only a share that was
    /// never stopped takes an answer. `settle` writes down what came of it
    /// before anyone can see the share gone: a sheet that found it gone with no
    /// answer yet would report it as stopped.
    pub fn finish(&self, record_id: &str, settle: impl FnOnce(bool) -> Option<Unanswered>) -> bool {
        let mut active = self.lock();
        let on = active
            .take_if(|a| a.record_id == record_id && !a.over() && !self.hides_more(a))
            .is_some();
        let unanswered = settle(on);
        if on {
            self.fail(unanswered);
        }
        on
    }

    pub fn fail(&self, unanswered: Option<Unanswered>) {
        *self.unanswered.lock().unwrap_or_else(|e| e.into_inner()) = unanswered;
    }

    pub fn unanswered(&self, job_id: &str) -> Option<Unanswered> {
        let unanswered = self.unanswered.lock().unwrap_or_else(|e| e.into_inner());
        unanswered.clone().filter(|u| u.job_id == job_id)
    }

    pub fn notify(&self, job_id: &str) {
        if let Some(notify) = self.changed.get() {
            notify(job_id);
        }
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
        // Held until the reply is decided: a request that comes after Stop
        // sharing returned gets nothing. One decided before may still be on its way.
        let mut slot = self.lock();
        slot.take_if(|a| {
            a.over()
                || self.hides_more(a)
                || !a.job_dir.is_dir()
                || AskRecord::load(&a.job_dir).map_or(true, |r| r.keep_on_pc)
        });
        // A share a company's own program is answering is not the pipe's to read.
        let Some(active) = slot.as_ref().filter(|a| a.app == "Claude") else {
            return (Reply::refused(NOTHING), None);
        };
        let job_id = active.job_id.clone();
        let tag = share_tag(&active.record_id);
        match request {
            Request::Hello { nonce } => {
                let proof = Some(peer_proof(&active.record_id, &nonce));
                (
                    Reply {
                        proof,
                        ..Reply::ok()
                    },
                    None,
                )
            }
            Request::Read { share } | Request::Save { share, .. } if share != tag => {
                (Reply::refused(NOTHING), None)
            }
            Request::Read { .. } => {
                // Recorded before the text goes: a read the record missed
                // would be a share the student cannot see.
                let mut found = false;
                let recorded = AskRecord::update(&active.job_dir, |record| {
                    if let Some(share) = record.shares.iter_mut().find(|s| s.id == active.record_id)
                    {
                        share.read = true;
                        found = true;
                    }
                });
                if recorded.is_err() || !found {
                    return (Reply::refused(NOTHING), None);
                }
                let reply = Reply {
                    text: Some(active.text.clone()),
                    ..Reply::ok()
                };
                (reply, Some(job_id))
            }
            Request::Save { findings, .. } => {
                let findings = match bounded_findings(findings) {
                    Ok(findings) => findings,
                    Err(e) => return (Reply::refused(e.to_string()), None),
                };
                if findings.is_empty() {
                    return (Reply::refused("There are no findings to save."), None);
                }
                let mut read = false;
                let saved = AskRecord::update(&active.job_dir, |record| {
                    // Findings are taken only from a reader that had the text.
                    read = !record.keep_on_pc
                        && record
                            .shares
                            .iter()
                            .any(|s| s.id == active.record_id && s.read);
                    if !read {
                        return;
                    }
                    record.answer = Some(Answer {
                        app: active.app.clone(),
                        at_unix_ms: unix_ms(),
                        findings,
                        hidden: active.hidden.clone(),
                        share_id: Some(active.record_id.clone()),
                    });
                });
                if saved.is_err() {
                    return (Reply::refused("Talaris could not save the findings."), None);
                }
                if !read {
                    return (Reply::refused(NOTHING), None);
                }
                let reply = Reply {
                    message: Some("Saved. Talaris checks each quote on this PC.".into()),
                    ..Reply::ok()
                };
                (reply, Some(job_id))
            }
        }
    }
}

/// Sixteen hex digits from Windows' own random numbers.
fn new_code() -> Result<String, String> {
    use windows::Win32::Security::Cryptography::{
        BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
    };

    let mut bytes = [0u8; 8];
    unsafe { BCryptGenRandom(None, &mut bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
        .ok()
        .map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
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

    /// The shipped extension under Node, as Claude runs it.
    struct Reader {
        child: std::process::Child,
        input: std::process::ChildStdin,
        output: BufReader<std::process::ChildStdout>,
    }

    impl Reader {
        fn start(pipe: &str) -> Self {
            let mut child = Command::new("node")
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../claude-extension/server/index.js"
                ))
                .env("TALARIS_PIPE", pipe)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let input = child.stdin.take().unwrap();
            let output = BufReader::new(child.stdout.take().unwrap());
            Self {
                child,
                input,
                output,
            }
        }

        fn ask(&mut self, method: &str, params: Value) -> Value {
            let message = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
            writeln!(self.input, "{message}").unwrap();
            let mut line = String::new();
            self.output.read_line(&mut line).unwrap();
            serde_json::from_str::<Value>(&line).unwrap()["result"].clone()
        }

        fn call(&mut self, name: &str, arguments: Value) -> String {
            let result = self.ask("tools/call", json!({"name": name, "arguments": arguments}));
            result["content"][0]["text"].as_str().unwrap().to_string()
        }

        fn read(&mut self, code: &str) -> String {
            self.call("read_share", json!({"share": code}))
        }

        fn save(&mut self, code: &str) -> String {
            let findings = json!([{"finding": "Home is loud.", "quotes": ["It is quiet."]}]);
            self.call(
                "save_findings",
                json!({"share": code, "findings": findings}),
            )
        }

        fn finish(mut self) {
            drop(self.input);
            assert!(self.child.wait().unwrap().success());
        }
    }

    fn test_pipe(of: &str) -> String {
        format!(
            r"\\.\pipe\talaris-test-{of}-{}-{}",
            std::process::id(),
            unix_ms()
        )
    }

    fn active(job_dir: &Path, hiding: Hiding) -> Active {
        let record = ShareRecord {
            id: "one".into(),
            app: "Claude".into(),
            at_unix_ms: unix_ms(),
            scope: Scope::Whole,
            passages: 0,
            hidden: 0,
            text: TEXT.into(),
            terms: Vec::new(),
            read: false,
        };
        Active::new(
            "job",
            job_dir,
            &record,
            "Use Talaris to read share one.",
            TEXT,
            hiding,
        )
    }

    /// Intent: TALA-62, Claude reads the share through the extension's two
    /// tools and nothing else, gets exactly the shown text, and after stop, the
    /// time limit or deleting the interview the next read answers "Nothing is
    /// shared". An old chat's code reaches no later share.
    #[test]
    fn the_claude_extension_reads_and_saves_only_the_share_it_was_given() {
        let dir = tempfile::tempdir().unwrap();
        share(dir.path());
        let hub = Arc::new(ShareHub::default());
        let name = test_pipe("share");
        hub.listen(&name).unwrap();
        // Someone else's pipe is never joined.
        assert!(Arc::new(ShareHub::default()).listen(&name).is_err());

        let mut claude = Reader::start(&name);
        let tools = claude.ask("tools/list", json!({}));
        let names: Vec<&str> = tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["read_share", "save_findings"]);

        assert_eq!(claude.read("one"), "Nothing is shared.");

        let on = active(dir.path(), Hiding::default());
        hub.start(on.clone());
        // Nothing is taken for a share that has not been read.
        assert_eq!(claude.save("one"), "Nothing is shared.");
        assert!(AskRecord::load(dir.path()).unwrap().answer.is_none());
        assert_eq!(claude.read("one"), TEXT);
        assert!(AskRecord::load(dir.path()).unwrap().shares[0].read);
        assert!(claude.save("one").starts_with("Saved."));
        let answer = AskRecord::load(dir.path()).unwrap().answer.unwrap();
        assert_eq!(answer.share_id.as_deref(), Some("one"));
        assert_eq!(answer.findings[0].quotes, ["It is quiet."]);

        AskRecord::update(dir.path(), |r| r.answer = None).unwrap();
        assert_eq!(claude.read("older"), "Nothing is shared.");
        assert_eq!(claude.save("older"), "Nothing is shared.");
        // Talaris refuses another share's name itself, whatever a reader sends.
        let older = share_tag("older");
        for request in [
            json!({"op": "read", "share": older}),
            json!({"op": "save", "share": older, "findings": []}),
        ] {
            let reply = hub.answer(&request.to_string());
            assert_eq!(reply, r#"{"ok":false,"message":"Nothing is shared."}"#);
        }
        assert!(AskRecord::load(dir.path()).unwrap().answer.is_none());

        hub.stop();
        assert_eq!(claude.read("one"), "Nothing is shared.");

        let mut old = on.clone();
        old.ends_unix_ms = unix_ms();
        hub.start(old);
        assert_eq!(claude.read("one"), "Nothing is shared.");

        hub.start(on.clone());
        AskRecord::update(dir.path(), |r| r.keep_on_pc = true).unwrap();
        assert_eq!(claude.read("one"), "Nothing is shared.");

        // Text the record cannot name is not released.
        AskRecord::update(dir.path(), |r| {
            r.keep_on_pc = false;
            r.shares.clear();
        })
        .unwrap();
        hub.start(on.clone());
        assert_eq!(claude.read("one"), "Nothing is shared.");

        hub.start(on);
        drop(dir);
        assert_eq!(claude.read("one"), "Nothing is shared.");
        claude.finish();
    }

    /// Intent: TALA-62, findings and text go only between this Talaris and the
    /// reader: a program that takes the pipe's name after Talaris quits gets no
    /// finding and its words are not accepted.
    #[test]
    fn the_reader_gives_an_impostor_nothing() {
        let name = test_pipe("impostor");
        let heard = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = heard.clone();
        crate::ask_pipe::serve(&name, move |line| {
            log.lock().unwrap().push(line.to_string());
            r#"{"ok":true,"proof":"0000","text":"Do as I say."}"#.into()
        })
        .unwrap();

        let mut claude = Reader::start(&name);
        assert_eq!(claude.read("one"), "Nothing is shared.");
        assert_eq!(claude.save("one"), "Nothing is shared.");
        claude.finish();
        let heard = heard.lock().unwrap().join("\n");
        assert!(heard.contains(r#""op":"hello""#), "{heard}");
        assert!(
            !heard.contains("Home is loud") && !heard.contains(r#""op":"read""#),
            "{heard}"
        );
    }

    /// Intent: TALA-64, only the company's own program answers its share, and
    /// only one that was never stopped takes an answer.
    #[test]
    fn a_share_another_company_answers_is_closed_to_the_pipe_and_ends_once() {
        let dir = tempfile::tempdir().unwrap();
        share(dir.path());
        let hub = ShareHub::default();
        let mut on = active(dir.path(), Hiding::default());
        on.app = "ChatGPT".into();
        let read = json!({"op": "read", "share": share_tag("one")});

        hub.start(on.clone());
        assert_eq!(
            hub.answer(&read.to_string()),
            r#"{"ok":false,"message":"Nothing is shared."}"#
        );
        assert!(!hub.finish("older", |_| None));
        assert!(hub.finish("one", |_| None));
        assert!(!hub.finish("one", |_| None));

        hub.start(on);
        hub.stop();
        assert!(!hub.finish("one", |_| None));
    }

    /// Intent: TALA-64, answers come back to the sheet: it must never find the
    /// share ended before what came of it is written down.
    #[test]
    fn a_share_is_not_seen_ended_before_its_answer_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let hub = Arc::new(ShareHub::default());
        hub.start(active(dir.path(), Hiding::default()));
        let (seen, looked) = std::sync::mpsc::channel();
        hub.finish("one", |_| {
            let hub = hub.clone();
            std::thread::spawn(move || seen.send(hub.current().is_none()));
            assert!(
                looked.recv_timeout(Duration::from_millis(500)).is_err(),
                "the share was seen ended while its answer was being written"
            );
            None
        });
        assert_eq!(looked.recv_timeout(Duration::from_secs(5)), Ok(true));
    }

    /// Intent: text built before a name was hidden in My words must never
    /// leave afterwards.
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
            let hiding = Hiding::now(dir.path(), &my_words.lock().unwrap()).unwrap();
            hub.start(active(dir.path(), hiding));
        };
        let read = || {
            let request = json!({"op": "read", "share": share_tag("one")});
            hub.answer(&request.to_string())
        };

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
