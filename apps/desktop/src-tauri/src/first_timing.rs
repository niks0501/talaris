//! Times each way of listening whose speech file is here, once. A time that
//! could not be measured is tried again the next time Talaris starts.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Manager};

use talaris_core::engine::{Control, TranscriptionEngine, WhisperCli};
use talaris_core::models::{LARGE_V3_TURBO_Q5_0, ModelSpec, SMALL};
use talaris_core::timing::{CLIP_LANGUAGE, time_one_hour};
use talaris_core::vault;

use crate::commands::AppState;
use crate::settings::Settings;
use crate::storage;

/// How long timing that has to wait waits before it looks again.
const LOOK_AGAIN: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct Timing {
    pub in_progress: AtomicBool,
    pub failed: AtomicBool,
    /// One run at a time: adding a speech file starts another.
    run: Mutex<()>,
    control: Mutex<Option<Arc<Control>>>,
}

impl Timing {
    fn current(&self, control: Option<Arc<Control>>) {
        *self.control.lock().unwrap_or_else(|e| e.into_inner()) = control;
    }

    /// Ends the timing run in hand, which a recording must not share the
    /// processor with. It starts over later.
    pub fn stop(&self) {
        if let Some(control) = self
            .control
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            control.request(talaris_core::engine::Stop::Pause);
        }
    }

    /// Non-blocking check for whether no timing run is active or contended.
    pub fn try_is_idle(&self) -> bool {
        !self.in_progress.load(Ordering::SeqCst)
            && self.control.try_lock().is_ok_and(|g| g.is_none())
            && self.run.try_lock().is_ok()
    }
}

struct ClearTimingControl<'a>(&'a Timing);

impl Drop for ClearTimingControl<'_> {
    fn drop(&mut self) {
        self.0.current(None);
    }
}

type Measured = fn(&mut Settings) -> &mut Option<u32>;

/// Measures whatever has no time yet. Blocks, so it runs on its own thread.
pub fn run(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let ways: [(&ModelSpec, Measured); 2] = [
        (&SMALL, |s| &mut s.measured_fast_seconds_per_hour),
        (&LARGE_V3_TURBO_Q5_0, |s| {
            &mut s.measured_accurate_seconds_per_hour
        }),
    ];
    let _one = state.timing.run.lock().unwrap_or_else(|e| e.into_inner());
    state.timing.in_progress.store(true, Ordering::SeqCst);
    let mut failed = false;
    for (spec, measured) in ways {
        // A way with no speech file is waiting for one, not failing.
        if measured(&mut state.settings.lock().unwrap_or_else(|e| e.into_inner())).is_none()
            && state.speech_file(spec).is_some()
            && measure(app, &state, spec, measured).is_err()
        {
            failed = true;
        }
        state.emit_state(app);
    }
    // Said only once nothing is left to time.
    state.timing.failed.store(failed, Ordering::SeqCst);
    state.timing.in_progress.store(false, Ordering::SeqCst);
    state.emit_state(app);
}

/// Something else is using the processor, so a time taken now would be wrong.
fn busy(state: &AppState) -> bool {
    state
        .recording
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
        || !state.queue.try_is_idle()
        || state.speaker_guess.busy()
        || state.second_listen.busy()
}

fn measure(
    app: &AppHandle,
    state: &AppState,
    spec: &ModelSpec,
    measured: Measured,
) -> Result<(), ()> {
    // Nothing under a locked app folder is changed, so no time could be kept.
    let root = talaris_core::speech::local_directory(&state.app_root).map_err(|_| ())?;
    vault::check_writable(&root).map_err(|_| ())?;
    let bundled = storage::bundled_speech_dir();
    let model = state.speech_file(spec).ok_or(())?;
    let _clear_control = ClearTimingControl(&state.timing);
    while !state.quitting.load(Ordering::SeqCst) {
        let settings = state
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let control = Arc::new(Control::new(settings.mode.into()));
        // Set before looking, so a recording that starts afterwards finds it.
        state.timing.current(Some(control.clone()));
        if busy(state) {
            std::thread::sleep(LOOK_AGAIN);
            continue;
        }
        if spec.file == LARGE_V3_TURBO_Q5_0.file
            && !storage::has_memory_for_accurate(
                storage::available_memory_bytes(),
                storage::ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES,
            )
        {
            return Err(());
        }
        let cli = storage::resolve_engine_path(&settings.whisper_cli_path, bundled.as_deref())
            .ok_or(())?;
        let engine = WhisperCli::new(&cli, &model, CLIP_LANGUAGE).map_err(|_| ())?;
        if engine.model() != spec.sha256 {
            state.reject_speech_file(spec);
            return Err(());
        }
        let timed = time_one_hour(&engine, &root.join("timing"), &control);
        drop(engine);
        state.timing.current(None);
        // A transcription that began meanwhile slowed the run down.
        let Some(seconds) = timed.map_err(|_| ())?.filter(|_| !busy(state)) else {
            std::thread::sleep(LOOK_AGAIN);
            continue;
        };
        let mut current = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        *measured(&mut current) = Some(seconds);
        // Unsaved, the time still shows now and is measured again next start.
        if let Err(err) = current.save(&state.app_root) {
            drop(current);
            state.record_error(app, err);
        }
        return Ok(());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: TALA-211 C, timing reports busy when in_progress is set, control
    /// is held, or either lock is contended, and ClearTimingControl clears on drop.
    #[test]
    fn try_is_idle_reflects_timing_state_and_contended_locks() {
        let timing = Timing::default();
        assert!(timing.try_is_idle());

        timing.in_progress.store(true, Ordering::SeqCst);
        assert!(!timing.try_is_idle());
        timing.in_progress.store(false, Ordering::SeqCst);
        assert!(timing.try_is_idle());

        {
            let clear = ClearTimingControl(&timing);
            timing.current(Some(Arc::new(Control::new(
                talaris_core::engine::Mode::Quiet,
            ))));
            assert!(!timing.try_is_idle());
            drop(clear);
        }
        assert!(timing.try_is_idle());

        {
            let held = timing.control.lock().unwrap();
            assert!(!timing.try_is_idle());
            drop(held);
        }
        {
            let held = timing.run.lock().unwrap();
            assert!(!timing.try_is_idle());
            drop(held);
        }
        assert!(timing.try_is_idle());
    }
}
