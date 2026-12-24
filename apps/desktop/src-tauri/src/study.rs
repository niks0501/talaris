//! Study cues commands: what the Review page shows and the guarded copy.

use std::path::Path;

use serde::Serialize;
use talaris_core::study_cues::{self, Cue, CueKind, CueView, MarkContext};
use tauri::{AppHandle, State};

use crate::clipboard::{self, CopyResultDto};
use crate::commands::AppState;
use crate::storage::{ensure_safe_jobs_root, resolve_job_dir};

#[derive(Debug, Serialize)]
pub struct StudyDto {
    pub contexts: Vec<MarkContext>,
    pub times_text: String,
    pub cues: Vec<CueView>,
    /// Exactly the lines the copy button would copy now.
    pub text: String,
    /// Set when the saved cue list cannot be read. Times and replay still work.
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct StudyCopyDto {
    pub ok: bool,
    /// The text changed since it was shown; nothing was copied.
    pub changed: bool,
    pub message: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CopyWhich {
    Times,
    Cues,
}

fn read_study(dir: &Path, redactions: &[String]) -> Result<StudyDto, String> {
    let contexts = study_cues::mark_contexts(dir).map_err(|e| e.to_string())?;
    let times_text = study_cues::times_text(&contexts);
    let read = study_cues::list(dir)
        .and_then(|cues| Ok((cues, study_cues::text(dir, redactions)?)))
        .map_err(|e| e.to_string());
    let (cues, text, error) = match read {
        Ok((cues, text)) => (cues, text, None),
        Err(e) => (Vec::new(), String::new(), Some(e)),
    };
    Ok(StudyDto {
        contexts,
        times_text,
        cues,
        text,
        error,
    })
}

/// Rebuilds the text and copies it only if it is still what the reader was shown.
fn copy_checked(
    dir: &Path,
    which: CopyWhich,
    shown: &str,
    redactions: &[String],
    copy: impl FnOnce(&str) -> CopyResultDto,
) -> Result<StudyCopyDto, String> {
    let now = match which {
        CopyWhich::Times => {
            study_cues::times_text(&study_cues::mark_contexts(dir).map_err(|e| e.to_string())?)
        }
        CopyWhich::Cues => study_cues::text(dir, redactions).map_err(|e| e.to_string())?,
    };
    if now.is_empty() || now != shown {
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

/// Runs `work` on the interview folder while no other operation can change it.
fn with_job<T>(
    state: &AppState,
    job_id: &str,
    work: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = state.try_reserve_job_op(job_id, false)?;
    let jobs = ensure_safe_jobs_root(&state.app_root)?;
    work(&resolve_job_dir(&jobs, job_id)?)
}

#[tauri::command]
pub fn get_study(
    state: State<'_, AppState>,
    job_id: String,
    redactions: Vec<String>,
) -> Result<StudyDto, String> {
    let jobs = ensure_safe_jobs_root(&state.app_root)?;
    read_study(&resolve_job_dir(&jobs, &job_id)?, &redactions)
}

#[tauri::command]
pub fn set_study_cue(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    highlight_id: String,
    kind: CueKind,
) -> Result<(), String> {
    with_job(&state, &job_id, |dir| {
        study_cues::include(dir, &highlight_id, kind).map_err(|e| e.to_string())
    })?;
    state.emit_job_changed(&app, &job_id);
    Ok(())
}

#[tauri::command]
pub fn remove_study_cue(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    highlight_id: String,
) -> Result<Option<Cue>, String> {
    let cue = with_job(&state, &job_id, |dir| {
        study_cues::remove(dir, &highlight_id).map_err(|e| e.to_string())
    })?;
    state.emit_job_changed(&app, &job_id);
    Ok(cue)
}

#[tauri::command]
pub fn restore_study_cue(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    cue: Cue,
) -> Result<(), String> {
    with_job(&state, &job_id, |dir| {
        study_cues::restore(dir, cue).map_err(|e| e.to_string())
    })?;
    state.emit_job_changed(&app, &job_id);
    Ok(())
}

#[tauri::command]
pub fn copy_study_text(
    state: State<'_, AppState>,
    job_id: String,
    which: CopyWhich,
    shown: String,
    redactions: Vec<String>,
) -> Result<StudyCopyDto, String> {
    with_job(&state, &job_id, |dir| {
        copy_checked(dir, which, &shown, &redactions, clipboard::copy_privately)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Intent: the approved plan revalidates the previewed lines against the
    /// saved interview immediately before copying, and copies nothing if they
    /// differ. Never touches the live clipboard.
    #[test]
    fn copy_refuses_a_preview_that_no_longer_matches() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let second = vec![0i16; 16_000];
        talaris_core::audio::write_wav(&dir.join("audio.wav"), &second.repeat(60)).unwrap();
        talaris_core::marks::append_mark(dir, 30_000).unwrap();
        let shown = read_study(dir, &[]).unwrap().times_text;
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

        let first = copy_checked(dir, CopyWhich::Times, &shown, &[], writer).unwrap();
        talaris_core::marks::append_mark(dir, 45_000).unwrap();
        let second = copy_checked(dir, CopyWhich::Times, &shown, &[], writer).unwrap();

        assert!(first.ok && !first.changed);
        assert!(!second.ok && second.changed);
        assert_eq!(written.into_inner(), [shown]);
    }
}
