//! Second listen (TALA-28 part 4): re-listen to key moments with the more
//! accurate model in quiet mode, compare both texts word by word, keep proof
//! in `second_listen.json`, and change nothing until the student chooses by ear.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::fsutil::{read_json, write_json};
use crate::marks::{Mark, key_moments};
use crate::transcript::{MomentKind, Review};

pub const SECOND_LISTEN_FILE: &str = "second_listen.json";
/// Maximum duration of a single second-listen window (28 seconds).
pub const MAX_WINDOW_MS: u64 = 28_000;
/// Padding added before and after each key moment before merging.
pub const WINDOW_AIR_MS: u64 = 1_000;
/// If more than half the words in a window differ, show both lines whole.
pub const WHOLE_LINE_DIFF_RATIO: f32 = 0.5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SecondListenWindowStatus {
    #[default]
    Pending,
    Running,
    Done,
    Skipped,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecondListenOutcome {
    Agree,
    Diff,
    WholeLineDiff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SecondListenDecision {
    #[default]
    None,
    First,
    Second,
}

/// Proof metadata recorded for each listen inside `second_listen.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListenProof {
    pub model_file: String,
    pub model_sha256: String,
    pub language: String,
    pub threads: usize,
    pub quiet_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WordDiff {
    pub first_text: String,
    pub second_text: String,
    pub same: bool,
    pub first_word_index: Option<usize>,
    /// A difference that a later edit settled, set only by `SecondListenWindow::against`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub answered: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SecondListenWindow {
    pub id: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub turn_indices: Vec<usize>,
    pub has_live_mark: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_score: Option<f32>,
    pub first_word: usize,
    pub last_word: usize,
    #[serde(default)]
    pub status: SecondListenWindowStatus,
    pub first_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second_text: Option<String>,
    #[serde(default)]
    pub diffs: Vec<WordDiff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<SecondListenOutcome>,
    #[serde(default)]
    pub decision: SecondListenDecision,
    #[serde(default)]
    pub heard_first: bool,
    #[serde(default)]
    pub heard_second: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct SecondListenState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_proof: Option<ListenProof>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second_proof: Option<ListenProof>,
    #[serde(default)]
    pub windows: Vec<SecondListenWindow>,
}

impl SecondListenWindow {
    /// The window as the transcript reads now, for showing and for choosing.
    /// Edits move word indices, so the words are found by the window's sound.
    /// A difference whose first reading is no longer there has been answered
    /// by that edit, and is marked the same so no choice writes over it.
    pub fn against(&self, review: &Review) -> Self {
        let mut now = self.clone();
        let heard: Vec<String> = self
            .first_text
            .split_whitespace()
            .map(normalize_token)
            .collect();
        let region: Vec<usize> = (0..review.words.len())
            .filter(|&i| {
                let w = &review.words[i];
                w.end_ms > self.start_ms && w.start_ms < self.end_ms
            })
            .collect();
        let at = locate(&heard, &region, review, self.first_word);
        let (Some(&from), Some(&to)) =
            (at.iter().flatten().next(), at.iter().flatten().next_back())
        else {
            for diff in &mut now.diffs {
                diff.answered = !diff.same;
                diff.same = true;
            }
            return now;
        };
        let untouched = at.iter().all(Option::is_some) && to - from + 1 == heard.len();

        let mut token = 0;
        let mut after: Option<usize> = None;
        let mut replaced: Vec<(usize, &str)> = Vec::new();
        let mut inserted: Vec<(Option<usize>, &str)> = Vec::new();
        for (diff, read) in now.diffs.iter_mut().zip(&self.diffs) {
            if read.first_text.is_empty() {
                // A word only the second listen heard is answered once it is there.
                let next = review.words.get(after.map_or(from, |i| i + 1));
                diff.answered = next.is_some_and(|w| {
                    normalize_token(&w.text) == normalize_token(&read.second_text)
                });
                diff.same |= diff.answered;
                if !diff.same {
                    inserted.push((after, &read.second_text));
                }
                continue;
            }
            let found = at.get(token).copied().flatten();
            token += 1;
            // An edited word stands after the last one still found, which keeps
            // its answer on the line it was given on.
            diff.first_word_index = found.or(Some(after.map_or(from, |i| (i + 1).min(to))));
            after = found.or(after);
            match found {
                Some(i) if !read.same => replaced.push((i, &read.second_text)),
                Some(_) => {}
                None => {
                    diff.answered = !read.same;
                    diff.same = true;
                }
            }
        }

        now.first_word = from;
        now.last_word = to;
        now.turn_indices = review
            .turns()
            .iter()
            .enumerate()
            .filter(|(_, t)| t.first <= to && t.first + t.words.len() > from)
            .map(|(i, _)| i)
            .collect();
        if !untouched {
            let added = |anchor: Option<usize>| {
                inserted
                    .iter()
                    .filter(move |(a, _)| *a == anchor)
                    .map(|(_, text)| *text)
            };
            let mut merged: Vec<&str> = added(None).collect();
            for (i, word) in review.words.iter().enumerate().take(to + 1).skip(from) {
                match replaced.iter().find(|(at, _)| *at == i) {
                    Some((_, text)) => merged.extend(text.split_whitespace()),
                    None => merged.push(&word.text),
                }
                merged.extend(added(Some(i)));
            }
            now.first_text = crate::transcript::join(&review.words[from..=to]);
            now.second_text = self.second_text.as_ref().map(|_| merged.join(" "));
        }
        now
    }
}

/// Where each word of the first listen stands now: an unbroken run where one is
/// left, else the longest matching sequence.
fn locate(said: &[String], region: &[usize], review: &Review, near: usize) -> Vec<Option<usize>> {
    let here: Vec<String> = region
        .iter()
        .map(|&i| normalize_token(&review.words[i].text))
        .collect();
    let (n, m) = (said.len(), here.len());
    if n > 0 && n <= m {
        let run = (0..=m - n)
            .filter(|&s| here[s..s + n] == said[..])
            .min_by_key(|&s| region[s].abs_diff(near));
        if let Some(s) = run {
            return region[s..s + n].iter().map(|&i| Some(i)).collect();
        }
    }
    let mut common = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            common[i][j] = if said[i] == here[j] {
                common[i + 1][j + 1] + 1
            } else {
                common[i + 1][j].max(common[i][j + 1])
            };
        }
    }
    let mut at = vec![None; n];
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if said[i] == here[j] {
            at[i] = Some(region[j]);
            i += 1;
            j += 1;
        } else if common[i + 1][j] >= common[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    at
}

/// Normalizes a token for comparison by lowercasing and stripping surrounding
/// commas, periods, and other punctuation.
pub fn normalize_token(word: &str) -> String {
    word.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '-')
        .to_lowercase()
}

/// Splits text into normalized non-empty tokens for word-by-word comparison.
pub fn normalize_for_compare(text: &str) -> Vec<String> {
    text.split_whitespace()
        .map(normalize_token)
        .filter(|w| !w.is_empty())
        .collect()
}

/// Groups key moments from `marks::key_moments` into windows of at most 28 s
/// with 1 s of air on each side, merging nearby moments.
/// Orders live marks first (earliest first), then unclear spots lowest score first.
pub fn group_and_order_windows(
    review: &Review,
    marks: &[Mark],
    threshold: f32,
    duration_ms: u64,
) -> Vec<SecondListenWindow> {
    let moments = key_moments(review, marks, threshold);
    if moments.is_empty() || review.words.is_empty() {
        return Vec::new();
    }

    struct Draft {
        start_ms: u64,
        end_ms: u64,
        turn_indices: Vec<usize>,
        has_live_mark: bool,
        min_score: Option<f32>,
        first_word: usize,
        last_word: usize,
    }

    let mut drafts: Vec<Draft> = Vec::new();
    for m in moments {
        let last_word = m.last_word.min(review.words.len() - 1);
        let first_word = m.first_word.min(last_word);
        let raw_start = review.words[first_word].start_ms;
        let raw_end = review.words[last_word].end_ms.max(raw_start);
        let padded_start = raw_start.saturating_sub(WINDOW_AIR_MS);
        let raw_padded_end = raw_end.saturating_add(WINDOW_AIR_MS);
        let padded_end = if duration_ms > 0 {
            raw_padded_end.min(duration_ms).max(padded_start)
        } else {
            raw_padded_end
        };
        let capped_end = padded_end.min(padded_start.saturating_add(MAX_WINDOW_MS));
        let score = if m.source == MomentKind::Unclear {
            review.words[first_word..=last_word]
                .iter()
                .filter_map(|w| w.p)
                .fold(None::<f32>, |acc, p| Some(acc.map_or(p, |cur| cur.min(p))))
        } else {
            None
        };

        // Merge into an existing draft when the combined span fits in MAX_WINDOW_MS.
        if let Some(existing) = drafts.iter_mut().find(|d| {
            let new_start = d.start_ms.min(padded_start);
            let new_end = d.end_ms.max(capped_end);
            new_end.saturating_sub(new_start) <= MAX_WINDOW_MS
        }) {
            existing.start_ms = existing.start_ms.min(padded_start);
            existing.end_ms = existing.end_ms.max(capped_end);
            if !existing.turn_indices.contains(&m.turn_index) {
                existing.turn_indices.push(m.turn_index);
            }
            existing.has_live_mark |= m.source == MomentKind::Marked;
            existing.min_score = match (existing.min_score, score) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (Some(a), None) => Some(a),
                (None, b) => b,
            };
            existing.first_word = existing.first_word.min(first_word);
            existing.last_word = existing.last_word.max(last_word);
        } else {
            drafts.push(Draft {
                start_ms: padded_start,
                end_ms: capped_end,
                turn_indices: vec![m.turn_index],
                has_live_mark: m.source == MomentKind::Marked,
                min_score: score,
                first_word,
                last_word,
            });
        }
    }

    // Order: live marks first (earliest first), then unclear spots lowest score first.
    drafts.sort_by(|a, b| {
        b.has_live_mark
            .cmp(&a.has_live_mark)
            .then_with(|| {
                if !a.has_live_mark {
                    let sa = a.min_score.unwrap_or(f32::INFINITY);
                    let sb = b.min_score.unwrap_or(f32::INFINITY);
                    sa.total_cmp(&sb)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| a.start_ms.cmp(&b.start_ms))
    });

    drafts
        .into_iter()
        .enumerate()
        .map(|(id, d)| {
            let mut turn_indices = d.turn_indices;
            turn_indices.sort_unstable();
            let first_text = review.words[d.first_word..=d.last_word]
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            SecondListenWindow {
                id,
                start_ms: d.start_ms,
                end_ms: d.end_ms,
                turn_indices,
                has_live_mark: d.has_live_mark,
                min_score: d.min_score,
                first_word: d.first_word,
                last_word: d.last_word,
                status: SecondListenWindowStatus::Pending,
                first_text,
                second_text: None,
                diffs: Vec::new(),
                outcome: None,
                decision: SecondListenDecision::None,
                heard_first: false,
                heard_second: false,
                error: None,
            }
        })
        .collect()
}

/// Aligns first and second texts word by word after removing case, commas, and stops.
pub fn compare_texts(
    first_text: &str,
    second_text: &str,
    first_word_offset: usize,
) -> (SecondListenOutcome, Vec<WordDiff>) {
    let raw_a: Vec<&str> = first_text.split_whitespace().collect();
    let raw_b: Vec<&str> = second_text.split_whitespace().collect();
    let norm_a: Vec<String> = raw_a.iter().map(|w| normalize_token(w)).collect();
    let norm_b: Vec<String> = raw_b.iter().map(|w| normalize_token(w)).collect();

    let n = norm_a.len();
    let m = norm_b.len();
    if n == 0 && m == 0 {
        return (SecondListenOutcome::Agree, Vec::new());
    }

    // Standard Levenshtein DP matrix.
    let mut dp = vec![vec![0usize; m + 1]; n + 1];
    for (i, row) in dp.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in dp[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=n {
        for j in 1..=m {
            let cost = usize::from(norm_a[i - 1] != norm_b[j - 1]);
            dp[i][j] = (dp[i - 1][j] + 1)
                .min(dp[i][j - 1] + 1)
                .min(dp[i - 1][j - 1] + cost);
        }
    }

    let mut diffs = Vec::new();
    let mut i = n;
    let mut j = m;
    let mut diff_count = 0usize;
    while i > 0 || j > 0 {
        if i > 0 && j > 0 {
            let same = norm_a[i - 1] == norm_b[j - 1];
            let cost = usize::from(!same);
            if dp[i][j] == dp[i - 1][j - 1] + cost {
                if !same {
                    diff_count += 1;
                }
                diffs.push(WordDiff {
                    first_text: raw_a[i - 1].to_string(),
                    second_text: raw_b[j - 1].to_string(),
                    same,
                    first_word_index: Some(first_word_offset + i - 1),
                    answered: false,
                });
                i -= 1;
                j -= 1;
                continue;
            }
        }
        if i > 0 && dp[i][j] == dp[i - 1][j] + 1 {
            diff_count += 1;
            diffs.push(WordDiff {
                first_text: raw_a[i - 1].to_string(),
                second_text: String::new(),
                same: false,
                first_word_index: Some(first_word_offset + i - 1),
                answered: false,
            });
            i -= 1;
        } else {
            diff_count += 1;
            diffs.push(WordDiff {
                first_text: String::new(),
                second_text: raw_b[j - 1].to_string(),
                same: false,
                first_word_index: None,
                answered: false,
            });
            j -= 1;
        }
    }
    diffs.reverse();

    let denom = n.max(m).max(1) as f32;
    let outcome = if diff_count == 0 {
        SecondListenOutcome::Agree
    } else if (diff_count as f32) / denom > WHOLE_LINE_DIFF_RATIO {
        SecondListenOutcome::WholeLineDiff
    } else {
        SecondListenOutcome::Diff
    };
    (outcome, diffs)
}

/// Records the result of the second listen for a window and computes its diff.
pub fn record_window_result(
    state: &mut SecondListenState,
    window_id: usize,
    second_text: &str,
) -> Result<SecondListenOutcome> {
    let win = state
        .windows
        .iter_mut()
        .find(|w| w.id == window_id)
        .ok_or_else(|| Error::Invalid(format!("second listen window {window_id} not found")))?;
    let trimmed = second_text.trim().to_string();
    let (outcome, diffs) = compare_texts(&win.first_text, &trimmed, win.first_word);
    win.second_text = Some(trimmed);
    win.diffs = diffs;
    win.outcome = Some(outcome);
    win.status = SecondListenWindowStatus::Done;
    win.error = None;
    Ok(outcome)
}

/// Returns the next window ID to process after a start or restart, skipping
/// already finished or skipped windows.
pub fn next_pending_window(state: &SecondListenState) -> Option<usize> {
    state
        .windows
        .iter()
        .find(|w| {
            matches!(
                w.status,
                SecondListenWindowStatus::Pending | SecondListenWindowStatus::Running
            )
        })
        .map(|w| w.id)
}

/// Applies the student's choice for a window.
/// - Requires that the chosen side was heard first (`heard_first` or `heard_second`).
/// - Choosing `First` leaves the transcript untouched and keeps the first text.
/// - Choosing `Second` writes it over the words still as first heard (see
///   `SecondListenWindow::against`) through `Review::replace_words`, keeps the first text in
///   `Fix::was` (preserving word times on unchanged words), and clears `heard` on
///   any overlapping highlight so the student hears again before locking.
pub fn apply_second_listen_choice(
    review: &mut Review,
    state: &mut SecondListenState,
    window_id: usize,
    choice: SecondListenDecision,
) -> Result<Vec<usize>> {
    let win = state
        .windows
        .iter_mut()
        .find(|w| w.id == window_id)
        .ok_or_else(|| Error::Invalid(format!("second listen window {window_id} not found")))?;
    match choice {
        SecondListenDecision::None => Err(Error::Invalid("choose first or second listen".into())),
        SecondListenDecision::First => {
            if !win.heard_first {
                return Err(Error::Invalid(
                    "hear the first listen before choosing it".into(),
                ));
            }
            win.decision = SecondListenDecision::First;
            Ok(Vec::new())
        }
        SecondListenDecision::Second => {
            if !win.heard_second {
                return Err(Error::Invalid(
                    "hear the second listen before choosing it".into(),
                ));
            }
            let now = win.against(review);
            let second_text = now
                .second_text
                .clone()
                .ok_or_else(|| Error::Invalid("second listen text is not ready yet".into()))?;
            if second_text.trim().is_empty() {
                return Err(Error::Invalid("second listen text is empty".into()));
            }
            let added_fixes = if now.diffs.iter().all(|d| d.same) {
                Vec::new()
            } else {
                review.replace_words(now.first_word, now.last_word, &second_text)?
            };
            // Require hearing again before Lock on any overlapping quote.
            for hl in &mut review.highlights {
                if hl.first <= now.last_word && hl.last >= now.first_word {
                    hl.heard = false;
                }
            }
            win.decision = SecondListenDecision::Second;
            Ok(added_fixes)
        }
    }
}

pub fn load_second_listen(job_dir: &Path) -> Result<Option<SecondListenState>> {
    let path = job_dir.join(SECOND_LISTEN_FILE);
    if !path.exists() {
        return Ok(None);
    }
    read_json(&path).map(Some)
}

pub fn save_second_listen(job_dir: &Path, state: &SecondListenState) -> Result<()> {
    write_json(&job_dir.join(SECOND_LISTEN_FILE), state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::marks::DEFAULT_UNCLEAR_THRESHOLD;
    use crate::transcript::{Highlight, Word};

    fn w(text: &str, start_ms: u64, end_ms: u64, seg: u32, p: Option<f32>) -> Word {
        Word {
            text: text.into(),
            start_ms,
            end_ms,
            segment: seg,
            speaker: Some(format!("S{}", seg % 2)),
            speaker_source: None,
            speaker_unsure: false,
            p,
        }
    }

    /// Intent: a second listen's choice covers only what the student has not
    /// answered, wherever edits have since moved its words.
    #[test]
    fn a_choice_follows_moved_words_and_keeps_earlier_answers() {
        let text = ["Kasi", "sobrang", "mahal", "ng", "pamasahe", "doon"];
        let mut review = Review {
            words: text
                .iter()
                .zip(0..)
                .map(|(t, i)| w(t, 2_000 + i * 500, 2_400 + i * 500, 0, None))
                .collect(),
            ..Review::default()
        };
        let mut window = SecondListenWindow {
            id: 0,
            start_ms: 1_000,
            end_ms: 6_000,
            turn_indices: vec![0],
            has_live_mark: false,
            min_score: None,
            first_word: 0,
            last_word: 5,
            status: SecondListenWindowStatus::Done,
            first_text: text.join(" "),
            second_text: Some("Kasi sobrang mura ng pamasahe dito".into()),
            diffs: Vec::new(),
            outcome: None,
            decision: SecondListenDecision::None,
            heard_first: true,
            heard_second: true,
            error: None,
        };
        window.diffs = compare_texts(&window.first_text, "Kasi sobrang mura ng pamasahe dito", 0).1;

        // A word typed in front moves every index; one disagreement is told.
        review.replace_words(0, 0, "Ay Kasi").unwrap();
        review.replace_words(3, 3, "[unclear]").unwrap();
        let now = window.against(&review);
        assert_eq!((now.first_word, now.last_word), (1, 6));
        let waiting: Vec<_> = now
            .diffs
            .iter()
            .filter(|d| !d.same)
            .map(|d| (d.first_word_index, d.second_text.as_str()))
            .collect();
        assert_eq!(waiting, [(Some(6), "dito")]);

        let mut state = SecondListenState {
            windows: vec![window],
            ..SecondListenState::default()
        };
        apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second)
            .unwrap();
        assert_eq!(
            crate::transcript::join(&review.words),
            "Ay Kasi sobrang [unclear] ng pamasahe dito"
        );
    }

    /// Intent: TALA-28 part 4 grouping merges nearby key moments into windows
    /// <= 28s with 1s air, and separates moments farther apart.
    #[test]
    fn groups_nearby_moments_within_28s_with_air() {
        let words = vec![
            w("one", 5_000, 5_500, 0, Some(0.2)),
            w("two", 5_500, 6_000, 0, Some(0.2)),
            w("three", 6_000, 6_500, 0, Some(0.2)),
            // 10s later -> merges into same 28s window
            w("four", 15_000, 15_500, 1, Some(0.3)),
            w("five", 15_500, 16_000, 1, Some(0.3)),
            w("six", 16_000, 16_500, 1, Some(0.3)),
            // 60s later -> separate window
            w("seven", 65_000, 65_500, 2, Some(0.1)),
            w("eight", 65_500, 66_000, 2, Some(0.1)),
            w("nine", 66_000, 66_500, 2, Some(0.1)),
        ];
        let review = Review {
            words,
            ..Review::default()
        };
        let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 90_000);
        assert_eq!(windows.len(), 2);
        // Lowest unclear score (0.1) is ordered first.
        assert_eq!(windows[0].start_ms, 64_000);
        assert_eq!(windows[0].end_ms, 67_500);
        assert_eq!(windows[1].start_ms, 4_000);
        assert_eq!(windows[1].end_ms, 17_500);
        assert_eq!(windows[1].turn_indices, vec![0, 1]);
        assert!(windows[1].end_ms - windows[1].start_ms <= MAX_WINDOW_MS);
    }

    /// Intent: TALA-28 part 4 order puts live marks first, then unclear spots
    /// ordered lowest score first.
    #[test]
    fn orders_live_marks_before_unclear_lowest_first() {
        let words = vec![
            // Turn 0: unclear score 0.4
            w("a", 2_000, 2_500, 0, Some(0.4)),
            w("b", 2_500, 3_000, 0, Some(0.4)),
            w("c", 3_000, 3_500, 0, Some(0.4)),
            // Turn 1: unclear score 0.1 (far away)
            w("d", 40_000, 40_500, 1, Some(0.1)),
            w("e", 40_500, 41_000, 1, Some(0.1)),
            w("f", 41_000, 41_500, 1, Some(0.1)),
            // Turn 2: live mark (clear words, latest in time)
            w("g", 80_000, 80_500, 2, Some(0.95)),
            w("h", 80_500, 81_000, 2, Some(0.95)),
        ];
        let review = Review {
            words,
            ..Review::default()
        };
        let marks = vec![Mark {
            offset_ms: 82_000,
            created_unix_ms: 1,
        }];
        let windows = group_and_order_windows(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD, 120_000);
        assert_eq!(windows.len(), 3);
        assert!(windows[0].has_live_mark);
        assert_eq!(windows[0].turn_indices, vec![2]);
        assert_eq!(windows[1].turn_indices, vec![1]);
        assert_eq!(windows[2].turn_indices, vec![0]);
    }

    /// Intent: TALA-28 part 4 restart resumes at the next pending or interrupted
    /// running window without repeating finished windows.
    #[test]
    fn restart_persists_state_and_resumes_next_pending_window() {
        let dir = tempfile::tempdir().unwrap();
        let review = Review {
            words: vec![
                w("a", 2_000, 2_500, 0, Some(0.2)),
                w("b", 2_500, 3_000, 0, Some(0.2)),
                w("c", 3_000, 3_500, 0, Some(0.2)),
                w("d", 50_000, 50_500, 1, Some(0.3)),
                w("e", 50_500, 51_000, 1, Some(0.3)),
                w("f", 51_000, 51_500, 1, Some(0.3)),
            ],
            ..Review::default()
        };
        let mut state = SecondListenState {
            enabled: true,
            windows: group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 90_000),
            ..SecondListenState::default()
        };
        record_window_result(&mut state, 0, "a b c").unwrap();
        state.windows[1].status = SecondListenWindowStatus::Running;
        save_second_listen(dir.path(), &state).unwrap();

        let reloaded = load_second_listen(dir.path()).unwrap().unwrap();
        assert_eq!(reloaded.windows[0].status, SecondListenWindowStatus::Done);
        assert_eq!(next_pending_window(&reloaded), Some(1));
    }

    /// Intent: TALA-28 part 4 comparison ignores case/commas/stops, flags a
    /// single-word diff, and switches to WholeLineDiff above 50%.
    #[test]
    fn comparison_detects_agree_diff_and_whole_line_diff() {
        let (agree, _) = compare_texts("Hello, world.", "hello world", 0);
        assert_eq!(agree, SecondListenOutcome::Agree);

        let (diff, items) = compare_texts(
            "Minsan nakakapagod kasi inuuna ko yung orders",
            "Minsan nakaka-guilty kasi inuuna ko yung orders",
            10,
        );
        assert_eq!(diff, SecondListenOutcome::Diff);
        let changed: Vec<_> = items.iter().filter(|d| !d.same).collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].first_text, "nakakapagod");
        assert_eq!(changed[0].second_text, "nakaka-guilty");
        assert_eq!(changed[0].first_word_index, Some(11));

        let (whole, _) = compare_texts("one two three four", "alpha beta gamma four", 0);
        assert_eq!(whole, SecondListenOutcome::WholeLineDiff);
    }

    /// Intent: TALA-28 part 4 choice keeps first text, requires hearing first,
    /// preserves unchanged word times, and clears `heard` on overlapping quotes.
    #[test]
    fn choice_requires_hearing_keeps_word_times_and_clears_quote_heard() {
        let mut review = Review {
            words: vec![
                w("Minsan", 1_000, 1_400, 0, Some(0.9)),
                w("nakakapagod", 1_400, 2_000, 0, Some(0.3)),
                w("kasi", 2_000, 2_300, 0, Some(0.9)),
                w("orders", 2_300, 2_800, 0, Some(0.9)),
            ],
            highlights: vec![Highlight {
                id: "q1".into(),
                first: 0,
                last: 3,
                checked: false,
                heard: true,
                ..Highlight::default()
            }],
            ..Review::default()
        };
        let mut state = SecondListenState {
            enabled: true,
            windows: vec![SecondListenWindow {
                id: 0,
                start_ms: 0,
                end_ms: 3_800,
                turn_indices: vec![0],
                has_live_mark: true,
                min_score: Some(0.3),
                first_word: 0,
                last_word: 3,
                status: SecondListenWindowStatus::Pending,
                first_text: "Minsan nakakapagod kasi orders".into(),
                second_text: None,
                diffs: Vec::new(),
                outcome: None,
                decision: SecondListenDecision::None,
                heard_first: false,
                heard_second: false,
                error: None,
            }],
            ..SecondListenState::default()
        };
        record_window_result(&mut state, 0, "Minsan nakaka-guilty kasi orders").unwrap();

        // Refused before hearing.
        assert!(
            apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second)
                .is_err()
        );
        assert_eq!(review.words[1].text, "nakakapagod");

        state.windows[0].heard_second = true;
        let fixes =
            apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second)
                .unwrap();
        assert_eq!(fixes.len(), 1);
        assert_eq!(review.words[1].text, "nakaka-guilty");
        // Unchanged word times stay exact.
        assert_eq!(
            (review.words[0].start_ms, review.words[0].end_ms),
            (1_000, 1_400)
        );
        assert_eq!(
            (review.words[2].start_ms, review.words[2].end_ms),
            (2_000, 2_300)
        );
        assert_eq!(
            (review.words[3].start_ms, review.words[3].end_ms),
            (2_300, 2_800)
        );
        // Replaced word keeps original first text in fix history.
        assert_eq!(review.fixes[fixes[0]].was[0].text, "nakakapagod");
        // Student must hear again before Lock.
        assert!(!review.highlights[0].heard);
    }
}
