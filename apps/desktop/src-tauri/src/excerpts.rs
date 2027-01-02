//! Highlights commands: preview the chosen passages and the guarded copy.

use std::path::Path;

use serde::Deserialize;
use talaris_core::excerpts::{Excerpts, excerpts};
use talaris_core::my_words::MyWordEntry;
use talaris_core::plain;
use talaris_core::plain::Plain;
use tauri::State;

use crate::clipboard::{self, CopyResultDto};
use crate::commands::{AppState, current_my_words};
use crate::storage::{ensure_safe_jobs_root, resolve_job_dir};
use crate::study::{StudyCopyDto, with_job};

/// What the page asks to have quoted: passages, selected words and covered words.
#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Deserialize)]
pub struct ExcerptsRequest {
    picked: Vec<(u64, u64)>,
    selected: Vec<(u64, u64)>,
    hidden: Vec<String>,
    covered: Vec<(u64, u64)>,
}

fn read(
    dir: &Path,
    my_words: &[MyWordEntry],
    request: &ExcerptsRequest,
) -> Result<Excerpts, Plain> {
    excerpts(
        dir,
        my_words,
        &request.hidden,
        &request.picked,
        &request.selected,
        &request.covered,
    )
    .map_err(Plain::from)
}

/// Reads the passages again and copies them only if they are still what the
/// reader was shown.
fn copy_checked(
    dir: &Path,
    my_words: &[MyWordEntry],
    request: &ExcerptsRequest,
    (shown, stamp): (&str, &str),
    copy: impl FnOnce(&str) -> CopyResultDto,
) -> StudyCopyDto {
    let now = read(dir, my_words, request)
        .ok()
        .filter(|now| now.text == shown && now.stamp == stamp);
    let Some(now) = now else {
        return StudyCopyDto {
            ok: false,
            changed: true,
            message: plain!("The source changed, so nothing was copied. Check the preview again."),
            text: String::new(),
        };
    };
    let result = copy(&now.text);
    StudyCopyDto {
        ok: result.ok,
        changed: false,
        message: result.message,
        text: now.text,
    }
}

#[tauri::command(async)]
pub fn get_excerpts(
    state: State<'_, AppState>,
    job_id: String,
    request: ExcerptsRequest,
) -> Result<Excerpts, Plain> {
    let jobs = ensure_safe_jobs_root(&state.app_root)?;
    read(
        &resolve_job_dir(&jobs, &job_id)?,
        &current_my_words(&state),
        &request,
    )
}

#[tauri::command(async)]
pub fn copy_excerpts(
    state: State<'_, AppState>,
    job_id: String,
    request: ExcerptsRequest,
    shown: String,
    stamp: String,
) -> Result<StudyCopyDto, Plain> {
    let my_words = current_my_words(&state);
    with_job(&state, &job_id, |dir| {
        Ok(copy_checked(
            dir,
            &my_words,
            &request,
            (&shown, &stamp),
            clipboard::copy_privately,
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use talaris_core::transcript::{RAW_FILE, Review, Transcript, Word};

    /// Intent: a preview that no longer matches the saved words copies nothing.
    /// Never touches the live clipboard.
    #[test]
    fn copy_refuses_a_preview_that_no_longer_matches() {
        let tmp = tempfile::tempdir().unwrap();
        let word = |text: &str, start_ms| Word {
            text: text.into(),
            start_ms,
            end_ms: start_ms + 400,
            segment: 0,
            speaker: None,
            p: None,
            speaker_source: None,
            speaker_unsure: false,
        };
        let mut review = Review {
            words: vec![word("Friday", 0), word("Liza", 500)],
            ..Review::default()
        };
        review.save(tmp.path()).unwrap();
        // WHY: Hiding a name reads the words as first heard.
        let raw = serde_json::to_vec(&Transcript {
            words: review.words.clone(),
        });
        std::fs::write(tmp.path().join(RAW_FILE), raw.unwrap()).unwrap();
        let request = ExcerptsRequest {
            picked: vec![(0, 900)],
            selected: Vec::new(),
            hidden: Vec::new(),
            covered: vec![(0, 400)],
        };
        let preview = read(tmp.path(), &[], &request).unwrap();
        let mut written = Vec::new();
        let mut copy = |my_words: &[MyWordEntry]| {
            copy_checked(
                tmp.path(),
                my_words,
                &request,
                (&preview.text, &preview.stamp),
                |text| {
                    written.push(text.to_string());
                    CopyResultDto {
                        ok: true,
                        message: plain!("Copied."),
                        text: text.into(),
                    }
                },
            )
        };

        let first = copy(&[]);
        let newly_hidden = copy(&[MyWordEntry {
            text: "Liza".into(),
            hidden: true,
        }]);
        review.words[0].text = "Thursday".into();
        review.save(tmp.path()).unwrap();
        let edited_under_cover = copy(&[]);

        assert!(first.ok && !first.changed);
        for refused in [newly_hidden, edited_under_cover] {
            assert!(!refused.ok && refused.changed && refused.text.is_empty());
        }
        assert_eq!(written, std::slice::from_ref(&preview.text));
    }
}
