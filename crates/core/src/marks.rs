//! Live interview bookmarks, key moments, and resume point.

use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::fsutil::{FileLock, read_json, unix_ms, write_json};
use crate::transcript::{MomentKind, PendingMoment, Review, Turn};

pub const MARKS_FILE: &str = "marks.json";
/// Probability cutoff chosen from the real `jfk.whisper-cli.json` fixture:
/// clear English words score 0.597-0.998 (median 0.969 in seg 0, 0.996 in seg 1)
/// with only one comma-merged word at 0.243, so 0.55 with a 3-word run yields
/// zero false positives on clear speech. Recalibrate once noisy Taglish
/// recordings are available.
pub const DEFAULT_UNCLEAR_THRESHOLD: f32 = 0.55;
pub const UNCLEAR_MIN_RUN: usize = 3;
pub const MAX_UNCLEAR_SPOTS: usize = 12;
pub const MARK_LOOKBACK_MS: u64 = 2_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mark {
    /// Position in the recording.
    pub offset_ms: u64,
    pub created_unix_ms: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct MarksFile {
    marks: Vec<Mark>,
}

pub fn load_marks(job_dir: &Path) -> Result<Vec<Mark>> {
    let path = job_dir.join(MARKS_FILE);
    if !path.exists() {
        return Ok(Vec::new());
    }
    Ok(read_json::<MarksFile>(&path)?.marks)
}

/// Adds a mark. A file that cannot be read is left as it is and reported.
pub fn append_mark(job_dir: &Path, offset_ms: u64) -> Result<Mark> {
    let _lock = FileLock::acquire(&job_dir.join("marks.lock"))?;
    let mut marks = load_marks(job_dir)?;
    let mark = Mark {
        offset_ms,
        created_unix_ms: unix_ms(),
    };
    marks.push(mark.clone());
    write_json(&job_dir.join(MARKS_FILE), &MarksFile { marks })?;
    Ok(mark)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyMomentSource {
    Marked,
    Unclear,
}

impl From<MomentKind> for KeyMomentSource {
    fn from(kind: MomentKind) -> Self {
        match kind {
            MomentKind::Marked => Self::Marked,
            MomentKind::Unclear => Self::Unclear,
        }
    }
}

impl From<KeyMomentSource> for MomentKind {
    fn from(source: KeyMomentSource) -> Self {
        match source {
            KeyMomentSource::Marked => Self::Marked,
            KeyMomentSource::Unclear => Self::Unclear,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyMoment {
    pub turn_index: usize,
    pub first_word: usize,
    pub last_word: usize,
    pub time_ms: u64,
    pub source: KeyMomentSource,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeTarget {
    KeyMoment(KeyMoment),
    LastRead(usize),
}

const INAUDIBLE_MARKERS: [&str; 9] = [
    "[inaudible]",
    "[unclear]",
    "[indistinct]",
    "[unintelligible]",
    "(inaudible)",
    "(unclear)",
    "[crosstalk]",
    "[silence]",
    "[blank_audio]",
];

pub fn is_inaudible_word(text: &str) -> bool {
    let lower = text
        .trim_matches(|c: char| matches!(c, ',' | '.' | ';' | ':' | '!' | '?'))
        .to_lowercase();
    INAUDIBLE_MARKERS.contains(&lower.as_str())
}

fn turn_at_ms(turns: &[Turn<'_>], target_ms: u64) -> Option<usize> {
    if turns.is_empty() {
        return None;
    }
    if let Some(idx) = turns
        .iter()
        .position(|t| t.start_ms() <= target_ms && target_ms <= t.end_ms())
    {
        return Some(idx);
    }
    turns
        .iter()
        .rposition(|t| t.start_ms() <= target_ms)
        .or(Some(0))
}

fn unclear_score(turn: &Turn<'_>, threshold: f32) -> Option<(f32, u64)> {
    let mut best: Option<(f32, u64)> = None;
    let mut run_len = 0usize;
    let mut run_min = f32::INFINITY;
    let mut run_start_ms = 0u64;

    for word in turn.words {
        if is_inaudible_word(&word.text) {
            let candidate = (0.0, word.start_ms);
            best = Some(match best {
                Some(cur) if cur.0 <= candidate.0 => cur,
                _ => candidate,
            });
        }
        if let Some(p) = word.p
            && p < threshold
        {
            if run_len == 0 {
                run_start_ms = word.start_ms;
                run_min = p;
            } else {
                run_min = run_min.min(p);
            }
            run_len += 1;
            if run_len >= UNCLEAR_MIN_RUN {
                let candidate = (run_min, run_start_ms);
                best = Some(match best {
                    Some(cur) if cur.0 <= candidate.0 => cur,
                    _ => candidate,
                });
            }
        } else {
            run_len = 0;
            run_min = f32::INFINITY;
        }
    }
    best
}

/// Persists key moments into `review.pending_moments` so an unlocked unclear
/// spot survives word edits that clear token probabilities.
pub fn sync_pending_moments(review: &mut Review, marks: &[Mark], threshold: f32) {
    let fresh = compute_key_moments(review, marks, threshold);
    for moment in fresh {
        let already = review.pending_moments.iter().any(|pm| {
            pm.first <= moment.last_word && pm.last >= moment.first_word
        });
        if !already {
            review.pending_moments.push(PendingMoment {
                first: moment.first_word,
                last: moment.last_word,
                time_ms: moment.time_ms,
                source: moment.source.into(),
            });
        }
    }
    review.pending_moments.sort_by_key(|pm| (pm.time_ms, pm.first));
}

fn compute_key_moments(review: &Review, marks: &[Mark], threshold: f32) -> Vec<KeyMoment> {
    let turns = review.turns();
    if turns.is_empty() {
        return Vec::new();
    }
    let mut moments = Vec::new();
    let mut marked_turns = BTreeSet::new();

    for mark in marks {
        let target_ms = mark.offset_ms.saturating_sub(MARK_LOOKBACK_MS);
        if let Some(turn_index) = turn_at_ms(&turns, target_ms) {
            let turn = &turns[turn_index];
            marked_turns.insert(turn_index);
            moments.push(KeyMoment {
                turn_index,
                first_word: turn.first,
                last_word: turn.first + turn.words.len() - 1,
                time_ms: mark.offset_ms,
                source: KeyMomentSource::Marked,
            });
        }
    }

    let mut unclear: Vec<(f32, KeyMoment)> = turns
        .iter()
        .enumerate()
        .filter(|(idx, _)| !marked_turns.contains(idx))
        .filter_map(|(turn_index, turn)| {
            let (score, time_ms) = unclear_score(turn, threshold)?;
            Some((
                score,
                KeyMoment {
                    turn_index,
                    first_word: turn.first,
                    last_word: turn.first + turn.words.len() - 1,
                    time_ms,
                    source: KeyMomentSource::Unclear,
                },
            ))
        })
        .collect();
    unclear.sort_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then_with(|| a.1.time_ms.cmp(&b.1.time_ms))
    });
    for (_, moment) in unclear.into_iter().take(MAX_UNCLEAR_SPOTS) {
        moments.push(moment);
    }

    moments.sort_by(|a, b| {
        a.time_ms
            .cmp(&b.time_ms)
            .then_with(|| a.turn_index.cmp(&b.turn_index))
    });
    moments
}

/// Returns live marks (2 s lookback), unclear spots (up to 12 lowest-first),
/// and any persisted `review.pending_moments` still unlocked.
pub fn key_moments(review: &Review, marks: &[Mark], threshold: f32) -> Vec<KeyMoment> {
    let mut moments = compute_key_moments(review, marks, threshold);
    let turns = review.turns();
    for pm in &review.pending_moments {
        let already = moments
            .iter()
            .any(|m| m.first_word <= pm.last && m.last_word >= pm.first);
        if !already {
            let turn_index = turns
                .iter()
                .position(|t| {
                    let t_last = t.first + t.words.len().saturating_sub(1);
                    t.first <= pm.last && t_last >= pm.first
                })
                .unwrap_or(0);
            moments.push(KeyMoment {
                turn_index,
                first_word: pm.first,
                last_word: pm.last,
                time_ms: pm.time_ms,
                source: pm.source.into(),
            });
        }
    }
    moments.sort_by(|a, b| {
        a.time_ms
            .cmp(&b.time_ms)
            .then_with(|| a.turn_index.cmp(&b.turn_index))
    });
    moments
}

/// First key moment not yet covered by a locked quote; else `last_word` or
/// the persisted `review.last_word`.
pub fn resume_point(
    review: &Review,
    moments: &[KeyMoment],
    last_word: Option<usize>,
) -> Option<ResumeTarget> {
    for moment in moments {
        let locked = review.highlights.iter().any(|hl| {
            hl.checked && hl.first <= moment.first_word && hl.last >= moment.last_word
        });
        if !locked {
            return Some(ResumeTarget::KeyMoment(moment.clone()));
        }
    }
    last_word.or(review.last_word).map(ResumeTarget::LastRead)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::parse_whisper_json;
    use crate::manifest::plan_chunks;
    use crate::transcript::{Word, merge_chunks};

    fn make_word(text: &str, start_ms: u64, end_ms: u64, segment: u32, p: Option<f32>) -> Word {
        Word {
            text: text.into(),
            start_ms,
            end_ms,
            segment,
            speaker: Some(format!("S{segment}")),
            p,
        }
    }

    /// Intent: marks use 2s lookback onto the distinct spoken turn, unclear spots
    /// cap at 12 lowest-first including [inaudible], persisted moments survive
    /// edits that clear p, and resume requires full coverage of the moment.
    #[test]
    fn key_moments_distinguish_turns_persist_across_edits_and_require_full_lock() {
        let mut words = Vec::new();
        for seg in 0u32..14 {
            let base = u64::from(seg) * 5_000;
            let p = 0.1 + f32::from(seg as u8) * 0.03;
            for i in 0..3u64 {
                words.push(make_word(
                    "mumble",
                    base + i * 300,
                    base + i * 300 + 200,
                    seg,
                    Some(p),
                ));
            }
        }
        words.push(make_word("[inaudible]", 80_000, 80_500, 14, Some(0.95)));
        let mut review = Review {
            words,
            highlights: Vec::new(),
            fixes: Vec::new(),
            next_highlight_id: 1,
            last_word: Some(9),
            pending_moments: Vec::new(),
        };
        // Turn 1 speaks at 5000..5800ms; mark pressed at 7500ms looks back 2s to 5500ms (turn 1).
        let marks = vec![Mark {
            offset_ms: 7_500,
            created_unix_ms: 1,
        }];
        sync_pending_moments(&mut review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        let moments = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);

        let marked: Vec<_> = moments
            .iter()
            .filter(|m| m.source == KeyMomentSource::Marked)
            .collect();
        let unclear_count = moments
            .iter()
            .filter(|m| m.source == KeyMomentSource::Unclear)
            .count();
        assert_eq!(marked.len(), 1);
        assert_eq!(marked[0].turn_index, 1);
        assert_eq!(unclear_count, 12);
        assert!(moments.iter().any(|m| m.turn_index == 14));

        // Locking only one word of the first moment does NOT satisfy resume_point.
        let partial = review
            .add_highlight(moments[0].first_word, moments[0].first_word)
            .unwrap();
        review.set_checked(partial, true).unwrap();
        assert_eq!(
            resume_point(&review, &moments, None),
            Some(ResumeTarget::KeyMoment(moments[0].clone()))
        );

        // Fixing one low-p word clears p, but persisted pending_moments keeps the moment.
        let target = moments.iter().find(|m| m.turn_index == 0).unwrap();
        review
            .replace_words(target.first_word, target.last_word, "clear mumble mumble")
            .unwrap();
        let after_fix = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        assert!(after_fix.iter().any(|m| m.turn_index == 0));

        // Locking every moment falls back to persisted review.last_word.
        for m in &after_fix {
            let idx = review.add_highlight(m.first_word, m.last_word).unwrap();
            review.set_checked(idx, true).unwrap();
        }
        assert_eq!(
            resume_point(&review, &after_fix, None),
            Some(ResumeTarget::LastRead(9))
        );
    }

    /// Intent: calibrated default threshold (0.55) produces zero false unclear
    /// spots on the real clear-speech JFK fixture, while detecting genuine low-p runs.
    #[test]
    fn calibrated_threshold_avoids_false_positives_on_real_jfk_fixture() {
        let segments =
            parse_whisper_json(include_bytes!("../tests/fixtures/jfk.whisper-cli.json")).unwrap();
        let chunk = plan_chunks(11_000)[0];
        let review = Review {
            words: merge_chunks(&[(chunk, segments)]).words,
            highlights: Vec::new(),
            fixes: Vec::new(),
            next_highlight_id: 1,
            last_word: None,
            pending_moments: Vec::new(),
        };
        assert!(review.words.iter().any(|w| w.p.is_some()));
        assert!(key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD).is_empty());
    }
}
