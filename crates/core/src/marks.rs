//! Live interview bookmarks, key moments, and resume point.

use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::checking::is_covered;
use crate::error::Result;
use crate::fsutil::{FileLock, read_json, unix_ms, write_json};
use crate::transcript::{MomentKind, Review, Turn};

pub use crate::transcript::MomentKind as KeyMomentSource;

pub const MARKS_FILE: &str = "marks.json";
/// Probability cutoff chosen from the real `jfk.whisper-cli.json` fixture:
/// clear English words score 0.597-0.998 (median 0.969 in seg 0, 0.996 in seg 1)
/// with only one comma-merged word at 0.243, so 0.55 with a 3-word run yields
/// zero false positives on clear speech. This checks false positives only;
/// recalibrate detection against real noisy Taglish recordings when available.
pub const DEFAULT_UNCLEAR_THRESHOLD: f32 = 0.55;
pub const UNCLEAR_MIN_RUN: usize = 3;
pub const MAX_UNCLEAR_SPOTS: usize = 12;
pub const MARK_LOOKBACK_MS: u64 = 2_000;

#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "MarkDto"))]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyMoment {
    pub turn_index: usize,
    pub first_word: usize,
    pub last_word: usize,
    pub time_ms: u64,
    pub source: MomentKind,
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

/// Returns `(score, time_ms, rel_first, rel_last)` for the worst complete
/// contiguous unclear run or `[inaudible]`-like marker inside `turn`.
fn unclear_span(turn: &Turn<'_>, threshold: f32) -> Option<(f32, u64, usize, usize)> {
    let mut best: Option<(f32, u64, usize, usize)> = None;
    let mut run_len = 0usize;
    let mut run_min = f32::INFINITY;
    let mut run_start = 0usize;
    let mut run_start_ms = 0u64;

    let mut consider = |score: f32, time_ms: u64, first: usize, last: usize| {
        let candidate = (score, time_ms, first, last);
        best = Some(match best {
            Some(cur) if cur.0 <= candidate.0 => cur,
            _ => candidate,
        });
    };

    for (idx, word) in turn.words.iter().enumerate() {
        if is_inaudible_word(&word.text) {
            consider(0.0, word.start_ms, idx, idx);
        }
        if let Some(p) = word.p
            && p < threshold
        {
            if run_len == 0 {
                run_start = idx;
                run_start_ms = word.start_ms;
                run_min = p;
            } else {
                run_min = run_min.min(p);
            }
            run_len += 1;
        } else {
            if run_len >= UNCLEAR_MIN_RUN {
                consider(run_min, run_start_ms, run_start, idx - 1);
            }
            run_len = 0;
            run_min = f32::INFINITY;
        }
    }
    if run_len >= UNCLEAR_MIN_RUN {
        consider(run_min, run_start_ms, run_start, turn.words.len() - 1);
    }
    best
}

/// Reconciles live marks (2 s lookback) and unclear candidates in one pass,
/// enforcing at most one moment per turn and at most 12 unclear spots total.
pub fn key_moments(review: &Review, marks: &[Mark], threshold: f32) -> Vec<KeyMoment> {
    let turns = review.turns();
    if turns.is_empty() {
        return Vec::new();
    }
    let mut moments = Vec::new();
    let mut used_turns = BTreeSet::new();
    let mut unclear_count = 0usize;

    // Live marks always win their turn.
    for mark in marks {
        let target_ms = mark.offset_ms.saturating_sub(MARK_LOOKBACK_MS);
        if let Some(turn_index) = turn_at_ms(&turns, target_ms) {
            let turn = &turns[turn_index];
            used_turns.insert(turn_index);
            moments.push(KeyMoment {
                turn_index,
                first_word: turn.first,
                last_word: turn.first + turn.words.len() - 1,
                time_ms: mark.offset_ms,
                source: MomentKind::Marked,
            });
        }
    }

    // Prefer lowest confidence (`[inaudible]` scores 0.0), then longest span,
    // before enforcing limits.
    let mut unclear_candidates: Vec<(f32, usize, KeyMoment)> = Vec::new();
    for (turn_index, turn) in turns.iter().enumerate() {
        if used_turns.contains(&turn_index) {
            continue;
        }
        if let Some((score, time_ms, rel_first, rel_last)) = unclear_span(turn, threshold) {
            unclear_candidates.push((
                score,
                rel_last - rel_first + 1,
                KeyMoment {
                    turn_index,
                    first_word: turn.first + rel_first,
                    last_word: turn.first + rel_last,
                    time_ms,
                    source: MomentKind::Unclear,
                },
            ));
        }
    }
    unclear_candidates.sort_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.time_ms.cmp(&b.2.time_ms))
    });
    for (_, _, moment) in unclear_candidates {
        if unclear_count >= MAX_UNCLEAR_SPOTS {
            break;
        }
        if used_turns.insert(moment.turn_index) {
            unclear_count += 1;
            moments.push(moment);
        }
    }

    moments.sort_by(|a, b| {
        a.time_ms
            .cmp(&b.time_ms)
            .then_with(|| a.turn_index.cmp(&b.turn_index))
    });
    moments
}

/// First key moment not yet covered by a locked quote or a check; else `last_word` or
/// the persisted `review.last_word`.
pub fn resume_point(
    review: &Review,
    moments: &[KeyMoment],
    last_word: Option<usize>,
) -> Option<ResumeTarget> {
    let settled = review.settled_ranges();
    for moment in moments {
        if !is_covered(&settled, moment.first_word, moment.last_word) {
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
            speaker_source: None,
            speaker_unsure: false,
        }
    }

    /// Intent: 2s lookback moves a mark from turn 2 back to turn 1, unclear spots
    /// cap at 12 lowest-first including [inaudible], a corrected spot leaves the
    /// list, and partial locking does not advance resume_point, also after reload.
    #[test]
    fn key_moments_lookback_cap_reload_and_exact_span() {
        let mut words = Vec::new();
        for seg in 0u32..14 {
            let base = u64::from(seg) * 2_000;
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
        // Turn 1 speaks 2000..2800ms; turn 2 speaks 4000..4800ms.
        // Mark pressed at 4200ms hits turn 2 without lookback, turn 1 with 2s lookback.
        words.push(make_word("[inaudible]", 40_000, 40_500, 14, Some(0.95)));
        let mut review = Review {
            words,
            highlights: Vec::new(),
            fixes: Vec::new(),
            next_highlight_id: 1,
            last_word: Some(9),
            ..Review::default()
        };
        let marks = vec![Mark {
            offset_ms: 4_200,
            created_unix_ms: 1,
        }];
        let moments = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);

        let marked: Vec<_> = moments
            .iter()
            .filter(|m| m.source == MomentKind::Marked)
            .collect();
        let unclear_count = moments
            .iter()
            .filter(|m| m.source == MomentKind::Unclear)
            .count();
        assert_eq!(marked.len(), 1);
        assert_eq!(marked[0].turn_index, 1);
        assert_eq!(unclear_count, 12);
        assert!(moments.iter().any(|m| m.turn_index == 14));

        // Correcting a spot clears p, so it leaves and the next candidate fills the cap.
        let target = moments.iter().find(|m| m.turn_index == 0).unwrap();
        review
            .replace_words(target.first_word, target.last_word, "clear mumble mumble")
            .unwrap();
        let after_fix = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        assert!(!after_fix.iter().any(|m| m.turn_index == 0));
        assert_eq!(
            after_fix
                .iter()
                .filter(|m| m.source == MomentKind::Unclear)
                .count(),
            12
        );

        // Locking only one word of the first moment does NOT satisfy resume_point.
        let partial = review
            .add_highlight(after_fix[0].first_word, after_fix[0].first_word)
            .unwrap();
        review
            .mark_heard(
                review.highlights[partial].first,
                review.highlights[partial].last,
            )
            .unwrap();
        review.set_checked(partial, true).unwrap();
        assert_eq!(
            resume_point(&review, &after_fix, None),
            Some(ResumeTarget::KeyMoment(after_fix[0].clone()))
        );

        let dir = tempfile::tempdir().unwrap();
        review.save(dir.path()).unwrap();
        let mut reloaded = Review::load(dir.path()).unwrap();
        assert_eq!(reloaded.last_word, Some(9));
        let reloaded_moments = key_moments(&reloaded, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            resume_point(&reloaded, &reloaded_moments, None),
            Some(ResumeTarget::KeyMoment(after_fix[0].clone()))
        );

        for m in &reloaded_moments {
            let idx = reloaded.add_highlight(m.first_word, m.last_word).unwrap();
            reloaded
                .mark_heard(
                    reloaded.highlights[idx].first,
                    reloaded.highlights[idx].last,
                )
                .unwrap();
            reloaded.set_checked(idx, true).unwrap();
        }
        assert_eq!(
            resume_point(&reloaded, &reloaded_moments, None),
            Some(ResumeTarget::LastRead(9))
        );
    }

    /// Intent: a complete 4-word unclear run (0.1, 0.2, 0.3, 0.4) inside a longer
    /// turn uses all 4 word bounds, so locking only the first 3 words does not
    /// advance resume_point.
    #[test]
    fn unclear_run_inside_longer_turn_uses_full_run_bounds() {
        let words = vec![
            make_word("clear", 0, 200, 0, Some(0.95)),
            make_word("one", 300, 500, 0, Some(0.10)),
            make_word("two", 600, 800, 0, Some(0.20)),
            make_word("three", 900, 1100, 0, Some(0.30)),
            make_word("four", 1200, 1400, 0, Some(0.40)),
            make_word("end", 1500, 1700, 0, Some(0.95)),
        ];
        let mut review = Review {
            words,
            ..Review::default()
        };
        let moments = key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(moments.len(), 1);
        assert_eq!((moments[0].first_word, moments[0].last_word), (1, 4));
        let partial = review.add_highlight(1, 3).unwrap();
        review
            .mark_heard(
                review.highlights[partial].first,
                review.highlights[partial].last,
            )
            .unwrap();
        review.set_checked(partial, true).unwrap();
        assert_eq!(
            resume_point(&review, &moments, Some(5)),
            Some(ResumeTarget::KeyMoment(moments[0].clone()))
        );
        let full = review.add_highlight(1, 4).unwrap();
        review
            .mark_heard(review.highlights[full].first, review.highlights[full].last)
            .unwrap();
        review.set_checked(full, true).unwrap();
        assert_eq!(
            resume_point(&review, &moments, Some(5)),
            Some(ResumeTarget::LastRead(5))
        );

        // Clear neighbors must stay outside the restored bounds so locking 1..=4
        // advances Continue after whole, partial, or retyped replacements.
        let base_words = review.words.clone();
        for (start, end, edits) in [
            (0, 5, &["[inaudible]"][..]),
            (0, 5, &["fixed"][..]),
            (0, 5, &["fixed", "changed"][..]),
            (0, 2, &["fixed"][..]),
        ] {
            let mut r = Review {
                words: base_words.clone(),
                ..Review::default()
            };
            let mut fx = r.replace_words(start, end, edits[0]).unwrap();
            for next in &edits[1..] {
                fx = r.replace_words(start, start, next).unwrap();
            }
            r.undo_fix(fx[0]).unwrap();
            let restored = key_moments(&r, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert_eq!(restored.len(), 1);
            assert_eq!((restored[0].first_word, restored[0].last_word), (1, 4));
            let lock = r.add_highlight(1, 4).unwrap();
            r.mark_heard(r.highlights[lock].first, r.highlights[lock].last)
                .unwrap();
            r.set_checked(lock, true).unwrap();
            let ms = key_moments(&r, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert_eq!(
                resume_point(&r, &ms, Some(5)),
                Some(ResumeTarget::LastRead(5))
            );
        }
    }

    /// Intent: DEFAULT_UNCLEAR_THRESHOLD (0.55) produces zero false positives
    /// on the real clear-speech JFK fixture and detects the genuine unclear run
    /// from unedited whisper-cli.exe output on a degraded copy of jfk.wav
    /// (official b5907 binary, verified ggml-tiny.bin model).
    #[test]
    fn calibrated_threshold_avoids_false_positives_on_real_jfk_fixture() {
        let segments =
            parse_whisper_json(include_bytes!("../tests/fixtures/jfk.whisper-cli.json")).unwrap();
        let chunk = plan_chunks(11_000)[0];
        let review = Review {
            words: merge_chunks(&[(chunk, segments)]).words,
            ..Review::default()
        };
        assert!(review.words.iter().any(|w| w.p.is_some()));
        assert!(key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD).is_empty());

        let pos_segments = parse_whisper_json(include_bytes!(
            "../tests/fixtures/jfk-degraded.whisper-cli.json"
        ))
        .unwrap();
        let pos_review = Review {
            words: merge_chunks(&[(chunk, pos_segments)]).words,
            ..Review::default()
        };
        let detected = key_moments(&pos_review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].source, MomentKind::Unclear);
        assert_eq!((detected[0].first_word, detected[0].last_word), (4, 7));
        let span_words: Vec<&str> = pos_review.words
            [detected[0].first_word..=detected[0].last_word]
            .iter()
            .map(|w| w.text.as_str())
            .collect();
        assert_eq!(span_words, vec!["men,", "have", "not", "what"]);
    }
}
