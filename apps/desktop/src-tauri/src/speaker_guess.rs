//! Guesses who speaks, one interview at a time, after its text is ready. Any
//! missing file or failure falls back silently to asking per quote.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use tauri::{AppHandle, Manager};

use talaris_core::speaker::{Diarizer, SherpaOnnxDiarizer, apply_speaker_guess};
use talaris_core::transcript::Review;

use crate::commands::AppState;

/// How long stopping waits for the worker to leave the interview's folder.
const STOP_WAIT: Duration = Duration::from_secs(5);
/// How often a finished guess looks whether the interview is free to write.
const LOOK_AGAIN: Duration = Duration::from_millis(500);

#[derive(Default)]
struct Line {
    jobs: VecDeque<String>,
    current: Option<(String, Arc<AtomicBool>)>,
    started: bool,
}

#[derive(Default)]
pub struct Guesser {
    line: Mutex<Line>,
    changed: Condvar,
}

impl Guesser {
    fn line(&self) -> MutexGuard<'_, Line> {
        self.line.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Puts an interview in line and starts the worker if it is not running.
    pub fn wake(&self, app: &AppHandle, job_id: &str) {
        let mut line = self.line();
        line.jobs.retain(|j| j != job_id);
        line.jobs.push_back(job_id.to_string());
        if !line.started {
            let app = app.clone();
            line.started = std::thread::Builder::new()
                .name("talaris-speaker-guess".into())
                .spawn(move || work(&app))
                .is_ok();
        }
        self.changed.notify_all();
    }

    /// Whether a guess is running or waiting its turn.
    pub fn busy(&self) -> bool {
        let line = self.line();
        line.current.is_some() || !line.jobs.is_empty()
    }

    /// Non-blocking check for whether no guess is running or waiting in line.
    /// A sleeping worker with an empty queue counts as idle; a contended lock
    /// counts as busy.
    pub fn try_is_idle(&self) -> bool {
        self.line
            .try_lock()
            .is_ok_and(|line| line.current.is_none() && line.jobs.is_empty())
    }

    /// Forgets an interview and waits for the worker to let go of its sound,
    /// which would otherwise stop it being deleted or replaced.
    pub fn stop(&self, job_id: &str) {
        let mut line = self.line();
        line.jobs.retain(|j| j != job_id);
        let mine = |line: &Line| line.current.as_ref().is_some_and(|(j, _)| j == job_id);
        if let Some((_, stop)) = line.current.as_ref().filter(|(j, _)| j == job_id) {
            stop.store(true, Ordering::SeqCst);
        }
        let _ = self
            .changed
            .wait_timeout_while(line, STOP_WAIT, |line| mine(line));
    }
}

fn work(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let guesser = &state.speaker_guess;
    loop {
        let (job_id, stop) = {
            let mut line = guesser.line();
            let job_id = loop {
                if let Some(job_id) = line.jobs.pop_front() {
                    break job_id;
                }
                line = guesser
                    .changed
                    .wait(line)
                    .unwrap_or_else(|e| e.into_inner());
            };
            let stop = Arc::new(AtomicBool::new(false));
            line.current = Some((job_id.clone(), stop.clone()));
            (job_id, stop)
        };
        guess(app, &state, &job_id, &stop);
        guesser.line().current = None;
        guesser.changed.notify_all();
    }
}

fn find_diarizer(app: &AppHandle, app_root: &Path) -> Option<SherpaOnnxDiarizer> {
    let mut candidates = vec![app_root.join("speaker")];
    if let Ok(resources) = app.path().resource_dir() {
        candidates.push(resources.join("speaker"));
        candidates.push(resources.join("resources").join("speaker"));
    }
    candidates.into_iter().find_map(|dir| {
        let diarizer = SherpaOnnxDiarizer::new(
            dir.join("talaris-speaker.exe"),
            dir.join("segmentation.onnx"),
            dir.join("embedding.onnx"),
        );
        diarizer.is_ready().then_some(diarizer)
    })
}

fn guess(app: &AppHandle, state: &AppState, job_id: &str, stop: &AtomicBool) {
    let stopped = || stop.load(Ordering::SeqCst) || state.quitting.load(Ordering::SeqCst);
    let Some(diarizer) = find_diarizer(app, &state.app_root) else {
        return;
    };
    let Ok(dir) = crate::commands::job_dir(state, job_id) else {
        return;
    };
    let Ok(audio) = talaris_core::speech::recording(&dir) else {
        return;
    };
    let segments = diarizer.diarize(&audio, &stopped);
    let Ok(segments) = segments else {
        return;
    };
    // The student may be changing this interview; write once it is free.
    while !stopped() {
        let Ok(_free) = state.try_reserve_job_op(job_id, false) else {
            std::thread::sleep(LOOK_AGAIN);
            continue;
        };
        let Ok(mut review) = Review::load(&dir) else {
            return;
        };
        if apply_speaker_guess(&mut review, &segments) > 0 && review.save(&dir).is_ok() {
            state.emit_job_changed(app, job_id);
            state.emit_state(app);
        }
        return;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: TALA-211 C, speaker guessing reports busy when active, queued,
    /// or contended, and idle once finished with an empty queue.
    #[test]
    fn try_is_idle_reflects_active_queued_and_contended_state() {
        let guesser = Guesser::default();
        assert!(guesser.try_is_idle());

        {
            let mut line = guesser.line();
            line.jobs.push_back("job-1".into());
            // Contended lock counts as busy.
            assert!(!guesser.try_is_idle());
        }
        // Queued job with worker waiting counts as busy.
        assert!(!guesser.try_is_idle());

        {
            let mut line = guesser.line();
            line.jobs.clear();
            line.current = Some(("job-1".into(), Arc::new(AtomicBool::new(false))));
        }
        assert!(!guesser.try_is_idle());

        guesser.line().current = None;
        assert!(guesser.try_is_idle());
    }
}
