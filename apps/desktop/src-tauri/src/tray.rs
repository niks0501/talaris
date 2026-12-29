use talaris_core::recording::RecordingProblem;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayStatus {
    pub tooltip: String,
    pub record_label: &'static str,
}

/// What the tray says. Recording outranks an error: the panel may be closed
/// while the microphone is on, and the tray is then the only sign of it.
/// `recording` is `None` while idle, and holds what is wrong with a running one.
pub fn tray_status(recording: Option<Option<RecordingProblem>>, error: Option<&str>) -> TrayStatus {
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
