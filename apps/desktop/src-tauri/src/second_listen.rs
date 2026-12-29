//! Runs the second listen in the background, one window at a time.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use tauri::{AppHandle, Manager};

use talaris_core::audio::{samples_to_ms, wav_len};
use talaris_core::engine::{
    Control, Mode, Stop, TranscriptionEngine, WhisperCli, whisper_language,
};
use talaris_core::manifest::{MANIFEST_FILE, Manifest};
use talaris_core::marks::{DEFAULT_UNCLEAR_THRESHOLD, load_marks};
use talaris_core::models::LARGE_V3_TURBO_Q5_0;
use talaris_core::second_listen::{
    ListenProof, SECOND_LISTEN_FILE, SecondListenState, hold, listen_next, load_second_listen,
    next_pending_window, save_second_listen,
};
use talaris_core::speech::recording;
use talaris_core::transcript::{RAW_FILE, Review};

use crate::commands::AppState;
use crate::settings::Settings;
use crate::storage::{self, resolve_job_dir};

/// How long a paused listen waits before it looks again.
const LOOK_AGAIN: Duration = Duration::from_secs(15);
/// How long stopping waits for the recognizer to leave the interview's folder.
const STOP_WAIT: Duration = Duration::from_secs(5);

#[derive(Default)]
struct Line {
    jobs: VecDeque<String>,
    current: Option<(String, Arc<Control>)>,
    started: bool,
}

#[derive(Default)]
pub struct Runner {
    /// Held from load to save by everything that writes `second_listen.json`.
    pub file: Mutex<()>,
    line: Mutex<Line>,
    changed: Condvar,
}

enum Step {
    More,
    Idle,
    Wait,
}

impl Runner {
    fn line(&self) -> MutexGuard<'_, Line> {
        self.line.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Puts an interview first in line and starts the worker if it is not running.
    pub fn wake(&self, app: &AppHandle, job_id: &str) {
        let mut line = self.line();
        line.jobs.retain(|j| j != job_id);
        line.jobs.push_front(job_id.to_string());
        if !line.started {
            let app = app.clone();
            line.started = std::thread::Builder::new()
                .name("talaris-second-listen".into())
                .spawn(move || work(&app))
                .is_ok();
        }
        self.changed.notify_all();
    }

    /// Whether a window is being listened to. Interviews that only wait in line
    /// may wait for hours, on a low battery say, so they do not count.
    pub fn busy(&self) -> bool {
        self.line().current.is_some()
    }

    /// Non-blocking check for whether no window is currently being listened to.
    /// Interviews waiting in line may sleep for hours (for example on low
    /// battery), so only an active listen or a contended lock counts as busy.
    pub fn try_is_idle(&self) -> bool {
        self.line
            .try_lock()
            .is_ok_and(|line| line.current.is_none())
    }

    /// Stops the listen in hand, of one interview or of any, and waits for the
    /// recognizer to end. Its window is left waiting.
    pub fn stop(&self, job_id: Option<&str>) {
        let line = self.line();
        let matches = |current: &Option<(String, Arc<Control>)>| {
            current
                .as_ref()
                .is_some_and(|(j, _)| job_id.is_none_or(|id| id == j))
        };
        let mut line = line;
        if let Some(id) = job_id {
            line.jobs.retain(|j| j != id);
        }
        if let Some((_, control)) = line.current.as_ref().filter(|_| matches(&line.current)) {
            control.request(Stop::Pause);
        }
        let _ = self
            .changed
            .wait_timeout_while(line, STOP_WAIT, |line| matches(&line.current));
    }
}

fn work(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let runner = &state.second_listen;
    // Hashing the model takes seconds, so the engine is kept between windows.
    let mut engine: Option<(PathBuf, PathBuf, String, WhisperCli)> = None;
    loop {
        let job_id = {
            let mut line = runner.line();
            while line.jobs.is_empty() {
                line = runner.changed.wait(line).unwrap_or_else(|e| e.into_inner());
            }
            line.jobs.front().cloned().unwrap_or_default()
        };
        match step(app, &state, &job_id, &mut engine) {
            Step::More => {}
            // The active engine pins its model. Leave imports free to replace
            // that file while no window is being recognized.
            Step::Idle => {
                engine = None;
                runner.line().jobs.retain(|j| *j != job_id);
            }
            Step::Wait => {
                engine = None;
                let line = runner.line();
                let _ = runner.changed.wait_timeout(line, LOOK_AGAIN);
            }
        }
    }
}

struct Ready {
    cli: PathBuf,
    model: PathBuf,
    language: String,
}

/// Whether the interview's own text came from More accurate, whatever the
/// Listening setting says now: a change there is for new interviews.
pub fn heard_by_accurate(dir: &Path) -> bool {
    Manifest::load(dir)
        .ok()
        .and_then(|m| m.transcription)
        .is_some_and(|t| t.model == LARGE_V3_TURBO_Q5_0.sha256)
}

/// What the listen needs, or why this computer does not give it one.
fn ready(state: &AppState, settings: &Settings, dir: &Path) -> Result<Ready, &'static str> {
    if !settings.second_listen_enabled {
        return Err("disabled");
    }
    if heard_by_accurate(dir) {
        return Err("accurate_first_listen");
    }
    let bundled = storage::bundled_speech_dir();
    let model = state
        .speech_file(&LARGE_V3_TURBO_Q5_0)
        .ok_or("missing_accurate_model")?;
    let cli = storage::resolve_engine_path(&settings.whisper_cli_path, bundled.as_deref())
        .or_else(|| storage::bundled_engine_path(Some(&state.app_root)))
        .ok_or("missing_engine")?;
    // Never "auto" for the second listen; Taglish is heard as "tl".
    let language = match whisper_language(&settings.language) {
        "auto" => "tl".to_string(),
        other => other.to_string(),
    };
    Ok(Ready {
        cli,
        model,
        language,
    })
}

/// The interviews passed over because a file was not here, so that nobody has
/// to open each one to start it.
pub fn waiting_for_files(jobs_root: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(jobs_root) else {
        return Vec::new();
    };
    entries
        .flatten()
        // Nothing is read through a link, which could lead outside Talaris.
        .filter(|entry| {
            let dir = entry.path();
            let name = entry.file_name();
            name.to_str()
                .is_some_and(|n| !n.starts_with('.') && resolve_job_dir(jobs_root, n).is_ok())
                && !storage::is_link_or_reparse(&dir)
                && !storage::is_link_or_reparse(&dir.join(SECOND_LISTEN_FILE))
                && dir.join(MANIFEST_FILE).is_file()
        })
        .filter(|entry| {
            load_second_listen(&entry.path())
                .ok()
                .flatten()
                .is_some_and(|listen| {
                    matches!(
                        listen.skipped_reason.as_deref(),
                        Some("missing_accurate_model" | "missing_engine")
                    )
                })
        })
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect()
}

/// Why the listen has to wait for now.
fn pause(state: &AppState) -> Option<&'static str> {
    if state
        .recording
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
    {
        Some("recording")
    } else if !state.queue.try_is_idle() {
        Some("transcribing")
    } else if storage::is_low_battery() {
        Some("low_battery")
    } else if !storage::has_memory_for_accurate(
        storage::available_memory_bytes(),
        storage::ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES,
    ) {
        Some("low_memory")
    } else {
        None
    }
}

/// Records why nothing is being listened to, and says so once.
fn note(
    app: &AppHandle,
    state: &AppState,
    job_id: &str,
    dir: &Path,
    mut listen: SecondListenState,
    skipped: Option<&str>,
    paused: Option<&str>,
) {
    let (skipped, paused) = (skipped.map(String::from), paused.map(String::from));
    let enabled = skipped.is_none();
    if listen.enabled == enabled
        && listen.skipped_reason == skipped
        && listen.paused_reason == paused
    {
        return;
    }
    listen.enabled = enabled;
    listen.skipped_reason = skipped;
    listen.paused_reason = paused;
    if save_second_listen(dir, &listen).is_ok() {
        state.emit_job_changed(app, job_id);
    }
}

fn step(
    app: &AppHandle,
    state: &AppState,
    job_id: &str,
    engine: &mut Option<(PathBuf, PathBuf, String, WhisperCli)>,
) -> Step {
    let runner = &state.second_listen;
    if state.quitting.load(Ordering::SeqCst) {
        return Step::Idle;
    }
    let Ok(dir) = crate::commands::job_dir(state, job_id) else {
        return Step::Idle;
    };
    // The transcription's own end wakes the runner again.
    if !dir.join(RAW_FILE).is_file() || state.queue.is_job_busy(job_id) {
        return Step::Idle;
    }
    let settings = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    // Until the speech files have been read, none can be called missing.
    let checking = state
        .bundled_check
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_none_or(|c| !c.complete);
    if checking {
        return Step::Wait;
    }
    let ready = ready(state, &settings, &dir);
    // Set before the pause rules are read, so a recording that starts after
    // them finds this listen to stop.
    let control = Arc::new(Control::new(Mode::Quiet));
    runner.line().current = Some((job_id.to_string(), control.clone()));
    let step = (|| {
        let held = hold(&runner.file);
        let Ok(loaded) = load_second_listen(&dir) else {
            return Step::Idle;
        };
        let mut listen = loaded.unwrap_or_default();
        let ready = match ready {
            Ok(ready) => ready,
            Err(reason) => {
                note(app, state, job_id, &dir, listen, Some(reason), None);
                return Step::Idle;
            }
        };
        if !listen.moments_planned {
            let audio = recording(&dir)
                .and_then(|path| wav_len(&path))
                .map(samples_to_ms);
            let (Ok(review), Ok(duration_ms)) = (Review::load(&dir), audio) else {
                return Step::Idle;
            };
            let marks = load_marks(&dir).unwrap_or_default();
            listen.plan_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD, duration_ms);
            if save_second_listen(&dir, &listen).is_err() {
                return Step::Idle;
            }
        }
        if next_pending_window(&listen).is_none() {
            // With nothing to hear again, an earlier "cannot" would stay on screen.
            if listen.skipped_reason.is_some() {
                note(app, state, job_id, &dir, listen, None, None);
            }
            return Step::Idle;
        }
        if let Some(reason) = pause(state) {
            note(app, state, job_id, &dir, listen, None, Some(reason));
            return Step::Wait;
        }
        let kept = engine.as_ref().is_some_and(|(cli, model, language, _)| {
            (cli, model, language) == (&ready.cli, &ready.model, &ready.language)
        });
        if !kept {
            let new = match WhisperCli::new(&ready.cli, &ready.model, &ready.language) {
                Ok(new) if new.model() == LARGE_V3_TURBO_Q5_0.sha256 => new,
                other => {
                    let reason = if other.is_ok() {
                        state.reject_speech_file(&LARGE_V3_TURBO_Q5_0);
                        state.emit_state(app);
                        "missing_accurate_model"
                    } else {
                        "missing_engine"
                    };
                    note(app, state, job_id, &dir, listen, Some(reason), None);
                    return Step::Idle;
                }
            };
            *engine = Some((
                ready.cli.clone(),
                ready.model.clone(),
                ready.language.clone(),
                new,
            ));
        }
        let Some((.., whisper)) = engine.as_ref() else {
            return Step::Idle;
        };
        listen.enabled = true;
        listen.skipped_reason = None;
        listen.paused_reason = None;
        listen.second_proof = Some(ListenProof {
            model_file: LARGE_V3_TURBO_Q5_0.file.to_string(),
            model_sha256: LARGE_V3_TURBO_Q5_0.sha256.to_string(),
            language: ready.language.clone(),
            threads: std::thread::available_parallelism().map_or(2, |n| (n.get() / 2).max(1)),
            quiet_mode: true,
        });
        if save_second_listen(&dir, &listen).is_err() {
            return Step::Idle;
        }
        drop(held);
        state.emit_job_changed(app, job_id);
        let listened =
            recording(&dir).and_then(|_| listen_next(&dir, &runner.file, whisper, &control));
        state.emit_job_changed(app, job_id);
        state.emit_state(app);
        match listened {
            Ok(true) => Step::More,
            _ => Step::Idle,
        }
    })();
    runner.line().current = None;
    runner.changed.notify_all();
    step
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: adding the missing speech file starts the second listens that
    /// were passed over for want of it, and no others.
    #[test]
    fn only_interviews_passed_over_for_a_missing_file_are_woken() {
        let jobs = tempfile::tempdir().unwrap();
        for (job, reason) in [
            ("no-file", Some("missing_accurate_model")),
            ("no-engine", Some("missing_engine")),
            ("off", Some("disabled")),
            ("listened", None),
        ] {
            let dir = jobs.path().join(job);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(MANIFEST_FILE), "{}").unwrap();
            let listen = SecondListenState {
                skipped_reason: reason.map(String::from),
                ..SecondListenState::default()
            };
            save_second_listen(&dir, &listen).unwrap();
        }
        let waiting = SecondListenState {
            skipped_reason: Some("missing_accurate_model".into()),
            ..SecondListenState::default()
        };
        // Neither a folder that is no interview nor one reached through a link.
        let stray = jobs.path().join("no-manifest");
        std::fs::create_dir_all(&stray).unwrap();
        save_second_listen(&stray, &waiting).unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join(MANIFEST_FILE), "{}").unwrap();
        save_second_listen(outside.path(), &waiting).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(jobs.path().join("linked"))
                .arg(outside.path())
                .output()
                .unwrap()
                .status
                .success()
        );
        let mut woken = waiting_for_files(jobs.path());
        woken.sort();
        assert_eq!(woken, ["no-engine", "no-file"]);
    }

    /// Intent, DESIGN.md: a Listening change is for new interviews, so which
    /// model heard an interview is read from its own record.
    #[test]
    fn an_interview_keeps_the_model_that_heard_it() {
        for (model, accurate) in [
            (talaris_core::models::SMALL.sha256, false),
            (LARGE_V3_TURBO_Q5_0.sha256, true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            Manifest::create(dir.path(), "Interview 01").unwrap();
            Manifest::update(dir.path(), |m| {
                m.transcription = Some(talaris_core::manifest::Transcription {
                    audio_sha256: String::new(),
                    model: model.to_string(),
                    language: "en".to_string(),
                    prompt: None,
                    chunks: Vec::new(),
                });
            })
            .unwrap();
            assert_eq!(heard_by_accurate(dir.path()), accurate);
        }
    }

    /// Intent: TALA-211 C, a sleeping second-listen queue counts as idle, while
    /// an active listen or a contended lock counts as busy.
    #[test]
    fn try_is_idle_distinguishes_sleeping_queue_from_active_and_contended() {
        let runner = Runner::default();
        assert!(runner.try_is_idle());

        // Sleeping queue waiting for battery/memory/transcription must stay idle.
        runner.line().jobs.push_back("waiting-job".into());
        assert!(runner.try_is_idle());

        {
            let mut line = runner.line();
            // Contended lock counts as busy.
            assert!(!runner.try_is_idle());
            line.current = Some(("active-job".into(), Arc::new(Control::new(Mode::Quiet))));
        }
        assert!(!runner.try_is_idle());

        runner.line().current = None;
        // Job still in queue with no active listen is idle again.
        assert!(runner.try_is_idle());
    }
}
