//! The shares that are on, one for each interview: the questions an AI app is
//! answering.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use talaris_core::ask::{Hiding, ShareRecord};

use crate::inside::Failed;

/// Each answer inside Talaris runs its company's program, which is large, and
/// spends the student's plan.
pub const INSIDE_AT_ONCE: usize = 3;

/// How far an answer has come.
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "AskStage"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    /// The text is on its way.
    Reading,
    Writing,
    /// The answer is whole and its quotes are being checked.
    Checking,
}

/// What an interview's row, the Ask AI button and a toast say of its question.
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "AskMark"))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mark {
    pub app: String,
    #[serde(flatten)]
    pub state: MarkState,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum MarkState {
    Asking,
    /// Findings nobody has looked at.
    Ready {
        count: usize,
    },
    Failed,
}

/// Why an answer asked for inside Talaris did not come.
#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Unanswered {
    pub app: String,
    #[serde(flatten)]
    pub why: Failed,
}

pub fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// The time, moved on until no earlier call has returned it: shares, sign-ins
/// and their folders are named by it, and two can start in one millisecond.
pub fn next_id() -> u64 {
    static LAST: Mutex<u64> = Mutex::new(0);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    *last = unix_ms().max(*last + 1);
    *last
}

#[derive(Clone)]
pub struct Active {
    pub job_id: String,
    pub job_dir: PathBuf,
    pub record_id: String,
    pub app: String,
    /// What was hidden when the text was built.
    hiding: Hiding,
    pub stage: Stage,
}

impl Active {
    pub fn new(job_id: &str, job_dir: &Path, record: &ShareRecord, hiding: Hiding) -> Self {
        Self {
            hiding,
            job_id: job_id.into(),
            job_dir: job_dir.into(),
            record_id: record.id.clone(),
            app: record.app.clone(),
            stage: Stage::Reading,
        }
    }
}

type Changed = Box<dyn Fn(&str) + Send + Sync>;
type HidingNow = Box<dyn Fn(&Path) -> Option<Hiding> + Send + Sync>;

/// Held in memory only, so closing Talaris ends every share.
#[derive(Default)]
pub struct ShareHub {
    pub sign_in: crate::ask_ai::SignInSlot,
    /// By interview.
    active: Mutex<HashMap<String, Active>>,
    /// By interview.
    unanswered: Mutex<HashMap<String, Unanswered>>,
    /// Answers and failures nobody has looked at, by interview.
    done: Mutex<HashMap<String, Mark>>,
    /// Told the interview whose question or record changed.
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

    /// Whether another answer may start for this interview, whose own earlier
    /// one it would take the place of.
    pub fn has_room(&self, job_id: &str) -> bool {
        let mut active = self.lock();
        active.retain(|_, a| !self.hides_more(a));
        room(&active, job_id)
    }

    /// Takes a place, unless the last one went since it was looked at.
    pub fn start(&self, share: Active) -> bool {
        let mut slots = self.lock();
        slots.retain(|_, a| !self.hides_more(a));
        if !room(&slots, &share.job_id) {
            return false;
        }
        self.forget(&share.job_id);
        slots.insert(share.job_id.clone(), share);
        true
    }

    /// Ends this share if it is still on, so that only a share that was never
    /// stopped takes an answer. `settle` writes down what came of it, the number
    /// of findings or why there are none, before anyone can see the share gone:
    /// a sheet that found it gone with no answer yet would report it as stopped.
    pub fn finish(
        &self,
        job_id: &str,
        record_id: &str,
        settle: impl FnOnce(bool) -> Result<usize, Unanswered>,
    ) -> bool {
        let mut active = self.lock();
        let on = active
            .get(job_id)
            .is_some_and(|a| a.record_id == record_id && !self.hides_more(a));
        let ended = if on { active.remove(job_id) } else { None };
        let came = settle(ended.is_some());
        let Some(ended) = ended else {
            return false;
        };
        let state = match came {
            Ok(count) => MarkState::Ready { count },
            Err(why) => {
                self.unanswered
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(ended.job_id.clone(), why);
                MarkState::Failed
            }
        };
        let mark = Mark {
            app: ended.app,
            state,
        };
        self.done_lock().insert(ended.job_id, mark);
        true
    }

    pub fn stage(&self, job_id: &str, record_id: &str, stage: Stage) {
        let mut active = self.lock();
        if let Some(a) = active.get_mut(job_id).filter(|a| a.record_id == record_id) {
            a.stage = stage;
        }
    }

    pub fn unanswered(&self, job_id: &str) -> Option<Unanswered> {
        let unanswered = self.unanswered.lock().unwrap_or_else(|e| e.into_inner());
        unanswered.get(job_id).cloned()
    }

    /// A sign-in worked, so a question turned away for want of one no longer says so.
    pub fn signed_in(&self, app: &str) {
        let cleared: Vec<String> = self
            .unanswered
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extract_if(|_, why| why.app == app && why.why == Failed::SignedOut)
            .map(|(job, _)| job)
            .collect();
        self.done_lock()
            .retain(|job, mark| mark.state != MarkState::Failed || !cleared.contains(job));
        for job in &cleared {
            self.notify(job);
        }
    }

    /// The student has looked at what came for this interview.
    pub fn seen(&self, job_id: &str) -> bool {
        self.done_lock().remove(job_id).is_some()
    }

    /// Every interview with a question out or an answer not looked at. Cheap
    /// enough for every snapshot: what newly hidden words end is ended by
    /// `prune`, when they are hidden.
    pub fn marks(&self) -> HashMap<String, Mark> {
        let active = self.lock();
        let mut marks = self.done_lock().clone();
        for a in active.values() {
            let asking = Mark {
                app: a.app.clone(),
                state: MarkState::Asking,
            };
            marks.insert(a.job_id.clone(), asking);
        }
        marks
    }

    pub fn notify(&self, job_id: &str) {
        if let Some(notify) = self.changed.get() {
            notify(job_id);
        }
    }

    pub fn stop_job(&self, job_id: &str) {
        let mut active = self.lock();
        active.remove(job_id);
        self.forget(job_id);
    }

    pub fn current(&self, job_id: &str) -> Option<Active> {
        let mut active = self.lock();
        if active.get(job_id).is_some_and(|a| self.hides_more(a)) {
            active.remove(job_id);
        }
        active.get(job_id).cloned()
    }

    pub fn current_then<T>(
        &self,
        job_id: &str,
        record: impl FnOnce() -> T,
    ) -> (Option<Active>, Option<Unanswered>, T) {
        let active = self.current(job_id);
        let unanswered = self.unanswered(job_id);
        (active, unanswered, record())
    }

    /// Tray trimming cannot wait for either a share or sign-in to release its lock.
    pub fn try_is_idle(&self) -> bool {
        self.active.try_lock().is_ok_and(|a| a.is_empty()) && self.sign_in.try_is_idle()
    }

    /// Ends the shares that now hold a word since hidden.
    pub fn prune_job(&self, job_id: &str) {
        let mut active = self.lock();
        if active.get(job_id).is_some_and(|a| self.hides_more(a)) {
            active.remove(job_id);
            drop(active);
            self.notify(job_id);
        }
    }

    pub fn prune(&self) {
        let ended: Vec<String> = self
            .lock()
            .extract_if(|_, a| self.hides_more(a))
            .map(|(job, _)| job)
            .collect();
        // Told with the lock let go, since what is told reads the marks.
        for job in &ended {
            self.notify(job);
        }
    }

    fn forget(&self, job_id: &str) {
        self.done_lock().remove(job_id);
        self.unanswered
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(job_id);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Active>> {
        self.active.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn done_lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Mark>> {
        self.done.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn room(active: &HashMap<String, Active>, job_id: &str) -> bool {
    active.keys().filter(|job| *job != job_id).count() < INSIDE_AT_ONCE
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use serde_json::{Value, json};
    use talaris_core::ask::{Answer, AskRecord, Scope};
    use talaris_core::my_words::MyWordEntry;
    use talaris_core::transcript::{Review, Word};

    use super::*;

    const TEXT: &str = "Question: What did I miss?\n\nP02 0:04  It is quiet.";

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
            question: String::new(),
        };
        Active::new("job", job_dir, &record, hiding)
    }

    /// Intent: TALA-64, only a share that was never stopped takes an answer,
    /// and only once.
    #[test]
    fn a_share_ends_once() {
        let dir = tempfile::tempdir().unwrap();
        let hub = ShareHub::default();
        let on = active(dir.path(), Hiding::default());

        hub.start(on.clone());
        assert!(!hub.finish("job", "older", |_| Ok(1)));
        assert!(hub.finish("job", "one", |_| Ok(1)));
        assert!(!hub.finish("job", "one", |_| Ok(1)));

        hub.start(on);
        hub.stop_job("job");
        assert!(!hub.finish("job", "one", |_| Ok(1)));
    }

    /// Intent: TALA-64, answers come back to the sheet: it must never find the
    /// share ended before what came of it is written down.
    #[test]
    fn a_share_is_not_seen_ended_before_its_answer_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let hub = Arc::new(ShareHub::default());
        hub.start(active(dir.path(), Hiding::default()));
        let (seen, looked) = std::sync::mpsc::channel();
        hub.finish("job", "one", |_| {
            let hub = hub.clone();
            std::thread::spawn(move || seen.send(hub.current("job").is_none()));
            assert!(
                looked.recv_timeout(Duration::from_millis(500)).is_err(),
                "the share was seen ended while its answer was being written"
            );
            Ok(1)
        });
        assert_eq!(looked.recv_timeout(Duration::from_secs(5)), Ok(true));
    }

    /// Intent: text built before a name was hidden in My words must never
    /// leave afterwards.
    #[test]
    fn hiding_a_name_in_my_words_ends_the_share_that_still_holds_it() {
        let dir = tempfile::tempdir().unwrap();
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
        let told = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = told.clone();
        hub.on_change(move |job| log.lock().unwrap().push(job.to_string()));
        let start = || {
            let hiding = Hiding::now(dir.path(), &my_words.lock().unwrap()).unwrap();
            hub.start(active(dir.path(), hiding));
        };

        start();
        assert!(hub.current("job").is_some());
        *my_words.lock().unwrap() =
            serde_json::from_value(json!([{"text": "quiet", "hidden": true}])).unwrap();
        assert!(hub.current("job").is_none());

        // Shared again with the name hidden, and unhiding it leaks nothing.
        start();
        my_words.lock().unwrap().clear();
        assert!(hub.current("job").is_some());

        // Ended as the name is hidden, the interview is told at once, so no
        // row or button goes on saying it is being asked about.
        hub.start(active(dir.path(), Hiding::default()));
        *my_words.lock().unwrap() =
            serde_json::from_value(json!([{"text": "quiet", "hidden": true}])).unwrap();
        told.lock().unwrap().clear();
        hub.prune();
        assert_eq!(*told.lock().unwrap(), ["job"]);
        assert!(hub.marks().is_empty());
    }

    /// Intent: TALA-81, after one-click sign-in a question turned away for want
    /// of one no longer says it failed, and other failures still do.
    #[test]
    fn a_sign_in_clears_what_it_answers() {
        let home = tempfile::tempdir().unwrap();
        let hub = ShareHub::default();
        let told = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = told.clone();
        hub.on_change(move |job| log.lock().unwrap().push(job.to_string()));
        for (job, why) in [("a", Failed::SignedOut), ("b", Failed::Offline)] {
            hub.start(shared(&home.path().join(job), job, job, "ChatGPT"));
            let unanswered = Unanswered {
                app: "ChatGPT".into(),
                why,
            };
            assert!(hub.finish(job, job, |_| Err(unanswered)));
        }

        hub.signed_in("ChatGPT");

        assert_eq!(hub.unanswered("a"), None);
        assert_eq!(hub.marks().into_keys().collect::<Vec<_>>(), ["b"]);
        assert_eq!(*told.lock().unwrap(), ["a"]);
    }

    /// Intent: TALA-81, two interviews asked at once never share a name, so
    /// neither's answer or working folder is taken for the other's.
    #[test]
    fn no_two_ids_are_the_same() {
        let ids: std::collections::HashSet<u64> = (0..1000).map(|_| next_id()).collect();
        assert_eq!(ids.len(), 1000);
    }

    /// A share of its own for one interview, answered by `app`.
    fn shared(dir: &Path, job: &str, id: &str, app: &str) -> Active {
        let record = ShareRecord {
            id: id.into(),
            app: app.into(),
            at_unix_ms: unix_ms(),
            scope: Scope::Whole,
            passages: 1,
            hidden: 0,
            text: TEXT.into(),
            terms: Vec::new(),
            read: false,
            question: "What did I miss?".into(),
        };
        std::fs::create_dir_all(dir).unwrap();
        AskRecord::update(dir, |r| r.shares.push(record.clone())).unwrap();
        Active::new(job, dir, &record, Hiding::default())
    }

    /// Intent: TALA-81, asking about one interview never stops another's, up to
    /// three wait at once whichever app answers, and each says what came of it
    /// until the student has looked.
    #[test]
    fn three_interviews_wait_at_once_and_each_keeps_its_own_outcome() {
        let home = tempfile::tempdir().unwrap();
        let hub = ShareHub::default();
        for (job, app) in [("a", "Claude"), ("b", "ChatGPT"), ("c", "Antigravity")] {
            assert!(hub.has_room(job));
            assert!(hub.start(shared(&home.path().join(job), job, job, app)));
        }
        assert!(!hub.has_room("d"));
        // Its own earlier question gives up its place.
        assert!(hub.has_room("a"));
        // Refused at the start too, where two sends can both have seen room.
        assert!(!hub.start(shared(&home.path().join("d"), "d", "d", "Claude")));
        assert!(hub.current("d").is_none());

        assert!(hub.finish("a", "a", |_| Ok(3)));
        let failed = Unanswered {
            app: "ChatGPT".into(),
            why: Failed::Offline,
        };
        assert!(hub.finish("b", "b", |_| Err(failed.clone())));
        // Another interview's share of the same name is not this one's.
        assert!(!hub.finish("d", "c", |_| Ok(1)));
        hub.stage("d", "c", Stage::Checking);
        hub.stage("c", "c", Stage::Writing);
        assert_eq!(hub.current("c").unwrap().stage, Stage::Writing);
        assert!(hub.has_room("d"));

        let states = |hub: &ShareHub| {
            let mut all: Vec<_> = hub
                .marks()
                .into_iter()
                .map(|(job, mark)| (job, mark.state))
                .collect();
            all.sort_by(|a, b| a.0.cmp(&b.0));
            all
        };
        assert_eq!(
            states(&hub),
            [
                ("a".into(), MarkState::Ready { count: 3 }),
                ("b".into(), MarkState::Failed),
                ("c".into(), MarkState::Asking),
            ]
        );
        assert_eq!(hub.unanswered("b"), Some(failed));
        assert_eq!(hub.unanswered("a"), None);

        hub.seen("a");
        hub.stop_job("b");
        assert_eq!(states(&hub), [("c".into(), MarkState::Asking)]);
        assert_eq!(hub.unanswered("b"), None);
    }

    /// Intent: TALA-211 C, ShareHub reports busy while a share is active or
    /// its lock is contended, and idle once stopped or finished.
    #[test]
    fn try_is_idle_reflects_active_completed_and_contended_shares() {
        let dir = tempfile::tempdir().unwrap();
        let hub = ShareHub::default();
        assert!(hub.try_is_idle());

        {
            let held = hub.active.lock().unwrap();
            assert!(!hub.try_is_idle());
            drop(held);
        }
        assert!(hub.try_is_idle());

        hub.start(active(dir.path(), Hiding::default()));
        assert!(!hub.try_is_idle());

        assert!(hub.finish("job", "one", |_| Ok(1)));
        assert!(hub.try_is_idle());
    }

    /// Intent: approved comment hygiene plan, a share found ended already has
    /// its answer in the record read with it.
    #[test]
    fn a_share_ending_while_the_record_is_read_still_counts_as_on() {
        let dir = tempfile::tempdir().unwrap();
        let hub = ShareHub::default();
        assert!(hub.start(active(dir.path(), Hiding::default())));

        let (on, _, record) = hub.current_then("job", || {
            let read = AskRecord::load(dir.path()).unwrap();
            assert!(hub.finish("job", "one", |_| {
                AskRecord::update(dir.path(), |r| {
                    r.take_answer(Answer {
                        app: "Claude".into(),
                        at_unix_ms: 2,
                        findings: Vec::new(),
                        hidden: Vec::new(),
                        share_id: Some("one".into()),
                        question: String::new(),
                    })
                })
                .unwrap();
                Ok(0)
            }));
            read
        });

        assert!(record.answer.is_none());
        assert!(on.is_some(), "an ended share was read without its answer");
    }
}
