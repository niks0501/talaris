//! Intent: TALA-211 C (#11/#44/#59/#64-74), verify nonblocking idle checks,
//! active/completed/contended transitions, sleeping queues, and live tray decisions.

use std::sync::atomic::Ordering;

use talaris_core::recording::RecordingProblem;

use crate::commands::AppState;
use crate::tray::{
    ExitAction, Opening, TrayRecordOutcome, WakeAction, apply_tray_update, exit_action,
    panel_reveal, tray_record_outcome, wake_action,
};

#[test]
fn app_state_try_is_idle_covers_every_activity_and_contention() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    assert!(state.try_is_idle());

    // Startup verification / background guard.
    let guard = state.startup_work.enter();
    assert!(!state.try_is_idle());
    drop(guard);
    assert!(state.try_is_idle());

    // Active export reservation guard.
    let export_guard = state.try_reserve_job_op("job-1", true).unwrap();
    assert!(!state.try_is_idle());
    drop(export_guard);
    assert!(state.try_is_idle());

    // Timing in progress.
    state.timing.in_progress.store(true, Ordering::SeqCst);
    assert!(!state.try_is_idle());
    state.timing.in_progress.store(false, Ordering::SeqCst);
    assert!(state.try_is_idle());

    // Contended locks on core AppState mutexes must report busy.
    {
        let _held = state.recording.lock().unwrap();
        assert!(!state.try_is_idle());
    }
    {
        let _held = state.playback.lock().unwrap();
        assert!(!state.try_is_idle());
    }
    {
        let _held = state.passage.lock().unwrap();
        assert!(!state.try_is_idle());
    }
    {
        let _held = state.active_exports.lock().unwrap();
        assert!(!state.try_is_idle());
    }
    {
        let _held = state.desktop_glass.lock().unwrap();
        assert!(!state.try_is_idle());
    }
    assert!(state.try_is_idle());
}

#[test]
fn tray_status_and_warning_reveal_follow_live_state() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(tmp.path().to_path_buf());
    let mut shown = None;

    let idle = apply_tray_update(&mut shown, state.tray_status());
    assert_eq!(
        idle.as_ref().map(|s| s.record_label),
        Some("Start recording")
    );

    *state.last_error.lock().unwrap() = Some("No microphone was found.".into());
    state.hold_tray_failure("No microphone was found.");
    let refused = apply_tray_update(&mut shown, state.tray_status());
    assert_eq!(
        refused.as_ref().map(|s| s.tooltip.as_str()),
        Some("Talaris — No microphone was found.")
    );
    // Refusal is delivered once until taken/cleared.
    assert_eq!(
        state.snapshot().tray_failure.as_deref(),
        Some("No microphone was found.")
    );
    state.drop_tray_failure();
    assert_eq!(state.snapshot().tray_failure, None);

    // Clearing the error returns the tray to its idle message even if an older
    // notification carried the previous error.
    *state.last_error.lock().unwrap() = None;
    let cleared = apply_tray_update(&mut shown, state.tray_status());
    assert_eq!(
        cleared.as_ref().map(|s| s.tooltip.as_str()),
        Some("Talaris — Offline interview transcriber")
    );

    let reveal = panel_reveal(Opening::Warning);
    assert!(!reveal.activate);
    assert!(reveal.show_no_activate);
}

#[test]
fn last_window_close_and_wake_decisions_match_live_state() {
    assert_eq!(exit_action(true, None, true, true), ExitAction::AllowExit);
    assert_eq!(
        exit_action(false, None, true, true),
        ExitAction::PreventAndTrim
    );
    assert_eq!(
        exit_action(false, None, true, false),
        ExitAction::PreventAndKeep
    );
    assert_eq!(wake_action(Some(99), 99, false), WakeAction::Close);
    assert_eq!(
        wake_action(Some(99), 99, true),
        WakeAction::ShowFocused {
            restore_minimized: true
        }
    );
    assert_eq!(
        tray_record_outcome(Err("Saving stopped".into())),
        TrayRecordOutcome::ReportAndReveal {
            error: "Saving stopped".into(),
        }
    );
    let fault = crate::tray::tray_status(Some(Some(RecordingProblem::MicrophoneLost)), None);
    assert_eq!(fault.record_label, "Stop and save");
}
