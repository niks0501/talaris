//! Live interview bookmarks. A mark is only ever added.

use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::fsutil::{FileLock, read_json, unix_ms, write_json};
use crate::transcript::{Review, Turn};

pub const MARKS_FILE: &str = "marks.json";
/// Starting probability cutoff for unclear words; calibrate from real recordings.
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
    // Two shortcut presses may race; each must keep the other's mark.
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

/// Finds the turn being spoken at `target_ms`, or the closest preceding turn.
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

/// Returns the lowest probability score for an unclear turn, or `None` if clear.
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

/// Combines live marks (2 s lookback) and up to 12 lowest-confidence unclear
/// spots (at most one per turn), sorted chronologically.
pub fn key_moments(review: &Review, marks: &[Mark], threshold: f32) -> Vec<KeyMoment> {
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

/// First key moment without an overlapping locked quote; else the last read word.
pub fn resume_point(
    review: &Review,
    moments: &[KeyMoment],
    last_word: Option<usize>,
) -> Option<ResumeTarget> {
    for moment in moments {
        let locked = review.highlights.iter().any(|hl| {
            hl.checked && hl.first <= moment.last_word && hl.last >= moment.first_word
        });
        if !locked {
            return Some(ResumeTarget::KeyMoment(moment.clone()));
        }
    }
    last_word.map(ResumeTarget::LastRead)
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
            speaker: Some("1".into()),
            p,
        }
    }

    /// Intent: unclear spots detect 3+ low-p words or [inaudible], cap at one per
    /// turn and 12 total lowest-first, marks look back 2s, and resume picks the
    /// first unlocked moment before falling back to last read.
    #[test]
    fn key_moments_combine_marks_and_unclear_spots_and_resume_picks_first_unlocked() {
        let mut words = Vec::new();
        // 14 turns with low probability runs; turn 0 is also marked.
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
            // Break speaker so turns stay separate.
            for w in words.iter_mut().rev().take(3) {
                w.speaker = Some(format!("S{seg}"));
            }
        }
        // Add one clear turn with [inaudible].
        words.push(Word {
            text: "[inaudible]".into(),
            start_ms: 80_000,
            end_ms: 80_500,
            segment: 14,
            speaker: Some("S14".into()),
            p: Some(0.95),
        });
        let mut review = Review {
            words,
            highlights: Vec::new(),
            fixes: Vec::new(),
        };
        let marks = vec![Mark {
            offset_ms: 2_500,
            created_unix_ms: 1,
        }];
        let moments = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        let marked_count = moments
            .iter()
            .filter(|m| m.source == KeyMomentSource::Marked)
            .count();
        let unclear_count = moments
            .iter()
            .filter(|m| m.source == KeyMomentSource::Unclear)
            .count();
        assert_eq!(marked_count, 1);
        assert_eq!(unclear_count, MAX_UNCLEAR_SPOTS);
        assert_eq!(moments[0].source, KeyMomentSource::Marked);
        assert_eq!(moments[0].turn_index, 0);
        // [inaudible] has score 0.0 so it must be selected among the 12 lowest.
        assert!(moments.iter().any(|m| m.turn_index == 14));

        // Resume starts at the first key moment.
        assert_eq!(
            resume_point(&review, &moments, Some(9)),
            Some(ResumeTarget::KeyMoment(moments[0].clone()))
        );
        // Locking all key moments falls back to last_word.
        for m in &moments {
            let idx = review.add_highlight(m.first_word, m.last_word).unwrap();
            review.set_checked(idx, true).unwrap();
        }
        assert_eq!(
            resume_point(&review, &moments, Some(9)),
            Some(ResumeTarget::LastRead(9))
        );
    }

    /// Intent: real whisper-cli JSON fixture probabilities flow into unclear detection.
    #[test]
    fn unclear_spots_read_from_real_engine_fixture() {
        let segments =
            parse_whisper_json(include_bytes!("../tests/fixtures/jfk.whisper-cli.json")).unwrap();
        let chunk = plan_chunks(11_000)[0];
        let review = Review {
            words: merge_chunks(&[(chunk, segments)]).words,
            highlights: Vec::new(),
            fixes: Vec::new(),
        };
        assert!(review.words.iter().any(|w| w.p.is_some()));
        // With threshold 1.0, every turn with 3+ words becomes an unclear spot.
        let high = key_moments(&review, &[], 1.0);
        assert!(!high.is_empty());
        assert!(high.iter().all(|m| m.source == KeyMomentSource::Unclear));
    }
}
