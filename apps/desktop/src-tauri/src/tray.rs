use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use talaris_core::plain::Plain;

use talaris_core::recording::RecordingProblem;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayStatus {
    pub tooltip: String,
    pub record_label: &'static str,
}

/// Tracks active startup/background tasks without blocking the event loop.
#[derive(Clone, Default)]
pub struct ActivityCounter(Arc<AtomicUsize>);

pub struct ActivityGuard(Arc<AtomicUsize>);

impl ActivityCounter {
    pub fn enter(&self) -> ActivityGuard {
        self.0.fetch_add(1, Ordering::SeqCst);
        ActivityGuard(self.0.clone())
    }

    pub fn try_is_idle(&self) -> bool {
        self.0.load(Ordering::SeqCst) == 0
    }
}

impl Drop for ActivityGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// How an opening panel treats whatever the person is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opening {
    /// The person asked for it.
    Focused,
    /// Talaris has something to say: above other windows, and typing goes on
    /// where it was.
    Warning,
}

/// Native window flags derived from how the panel is opening.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PanelReveal {
    pub unminimize: bool,
    pub activate: bool,
    pub topmost: bool,
    pub show_no_activate: bool,
}

pub fn panel_reveal(opening: Opening) -> PanelReveal {
    match opening {
        Opening::Focused => PanelReveal {
            unminimize: true,
            activate: true,
            topmost: false,
            show_no_activate: false,
        },
        Opening::Warning => PanelReveal {
            unminimize: false,
            activate: false,
            topmost: true,
            show_no_activate: true,
        },
    }
}

/// What pressing the wake shortcut or clicking the tray icon does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeAction {
    Close,
    ShowFocused { restore_minimized: bool },
}

/// Decides from live native foreground identity. A minimized panel is always
/// restored instead of closed, even if Windows still reports its HWND in front.
pub fn wake_action(
    panel_hwnd: Option<isize>,
    foreground_hwnd: isize,
    minimized: bool,
) -> WakeAction {
    match panel_hwnd {
        Some(hwnd) if !minimized && hwnd != 0 && hwnd == foreground_hwnd => WakeAction::Close,
        Some(_) => WakeAction::ShowFocused {
            restore_minimized: minimized,
        },
        None => WakeAction::ShowFocused {
            restore_minimized: false,
        },
    }
}

/// What `RunEvent::ExitRequested` should do when the last window closes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitAction {
    AllowExit,
    PreventAndKeep,
    PreventAndTrim,
}

pub fn exit_action(
    quitting: bool,
    exit_code: Option<i32>,
    windows_empty: bool,
    is_idle: bool,
) -> ExitAction {
    if quitting {
        return ExitAction::AllowExit;
    }
    if exit_code.is_none() && windows_empty && is_idle {
        ExitAction::PreventAndTrim
    } else {
        ExitAction::PreventAndKeep
    }
}

/// Applies the live tray status only when it differs from what is already shown.
/// Callers read live state rather than queued snapshots so older notifications
/// cannot overwrite a newer state.
pub fn apply_tray_update(shown: &mut Option<TrayStatus>, live: TrayStatus) -> Option<TrayStatus> {
    if shown.as_ref() == Some(&live) {
        return None;
    }
    *shown = Some(live.clone());
    Some(live)
}

/// What the tray and panel must do after a tray Start/Stop attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrayRecordOutcome {
    ClearAndSync,
    ReportAndReveal { error: Plain },
}

pub fn tray_record_outcome(result: Result<(), Plain>) -> TrayRecordOutcome {
    match result {
        Ok(()) => TrayRecordOutcome::ClearAndSync,
        Err(error) => TrayRecordOutcome::ReportAndReveal { error },
    }
}

/// What the tray says. Recording outranks an error: the panel may be closed
/// while the microphone is on, and the tray is then the only sign of it.
/// `recording` is `None` while idle, and holds what is wrong with a running one.
pub fn tray_status(
    recording: Option<Option<RecordingProblem>>,
    error: Option<&Plain>,
) -> TrayStatus {
    TrayStatus {
        tooltip: match (recording, error) {
            (Some(Some(problem)), _) => {
                format!("{}. Right-click to stop and save", stopped_heading(problem))
            }
            (Some(None), _) => "Talaris is recording. Right-click to stop".into(),
            (None, Some(message)) => format!("Talaris — {message}"),
            (None, None) => "Talaris — Offline interview transcriber".into(),
        },
        record_label: match recording {
            Some(Some(_)) => "Stop and save",
            Some(None) => "Stop recording",
            None => "Start recording",
        },
    }
}

fn stopped_heading(problem: RecordingProblem) -> &'static str {
    match problem {
        RecordingProblem::MicrophoneLost => "The microphone stopped",
        RecordingProblem::NotSaved => "Saving stopped",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: TALA-211 C (#59), wake toggles closed when the panel is in front,
    /// restores when minimized, and never treats a null HWND as foreground.
    #[test]
    fn wake_action_handles_foreground_background_minimized_and_absent_panel() {
        assert_eq!(
            wake_action(None, 42, false),
            WakeAction::ShowFocused {
                restore_minimized: false
            }
        );
        assert_eq!(
            wake_action(Some(10), 42, false),
            WakeAction::ShowFocused {
                restore_minimized: false
            }
        );
        assert_eq!(wake_action(Some(42), 42, false), WakeAction::Close);
        assert_eq!(
            wake_action(Some(42), 42, true),
            WakeAction::ShowFocused {
                restore_minimized: true
            }
        );
        assert_eq!(
            wake_action(Some(10), 42, true),
            WakeAction::ShowFocused {
                restore_minimized: true
            }
        );
        assert_eq!(
            wake_action(Some(0), 0, false),
            WakeAction::ShowFocused {
                restore_minimized: false
            }
        );
    }

    /// Intent: TALA-211 C (#68), warning reveals must not steal keyboard focus
    /// or call activating restore, while user-requested opens focus and restore.
    #[test]
    fn panel_reveal_avoids_focus_theft_for_warnings() {
        let focused = panel_reveal(Opening::Focused);
        assert!(focused.unminimize);
        assert!(focused.activate);
        assert!(!focused.topmost);
        assert!(!focused.show_no_activate);

        let warning = panel_reveal(Opening::Warning);
        assert!(!warning.unminimize);
        assert!(!warning.activate);
        assert!(warning.topmost);
        assert!(warning.show_no_activate);
    }

    /// Intent: TALA-211 C (#11), last-window close trims only when not quitting,
    /// no exit code is set, no windows remain, and state is nonblocking idle.
    #[test]
    fn exit_action_trims_only_when_last_window_closes_idle() {
        assert_eq!(exit_action(true, None, true, true), ExitAction::AllowExit);
        assert_eq!(
            exit_action(false, None, true, true),
            ExitAction::PreventAndTrim
        );
        assert_eq!(
            exit_action(false, None, true, false),
            ExitAction::PreventAndKeep
        );
        assert_eq!(
            exit_action(false, None, false, true),
            ExitAction::PreventAndKeep
        );
        assert_eq!(
            exit_action(false, Some(1), true, true),
            ExitAction::PreventAndKeep
        );
    }

    /// Intent: TALA-211 C (#44), tray sync reads live state and skips redundant
    /// updates so older notifications cannot overwrite newer status.
    #[test]
    fn tray_update_applies_live_changes_and_deduplicates() {
        let mut shown = None;
        let idle = tray_status(None, None);
        assert_eq!(
            apply_tray_update(&mut shown, idle.clone()),
            Some(idle.clone())
        );
        assert_eq!(apply_tray_update(&mut shown, idle), None);

        let recording = tray_status(Some(None), None);
        assert_eq!(
            apply_tray_update(&mut shown, recording.clone()),
            Some(recording.clone())
        );
        assert_eq!(apply_tray_update(&mut shown, recording), None);

        let fault = tray_status(Some(Some(RecordingProblem::NotSaved)), None);
        assert_eq!(apply_tray_update(&mut shown, fault.clone()), Some(fault));
        assert_eq!(
            shown.as_ref().map(|s| s.record_label),
            Some("Stop and save")
        );
    }

    /// Intent: TALA-211 C (#73/#74), tray Start/Stop outcomes clear errors on
    /// success and surface the refusal reason in both tray and panel on failure.
    #[test]
    fn tray_record_outcome_matches_result() {
        assert_eq!(tray_record_outcome(Ok(())), TrayRecordOutcome::ClearAndSync);
        assert_eq!(
            tray_record_outcome(Err(talaris_core::plain!("No microphone was found."))),
            TrayRecordOutcome::ReportAndReveal {
                error: talaris_core::plain!("No microphone was found."),
            }
        );
    }

    /// Intent: TALA-211 C, startup activity counter marks active work busy until
    /// every guard is dropped.
    #[test]
    fn activity_counter_tracks_nested_guards() {
        let counter = ActivityCounter::default();
        assert!(counter.try_is_idle());
        let g1 = counter.enter();
        assert!(!counter.try_is_idle());
        let g2 = counter.enter();
        assert!(!counter.try_is_idle());
        drop(g1);
        assert!(!counter.try_is_idle());
        drop(g2);
        assert!(counter.try_is_idle());
    }
}
