//! Highlights commands: preview the chosen passages and the guarded copy.

use std::path::Path;

use talaris_core::excerpts::{Excerpts, excerpts};
use talaris_core::my_words::MyWordEntry;
use talaris_core::plain;
use talaris_core::plain::Plain;
use tauri::State;

use crate::clipboard::{self, CopyResultDto};
use crate::commands::{AppState, current_my_words};
use crate::storage::{ensure_safe_jobs_root, resolve_job_dir};
use crate::study::{StudyCopyDto, with_job};

/// What the page asks to have quoted: passages and covered words, by sound.
struct Chosen {
    picked: Vec<(u64, u64)>,
    hidden: Vec<String>,
    covered: Vec<(u64, u64)>,
}

fn read(dir: &Path, my_words: &[MyWordEntry], chosen: &Chosen) -> Result<Excerpts, Plain> {
    excerpts(
        dir,
        my_words,
        &chosen.hidden,
        &chosen.picked,
        &chosen.covered,
    )
    .map_err(Plain::from)
}

/// Reads the passages again and copies them only if they are still what the
/// reader was shown.
fn copy_checked(
    dir: &Path,
    my_words: &[MyWordEntry],
    chosen: &Chosen,
    (shown, stamp): (&str, &str),
    copy: impl FnOnce(&str) -> CopyResultDto,
) -> StudyCopyDto {
    let now = read(dir, my_words, chosen)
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

/// Answers with the text a copy would write and the stamp a copy must name.
#[tauri::command(async)]
pub fn get_excerpts(
    state: State<'_, AppState>,
    job_id: String,
    picked: Vec<(u64, u64)>,
    hidden: Vec<String>,
    covered: Vec<(u64, u64)>,
) -> Result<(String, String), Plain> {
    let jobs = ensure_safe_jobs_root(&state.app_root)?;
    let chosen = Chosen {
        picked,
        hidden,
        covered,
    };
    let made = read(
        &resolve_job_dir(&jobs, &job_id)?,
        &current_my_words(&state),
        &chosen,
    )?;
    Ok((made.text, made.stamp))
}

#[tauri::command(async)]
pub fn copy_excerpts(
    state: State<'_, AppState>,
    job_id: String,
    picked: Vec<(u64, u64)>,
    hidden: Vec<String>,
    covered: Vec<(u64, u64)>,
    shown: (String, String),
) -> Result<StudyCopyDto, Plain> {
    let my_words = current_my_words(&state);
    let chosen = Chosen {
        picked,
        hidden,
        covered,
    };
    with_job(&state, &job_id, |dir| {
        Ok(copy_checked(
            dir,
            &my_words,
            &chosen,
            (&shown.0, &shown.1),
            clipboard::copy_privately,
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use talaris_core::transcript::{Review, Word};

    /// Intent: a preview that no longer matches the saved words copies nothing.
    /// Never touches the live clipboard.
    #[test]
    fn copy_refuses_a_preview_that_no_longer_matches() {
        let tmp = tempfile::tempdir().unwrap();
        let mut review = Review {
            words: vec![Word {
                text: "Friday".into(),
                start_ms: 0,
                end_ms: 400,
                segment: 0,
                speaker: None,
                p: None,
                speaker_source: None,
                speaker_unsure: false,
            }],
            ..Review::default()
        };
        review.save(tmp.path()).unwrap();
        let request = Chosen {
            picked: vec![(0, 400)],
            hidden: Vec::new(),
            covered: Vec::new(),
        };
        let preview = read(tmp.path(), &[], &request).unwrap();
        let mut written = Vec::new();
        let mut copy = || {
            copy_checked(
                tmp.path(),
                &[],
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

        let first = copy();
        review.words[0].text = "Thursday".into();
        review.save(tmp.path()).unwrap();
        let second = copy();

        assert!(first.ok && !first.changed);
        assert!(!second.ok && second.changed && second.text.is_empty());
        assert_eq!(written, std::slice::from_ref(&preview.text));
    }
}
