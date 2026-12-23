//! Live interview bookmarks, key moments, and resume point.

use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::fsutil::{FileLock, read_json, unix_ms, write_json};
use crate::transcript::{MomentKind, PendingMoment, Review, Turn};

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

/// Reconciles live marks (2 s lookback), persisted `pending_moments`, and
/// unclear candidates in one pass, enforcing at most one moment per turn and
/// at most 12 unclear spots total.
pub fn key_moments(review: &Review, marks: &[Mark], threshold: f32) -> Vec<KeyMoment> {
    reconcile_key_moments(review, marks, threshold)
        .into_iter()
        .map(|(m, _)| m)
        .collect()
}

fn reconcile_key_moments(
    review: &Review,
    marks: &[Mark],
    threshold: f32,
) -> Vec<(KeyMoment, Option<f32>)> {
    let turns = review.turns();
    if turns.is_empty() {
        return Vec::new();
    }
    let mut moments: Vec<(KeyMoment, Option<f32>)> = Vec::new();
    let mut used_turns = BTreeSet::new();
    let mut unclear_count = 0usize;

    // Live marks always win their turn.
    for mark in marks {
        let target_ms = mark.offset_ms.saturating_sub(MARK_LOOKBACK_MS);
        if let Some(turn_index) = turn_at_ms(&turns, target_ms) {
            let turn = &turns[turn_index];
            used_turns.insert(turn_index);
            moments.push((
                KeyMoment {
                    turn_index,
                    first_word: turn.first,
                    last_word: turn.first + turn.words.len() - 1,
                    time_ms: mark.offset_ms,
                    source: MomentKind::Marked,
                },
                None,
            ));
        }
    }

    // Reconcile persisted unclear spans and fresh complete runs together (live
    // marks always come from `marks.json`), scoring `[inaudible]` as 0.0 and
    // preferring lowest confidence, then longest span, before enforcing limits.
    let mut unclear_candidates: Vec<(f32, usize, KeyMoment, Option<f32>)> = Vec::new();
    for (turn_index, turn) in turns.iter().enumerate() {
        if used_turns.contains(&turn_index) {
            continue;
        }
        if let Some((score, time_ms, rel_first, rel_last)) = unclear_span(turn, threshold) {
            let saved_score = if score.is_finite() { Some(score) } else { None };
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
                saved_score,
            ));
        }
    }
    for pm in &review.pending_moments {
        if pm.source == MomentKind::Marked {
            continue;
        }
        for (turn_index, turn) in turns.iter().enumerate() {
            let turn_last = turn.first + turn.words.len().saturating_sub(1);
            if turn.first > pm.last || turn_last < pm.first || used_turns.contains(&turn_index) {
                continue;
            }
            let first_word = pm.first.max(turn.first);
            let last_word = pm.last.min(turn_last);
            if first_word > last_word {
                continue;
            }
            let time_ms = review
                .words
                .get(first_word)
                .map_or(pm.time_ms, |w| w.start_ms);
            let current_score = review.words[first_word..=last_word]
                .iter()
                .map(|w| {
                    if is_inaudible_word(&w.text) {
                        0.0
                    } else {
                        w.p.unwrap_or(f32::INFINITY)
                    }
                })
                .fold(f32::INFINITY, f32::min);
            let locked = review
                .highlights
                .iter()
                .any(|hl| hl.checked && hl.first <= first_word && hl.last >= last_word);
            // Keep the saved original confidence score separately from current
            // ranking until Lock covers the whole passage, so replacing every
            // word does not evict it and an interim [inaudible] does not overwrite it.
            let rank_score = if locked {
                current_score
            } else {
                current_score.min(pm.score.unwrap_or(f32::INFINITY))
            };
            let saved_score = if locked { None } else { pm.score };
            // Reconcile identical spans in place so a saved original wins before
            // Lock and a fresh duplicate cannot restore retired priority after Lock.
            if let Some(existing) = unclear_candidates.iter_mut().find(|(_, _, m, _)| {
                m.turn_index == turn_index && m.first_word == first_word && m.last_word == last_word
            }) {
                existing.0 = existing.0.min(rank_score);
                existing.3 = saved_score;
            } else {
                unclear_candidates.push((
                    rank_score,
                    last_word - first_word + 1,
                    KeyMoment {
                        turn_index,
                        first_word,
                        last_word,
                        time_ms,
                        source: MomentKind::Unclear,
                    },
                    saved_score,
                ));
            }
        }
    }
    unclear_candidates.sort_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.time_ms.cmp(&b.2.time_ms))
    });
    for (_, _, moment, saved_score) in unclear_candidates {
        if unclear_count >= MAX_UNCLEAR_SPOTS {
            break;
        }
        if used_turns.insert(moment.turn_index) {
            unclear_count += 1;
            moments.push((moment, saved_score));
        }
    }

    moments.sort_by(|a, b| {
        a.0.time_ms
            .cmp(&b.0.time_ms)
            .then_with(|| a.0.turn_index.cmp(&b.0.turn_index))
    });
    moments
}

/// Persists reconciled unclear moments into `review.pending_moments`.
/// Live marks are always derived from `marks.json`.
pub fn sync_pending_moments(review: &mut Review, marks: &[Mark], threshold: f32) {
    let reconciled = reconcile_key_moments(review, marks, threshold);
    review.pending_moments = reconciled
        .into_iter()
        .filter(|(m, _)| m.source == MomentKind::Unclear)
        .map(|(m, score)| PendingMoment {
            first: m.first_word,
            last: m.last_word,
            time_ms: m.time_ms,
            source: m.source,
            score,
        })
        .collect();
}

/// First key moment not yet covered by a locked quote; else `last_word` or
/// the persisted `review.last_word`.
pub fn resume_point(
    review: &Review,
    moments: &[KeyMoment],
    last_word: Option<usize>,
) -> Option<ResumeTarget> {
    for moment in moments {
        let locked = review
            .highlights
            .iter()
            .any(|hl| hl.checked && hl.first <= moment.first_word && hl.last >= moment.last_word);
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

    /// Intent: 2s lookback moves a mark from turn 2 back to turn 1, unclear spots
    /// cap at 12 lowest-first including [inaudible], persisted moments keep the cap
    /// across edits and reloads, and partial locking does not advance resume_point.
    #[test]
    fn key_moments_lookback_cap_persistence_and_exact_span() {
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
            pending_moments: Vec::new(),
        };
        let marks = vec![Mark {
            offset_ms: 4_200,
            created_unix_ms: 1,
        }];
        sync_pending_moments(&mut review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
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

        // Fixing one low-p word clears p; reconciled pending_moments stays at 12 unclear.
        let target = moments.iter().find(|m| m.turn_index == 0).unwrap();
        review
            .replace_words(target.first_word, target.last_word, "clear mumble mumble")
            .unwrap();
        let after_fix = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        assert!(after_fix.iter().any(|m| m.turn_index == 0));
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
        review.set_checked(partial, true).unwrap();
        assert_eq!(
            resume_point(&review, &after_fix, None),
            Some(ResumeTarget::KeyMoment(after_fix[0].clone()))
        );

        // Save and reload preserves last_word, pending_moments, and Continue selection.
        let dir = tempfile::tempdir().unwrap();
        review.save(dir.path()).unwrap();
        let mut reloaded = Review::load(dir.path()).unwrap();
        assert_eq!(reloaded.last_word, Some(9));
        assert_eq!(reloaded.pending_moments.len(), review.pending_moments.len());
        let reloaded_moments = key_moments(&reloaded, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            resume_point(&reloaded, &reloaded_moments, None),
            Some(ResumeTarget::KeyMoment(after_fix[0].clone()))
        );

        // Locking every moment on the reloaded review falls back to persisted last_word.
        for m in &reloaded_moments {
            let idx = reloaded.add_highlight(m.first_word, m.last_word).unwrap();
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
        review.set_checked(partial, true).unwrap();
        assert_eq!(
            resume_point(&review, &moments, Some(5)),
            Some(ResumeTarget::KeyMoment(moments[0].clone()))
        );
        let full = review.add_highlight(1, 4).unwrap();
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
            sync_pending_moments(&mut r, &[], DEFAULT_UNCLEAR_THRESHOLD);
            let mut fx = r.replace_words(start, end, edits[0]).unwrap();
            sync_pending_moments(&mut r, &[], DEFAULT_UNCLEAR_THRESHOLD);
            for next in &edits[1..] {
                fx = r.replace_words(start, start, next).unwrap();
                sync_pending_moments(&mut r, &[], DEFAULT_UNCLEAR_THRESHOLD);
            }
            r.undo_fix(fx[0]).unwrap();
            sync_pending_moments(&mut r, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert_eq!(r.pending_moments.len(), 1);
            assert_eq!(
                (r.pending_moments[0].first, r.pending_moments[0].last),
                (1, 4)
            );
            let lock = r.add_highlight(1, 4).unwrap();
            r.set_checked(lock, true).unwrap();
            let ms = key_moments(&r, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert_eq!(
                resume_point(&r, &ms, Some(5)),
                Some(ResumeTarget::LastRead(5))
            );
        }
    }

    /// Intent: splitting a pending 4-word unclear spot across two speakers keeps
    /// both halves reachable in key_moments.
    #[test]
    fn splitting_pending_unclear_spot_keeps_both_halves() {
        let mut review = Review {
            words: vec![
                make_word("one", 0, 200, 0, Some(0.2)),
                make_word("two", 300, 500, 0, Some(0.2)),
                make_word("three", 600, 800, 0, Some(0.2)),
                make_word("four", 900, 1100, 0, Some(0.2)),
            ],
            ..Review::default()
        };
        review.assign_speaker(0, 3, Some("S1")).unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 1);
        review.assign_speaker(2, 3, Some("S2")).unwrap();
        let split = key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(split.len(), 2);
        assert_eq!((split[0].first_word, split[0].last_word), (0, 1));
        assert_eq!(split[0].time_ms, 0);
        assert_eq!((split[1].first_word, split[1].last_word), (2, 3));
        assert_eq!(split[1].time_ms, 600);

        // Sync both halves, then merge speakers back: the reunited 4-word run wins.
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        review.assign_speaker(0, 3, Some("S1")).unwrap();
        let merged = key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(merged.len(), 1);
        assert_eq!((merged[0].first_word, merged[0].last_word), (0, 3));
    }

    /// Intent: DEFAULT_UNCLEAR_THRESHOLD (0.55) produces zero false positives
    /// on the real clear-speech JFK fixture, while detecting a low-probability
    /// 3-token run parsed from the same Whisper-CLI JSON format (note: repo
    /// ships no real unclear-audio fixture, so positive detection uses a
    /// perturbed copy of the permitted JFK JSON).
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

        let mut json: serde_json::Value =
            serde_json::from_slice(include_bytes!("../tests/fixtures/jfk.whisper-cli.json"))
                .unwrap();
        let mut lowered = 0usize;
        if let Some(tokens) = json["transcription"][0]["tokens"].as_array_mut() {
            for tok in tokens {
                let txt = tok["text"].as_str().unwrap_or("");
                if !txt.starts_with('[') && txt.trim().chars().any(|c| c.is_alphanumeric()) {
                    tok["p"] = serde_json::json!(0.20);
                    lowered += 1;
                    if lowered == 4 {
                        break;
                    }
                }
            }
        }
        assert_eq!(lowered, 4);
        let pos_bytes = serde_json::to_vec(&json).unwrap();
        let pos_segments = parse_whisper_json(&pos_bytes).unwrap();
        let pos_review = Review {
            words: merge_chunks(&[(chunk, pos_segments)]).words,
            ..Review::default()
        };
        let detected = key_moments(&pos_review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].source, MomentKind::Unclear);
    }

    /// Intent: replacing every word of a pending unclear moment keeps its saved
    /// original confidence score until Lock so 12 fresh candidates cannot evict it.
    #[test]
    fn fully_corrected_pending_moment_keeps_original_score_until_lock() {
        let mut words = vec![
            make_word("mumble", 0, 200, 0, Some(0.05)),
            make_word("blur", 200, 400, 0, Some(0.10)),
            make_word("fade", 400, 600, 0, Some(0.15)),
        ];
        for t in 1..=12 {
            let base = t as u64 * 2000;
            words.push(make_word("a", base, base + 200, t, Some(0.30)));
            words.push(make_word("b", base + 200, base + 400, t, Some(0.30)));
            words.push(make_word("c", base + 400, base + 600, t, Some(0.30)));
        }
        let mut review = Review {
            words,
            ..Review::default()
        };
        for t in 0..=12 {
            let spk = if t % 2 == 0 { "S1" } else { "S2" };
            review.assign_speaker(t * 3, t * 3 + 2, Some(spk)).unwrap();
        }
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert_eq!(review.pending_moments[0].score, Some(0.05));

        // Interim [inaudible] ranks at 0.0 without overwriting saved 0.05.
        review.replace_words(0, 2, "[inaudible] words now").unwrap();
        assert!(review.words[0..=2].iter().all(|w| w.p.is_none()));
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert_eq!(review.pending_moments[0].score, Some(0.05));

        // Single-word [inaudible] creates an identical fresh candidate tying on
        // score 0.0, length 1 and time; saved original 0.05 must still win.
        review.replace_words(0, 2, "[inaudible]").unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments[0].score, Some(0.05));
        review.replace_words(0, 0, "clear").unwrap();
        assert!(review.words[0].p.is_none());
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert_eq!(review.pending_moments[0].score, Some(0.05));
        assert_eq!(
            (
                review.pending_moments[0].first,
                review.pending_moments[0].last
            ),
            (0, 0)
        );

        let moments = key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert!(matches!(
            resume_point(&review, &moments, None),
            Some(ResumeTarget::KeyMoment(m)) if m.first_word == 0 && m.last_word == 0
        ));

        // Once Lock covers the whole corrected passage, its old priority drops
        // so turn 12 takes its place and Continue advances to turn 1.
        let hl = review.add_highlight(0, 0).unwrap();
        review.set_checked(hl, true).unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert!(!review.pending_moments.iter().any(|pm| pm.first == 0));
        assert!(review.pending_moments.iter().any(|pm| pm.first == 34));
        let after_lock = key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert!(matches!(
            resume_point(&review, &after_lock, None),
            Some(ResumeTarget::KeyMoment(m)) if m.first_word == 1 && m.last_word == 3
        ));
    }

    /// Intent: undoing a deleted unclear passage leaves an adjacent speaker's
    /// pending moment separate so neither passage loses its own score.
    #[test]
    fn restored_pending_fragment_does_not_merge_across_speakers() {
        let mut words = vec![
            make_word("lead", 0, 100, 0, Some(0.95)),
            make_word("mumble", 100, 250, 0, Some(0.05)),
            make_word("blur", 250, 400, 0, Some(0.10)),
            make_word("fade", 400, 550, 0, Some(0.15)),
        ];
        for t in 1..=12 {
            let base = t as u64 * 2000;
            words.push(make_word("a", base, base + 200, t, Some(0.30)));
            words.push(make_word("b", base + 200, base + 400, t, Some(0.30)));
            words.push(make_word("c", base + 400, base + 600, t, Some(0.30)));
        }
        let mut review = Review {
            words,
            ..Review::default()
        };
        review.assign_speaker(0, 3, Some("S1")).unwrap();
        for t in 1..=12 {
            let spk = if t % 2 == 0 { "S1" } else { "S2" };
            let start = 4 + (t - 1) * 3;
            review.assign_speaker(start, start + 2, Some(spk)).unwrap();
        }
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert_eq!(review.pending_moments[0].score, Some(0.05));
        assert_eq!(review.pending_moments[1].score, Some(0.30));

        let del = review.replace_words(0, 3, "lead").unwrap();
        review.undo_fix(del[0]).unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert_eq!(
            (
                review.pending_moments[0].first,
                review.pending_moments[0].last,
                review.pending_moments[0].score
            ),
            (1, 3, Some(0.05))
        );
        assert_eq!(
            (
                review.pending_moments[1].first,
                review.pending_moments[1].last,
                review.pending_moments[1].score
            ),
            (4, 6, Some(0.30))
        );

        review.replace_words(1, 3, "clear").unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert_eq!(review.pending_moments[0].first, 1);
        assert_eq!(review.pending_moments[0].score, Some(0.05));

        // Prepending [inaudible] displaces the unlocked 0.05 correction in sync;
        // undoing that insertion must restore word 1 with its original score.
        let ins = review
            .replace_words(0, 1, "[inaudible] lead clear")
            .unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments[0].first, 0);
        review.undo_fix(ins[0]).unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments.len(), 12);
        assert_eq!(
            (
                review.pending_moments[0].first,
                review.pending_moments[0].last,
                review.pending_moments[0].score
            ),
            (1, 1, Some(0.05))
        );
        let moments = key_moments(&review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert!(matches!(
            resume_point(&review, &moments, None),
            Some(ResumeTarget::KeyMoment(m)) if m.first_word == 1 && m.last_word == 1
        ));

        // Removing the prepended marker with replace_words instead of undo_fix
        // must also restore the displaced 0.05 correction.
        review
            .replace_words(0, 1, "[inaudible] lead clear")
            .unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments[0].first, 0);
        review.replace_words(0, 2, "lead clear").unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            (
                review.pending_moments[0].first,
                review.pending_moments[0].last,
                review.pending_moments[0].score
            ),
            (1, 1, Some(0.05))
        );
    }

    /// Intent: appending [inaudible] before a speaker boundary saves speaker one's
    /// displaced correction (not speaker two's), and inserting ordinary text never
    /// revives a separately deleted marker on a clear word.
    #[test]
    fn appended_marker_and_ordinary_insert_respect_turn_and_deletion() {
        let mut words = vec![
            make_word("mumble", 0, 150, 0, Some(0.05)),
            make_word("blur", 150, 300, 0, Some(0.10)),
            make_word("fade", 300, 450, 0, Some(0.15)),
            make_word("lead", 450, 600, 0, Some(0.95)),
        ];
        for t in 1..=12 {
            let base = t as u64 * 2000;
            words.push(make_word("a", base, base + 200, t, Some(0.30)));
            words.push(make_word("b", base + 200, base + 400, t, Some(0.30)));
            words.push(make_word("c", base + 400, base + 600, t, Some(0.30)));
        }
        let mut review = Review {
            words,
            ..Review::default()
        };
        review.assign_speaker(0, 3, Some("S1")).unwrap();
        for t in 1..=12 {
            let spk = if t % 2 == 0 { "S1" } else { "S2" };
            let start = 4 + (t - 1) * 3;
            review.assign_speaker(start, start + 2, Some(spk)).unwrap();
        }
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        review.replace_words(0, 2, "clear").unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments[0].score, Some(0.05));

        let app = review
            .replace_words(0, 1, "clear lead [inaudible]")
            .unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments[0].first, 2);
        review.undo_fix(app[0]).unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            (
                review.pending_moments[0].first,
                review.pending_moments[0].last,
                review.pending_moments[0].score
            ),
            (0, 0, Some(0.05))
        );

        // Replacing "lead" with a temporary marker and undoing it must discard
        // the marker's zero score and restore word 0 at its original 0.05 score,
        // even when the marker is retyped before Undo.
        let rep = review.replace_words(0, 1, "clear [inaudible]").unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(review.pending_moments[0].first, 1);
        review.undo_fix(rep[0]).unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            (
                review.pending_moments[0].first,
                review.pending_moments[0].last,
                review.pending_moments[0].score
            ),
            (0, 0, Some(0.05))
        );

        review.replace_words(0, 1, "clear [inaudible]").unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        let retyped = review.replace_words(0, 1, "clear [unclear]").unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        review.undo_fix(retyped[0]).unwrap();
        sync_pending_moments(&mut review, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            (
                review.pending_moments[0].first,
                review.pending_moments[0].last,
                review.pending_moments[0].score
            ),
            (0, 0, Some(0.05))
        );

        // Ordinary insertion must not snapshot and revive a separately deleted marker.
        let mut plain_rev = Review {
            words: vec![
                make_word("A", 0, 200, 0, Some(0.95)),
                make_word("[inaudible]", 200, 400, 0, Some(0.95)),
                make_word("B", 400, 600, 0, Some(0.95)),
            ],
            last_word: Some(2),
            ..Review::default()
        };
        sync_pending_moments(&mut plain_rev, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(plain_rev.pending_moments.len(), 1);
        let ins_x = plain_rev.replace_words(0, 2, "X A [inaudible] B").unwrap();
        plain_rev.replace_words(1, 3, "A B").unwrap();
        plain_rev.undo_fix(ins_x[0]).unwrap();
        sync_pending_moments(&mut plain_rev, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert!(plain_rev.pending_moments.is_empty());
        let pm = key_moments(&plain_rev, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            resume_point(&plain_rev, &pm, None),
            Some(ResumeTarget::LastRead(1))
        );

        // Two independent marker insertions undone in creation order (and reverse)
        // must both discard their saved targets and fall back to last_read.
        for creation_order in [true, false] {
            let mut two = Review {
                words: vec![
                    make_word("A", 0, 200, 0, Some(0.95)),
                    make_word("B", 200, 400, 0, Some(0.95)),
                ],
                last_word: Some(1),
                ..Review::default()
            };
            let first_ins = two.replace_words(0, 1, "A [inaudible] B").unwrap();
            sync_pending_moments(&mut two, &[], DEFAULT_UNCLEAR_THRESHOLD);
            let second_ins = two
                .replace_words(0, 2, "[inaudible] A [inaudible] B")
                .unwrap();
            sync_pending_moments(&mut two, &[], DEFAULT_UNCLEAR_THRESHOLD);
            if creation_order {
                two.undo_fix(first_ins[0]).unwrap();
                two.undo_fix(0).unwrap();
            } else {
                two.undo_fix(second_ins[0]).unwrap();
                two.undo_fix(first_ins[0]).unwrap();
            }
            sync_pending_moments(&mut two, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert!(two.pending_moments.is_empty());
            let moments = key_moments(&two, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert_eq!(
                resume_point(&two, &moments, None),
                Some(ResumeTarget::LastRead(1))
            );
        }

        // Two independent marker replacements undone in either order must not
        // revive the temporary marker's zero score on clear speech.
        for b_first in [true, false] {
            let mut two_rep = Review {
                words: vec![
                    make_word("A", 0, 200, 0, Some(0.95)),
                    make_word("B", 200, 400, 0, Some(0.95)),
                ],
                last_word: Some(1),
                ..Review::default()
            };
            let fix_b = two_rep.replace_words(0, 1, "A [inaudible]").unwrap();
            sync_pending_moments(&mut two_rep, &[], DEFAULT_UNCLEAR_THRESHOLD);
            let fix_a = two_rep
                .replace_words(0, 1, "[unclear] [inaudible]")
                .unwrap();
            sync_pending_moments(&mut two_rep, &[], DEFAULT_UNCLEAR_THRESHOLD);
            if b_first {
                two_rep.undo_fix(fix_b[0]).unwrap();
                two_rep.undo_fix(fix_a[0].saturating_sub(1)).unwrap();
            } else {
                two_rep.undo_fix(fix_a[0]).unwrap();
                two_rep.undo_fix(fix_b[0]).unwrap();
            }
            sync_pending_moments(&mut two_rep, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert!(two_rep.pending_moments.is_empty());
            let moments = key_moments(&two_rep, &[], DEFAULT_UNCLEAR_THRESHOLD);
            assert_eq!(
                resume_point(&two_rep, &moments, None),
                Some(ResumeTarget::LastRead(1))
            );
        }

        // An isolated p == 0.0 word (without a 3-word run or marker) does not
        // qualify originally, so replacing it with [inaudible] and undoing must
        // discard the temporary zero and fall back to last_read.
        let mut lone_zero = Review {
            words: vec![
                make_word("A", 0, 200, 0, Some(0.95)),
                make_word("B", 200, 400, 0, Some(0.0)),
            ],
            last_word: Some(1),
            ..Review::default()
        };
        let fix_lz = lone_zero.replace_words(0, 1, "A [inaudible]").unwrap();
        sync_pending_moments(&mut lone_zero, &[], DEFAULT_UNCLEAR_THRESHOLD);
        lone_zero.undo_fix(fix_lz[0]).unwrap();
        sync_pending_moments(&mut lone_zero, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert!(lone_zero.pending_moments.is_empty());
        let lz_moments = key_moments(&lone_zero, &[], DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            resume_point(&lone_zero, &lz_moments, None),
            Some(ResumeTarget::LastRead(1))
        );
    }
}
