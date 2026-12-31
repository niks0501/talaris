//! Study cues commands: what the Review page shows and the guarded copy.

use std::path::Path;

use serde::Serialize;
use talaris_core::my_words::MyWordEntry;
use talaris_core::study_cues::{self, Cue, CueKind, CueView, Listing, MarkContext};
use tauri::State;

use crate::clipboard::{self, CopyResultDto};
use crate::commands::{AppState, current_my_words};
use crate::storage::{ensure_safe_jobs_root, resolve_job_dir};

#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "StudyPayload"))]
#[derive(Debug, Serialize)]
pub struct StudyDto {
    pub contexts: Vec<MarkContext>,
    pub times_text: String,
    pub times_stamp: String,
    pub cues: Vec<CueView>,
    /// Exactly the lines the copy button would copy now.
    pub text: String,
    /// Identifies the cues behind `text`; a copy names the one it showed.
    pub stamp: String,
    /// Set when the saved cue list cannot be read. Times and replay still work.
    pub error: Option<String>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
pub struct StudyCopyDto {
    pub ok: bool,
    /// The text changed since it was shown; nothing was copied.
    pub changed: bool,
    pub message: String,
    pub text: String,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CopyWhich {
    Times,
    Cues,
}

fn read_study(
    dir: &Path,
    my_words: &[MyWordEntry],
    redactions: &[String],
) -> Result<StudyDto, String> {
    let contexts = study_cues::mark_contexts(dir).map_err(|e| e.to_string())?;
    let (listing, error) = match study_cues::read(dir, my_words, redactions) {
        Ok(listing) => (listing, None),
        Err(e) => (Listing::default(), Some(e.to_string())),
    };
    Ok(StudyDto {
        times_text: study_cues::times_text(&contexts),
        times_stamp: study_cues::times_stamp(&contexts),
        contexts,
        cues: listing.cues,
        text: listing.text,
        stamp: listing.stamp,
        error,
    })
}

/// Rebuilds the text and copies it only if it, and what it was made from, are
/// still what the reader was shown.
fn copy_checked(
    dir: &Path,
    which: CopyWhich,
    (shown, stamp): (&str, &str),
    (my_words, redactions): (&[MyWordEntry], &[String]),
    copy: impl FnOnce(&str) -> CopyResultDto,
) -> Result<StudyCopyDto, String> {
    let (now, now_stamp) = match which {
        CopyWhich::Times => {
            let contexts = study_cues::mark_contexts(dir).map_err(|e| e.to_string())?;
            (
                study_cues::times_text(&contexts),
                study_cues::times_stamp(&contexts),
            )
        }
        CopyWhich::Cues => {
            let listing = study_cues::read(dir, my_words, redactions).map_err(|e| e.to_string())?;
            (listing.text, listing.stamp)
        }
    };
    if now.is_empty() || now != shown || now_stamp != stamp {
        return Ok(StudyCopyDto {
            ok: false,
            changed: true,
            message: "The source changed, so nothing was copied. Refresh the preview.".into(),
            text: now,
        });
    }
    let result = copy(&now);
    Ok(StudyCopyDto {
        ok: result.ok,
        changed: false,
        message: result.message,
        text: now,
    })
}

/// The dispatcher holds the interview's reservation around this. Background
/// speaker writes are not excluded, so a copy rebuilds its text from disk.
pub(crate) fn with_job<T>(
    state: &AppState,
    job_id: &str,
    work: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let jobs = ensure_safe_jobs_root(&state.app_root)?;
    let result = work(&resolve_job_dir(&jobs, job_id)?)?;
    state.refresh_row(job_id, None);
    Ok(result)
}

#[tauri::command(async)]
pub fn get_study(
    state: State<'_, AppState>,
    job_id: String,
    redactions: Vec<String>,
) -> Result<StudyDto, String> {
    let jobs = ensure_safe_jobs_root(&state.app_root)?;
    read_study(
        &resolve_job_dir(&jobs, &job_id)?,
        &current_my_words(&state),
        &redactions,
    )
}

#[tauri::command]
pub fn set_study_cue(
    state: State<'_, AppState>,
    job_id: String,
    highlight_id: String,
    kind: CueKind,
) -> Result<(), String> {
    with_job(&state, &job_id, |dir| {
        study_cues::include(dir, &highlight_id, kind).map_err(|e| e.to_string())
    })
}

#[tauri::command]
pub fn remove_study_cue(
    state: State<'_, AppState>,
    job_id: String,
    highlight_id: String,
) -> Result<Option<Cue>, String> {
    with_job(&state, &job_id, |dir| {
        study_cues::remove(dir, &highlight_id).map_err(|e| e.to_string())
    })
}

#[tauri::command]
pub fn restore_study_cue(
    state: State<'_, AppState>,
    job_id: String,
    cue: Cue,
) -> Result<(), String> {
    with_job(&state, &job_id, |dir| {
        study_cues::restore(dir, cue).map_err(|e| e.to_string())
    })
}

#[tauri::command]
pub fn copy_study_text(
    state: State<'_, AppState>,
    job_id: String,
    which: CopyWhich,
    shown: String,
    stamp: String,
    redactions: Vec<String>,
) -> Result<StudyCopyDto, String> {
    let my_words = current_my_words(&state);
    with_job(&state, &job_id, |dir| {
        copy_checked(
            dir,
            which,
            (&shown, &stamp),
            (&my_words, &redactions),
            clipboard::copy_privately,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Intent: nothing is copied unless the interview still gives the lines the
    /// reader previewed, from the same taps. Never touches the live clipboard.
    #[test]
    fn copy_refuses_a_preview_that_no_longer_matches() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let second = vec![0i16; 16_000];
        talaris_core::audio::write_wav(&dir.join("audio.wav"), &second.repeat(60)).unwrap();
        talaris_core::marks::append_mark(dir, 30_000).unwrap();
        let preview = read_study(dir, &[], &[]).unwrap();
        let (shown, stamp) = (preview.times_text, preview.times_stamp);
        assert_eq!(shown, "\u{2022} 0:20 \u{2014} Marked at 0:30");
        let written = RefCell::new(Vec::new());
        let writer = |text: &str| {
            written.borrow_mut().push(text.to_string());
            CopyResultDto {
                ok: true,
                message: "Copied".into(),
                text: text.into(),
            }
        };

        let previewed = (shown.as_str(), stamp.as_str());
        let first = copy_checked(dir, CopyWhich::Times, previewed, (&[], &[]), writer).unwrap();
        // Another tap in the same second reads the same.
        std::fs::remove_file(dir.join(talaris_core::marks::MARKS_FILE)).unwrap();
        talaris_core::marks::append_mark(dir, 30_400).unwrap();
        assert_eq!(read_study(dir, &[], &[]).unwrap().times_text, shown);
        let second = copy_checked(dir, CopyWhich::Times, previewed, (&[], &[]), writer).unwrap();
        talaris_core::marks::append_mark(dir, 45_000).unwrap();
        let third = copy_checked(dir, CopyWhich::Times, previewed, (&[], &[]), writer).unwrap();

        assert!(first.ok && !first.changed);
        assert!(!second.ok && second.changed);
        assert!(!third.ok && third.changed);
        assert_eq!(written.into_inner(), [shown]);
    }
}
