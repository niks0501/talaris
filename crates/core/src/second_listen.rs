//! Second listen (TALA-28 part 4): re-listen to key moments with the more
//! accurate model in quiet mode, compare both texts word by word, keep proof
//! in `second_listen.json`, and change nothing until the student chooses by ear.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::fsutil::{read_json, write_json};
use crate::marks::{Mark, key_moments};
use crate::transcript::{FixMode, MASKED_NAME, MomentKind, Review, Word, hirschberg_lcs};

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
    /// Where the words first read begin and end, inside the air around them.
    /// Absent in a window saved before it was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_ms: Option<(u64, u64)>,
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
    /// The window as the transcript reads now, which a choice writes from.
    /// Edits move word indices, so the words are found by the window's sound.
    /// A difference whose first reading is no longer there has been answered
    /// by that edit, and is marked the same so no choice writes over it.
    pub fn against(&self, review: &Review) -> Self {
        self.reread(review, &review.words)
    }

    /// `against` for the screen, where a hidden name reads as hidden in both
    /// listens. `masked` is `Review::masked_words`. Its text is never written back.
    pub fn shown(&self, review: &Review, masked: &[Word]) -> Self {
        self.reread(review, masked)
    }

    /// The sound of the words first read, without the air, where other people's
    /// words may stand.
    fn read_span(&self, review: &Review, heard: &[String]) -> (u64, u64) {
        self.read_ms
            .or_else(|| self.saved_span(review, heard))
            .unwrap_or_else(|| self.followed_span(review, heard))
    }

    /// Until a fix reaches them, a window's own indices still name its words.
    fn saved_span(&self, review: &Review, heard: &[String]) -> Option<(u64, u64)> {
        if review.fixes.iter().any(|f| f.first <= self.last_word) {
            return None;
        }
        let words = review.words.get(self.first_word..=self.last_word)?;
        let (first, last) = (words.first()?, words.last()?);
        let same = words.iter().map(|w| normalize_token(&w.text));
        (last.end_ms <= self.end_ms && same.eq(heard.iter().cloned()))
            .then_some((first.start_ms, last.end_ms))
    }

    /// The air after the last word can be any length, so its end is found by
    /// following the words read through the line as it stands and as its fixes
    /// keep it, deleted words included.
    fn followed_span(&self, review: &Review, heard: &[String]) -> (u64, u64) {
        let from = match self.start_ms {
            0 => 0,
            start => start + WINDOW_AIR_MS,
        };
        let mut line: Vec<&Word> = review
            .words
            .iter()
            .chain(review.fixes.iter().flat_map(|f| &f.was))
            .filter(|w| w.start_ms >= from && w.end_ms <= self.end_ms)
            .collect();
        line.sort_by_key(|w| w.start_ms);
        // A window opening with the recording has no known air before its first
        // word, so two places that word could begin leave nothing to choose by.
        if self.start_ms == 0 {
            let mut starts = line
                .iter()
                .filter(|w| {
                    w.start_ms <= WINDOW_AIR_MS && heard.first() == Some(&normalize_token(&w.text))
                })
                .map(|w| w.start_ms);
            if let Some(first) = starts.next()
                && starts.any(|other| other != first)
            {
                return (0, 0);
            }
        }
        let mut rest = line.as_slice();
        let mut to = from;
        for token in heard {
            if let Some(at) = rest.iter().position(|w| normalize_token(&w.text) == *token) {
                to = rest[at].end_ms;
                rest = &rest[at + 1..];
            }
        }
        (from, to)
    }

    /// `show` is `review.words` as the readings may print them.
    fn reread(&self, review: &Review, show: &[Word]) -> Self {
        let mut now = self.clone();
        let heard: Vec<String> = self
            .first_text
            .split_whitespace()
            .map(normalize_token)
            .collect();
        let (begins, ends) = self.read_span(review, &heard);
        let region: Vec<usize> = (0..review.words.len())
            .filter(|&i| {
                let w = &review.words[i];
                w.start_ms >= begins && w.end_ms <= ends
            })
            .collect();
        let at = locate(&heard, &region, review, begins);
        let (Some(&(mut from, _)), Some(&(mut to, _))) =
            (at.iter().flatten().next(), at.iter().flatten().next_back())
        else {
            for diff in &mut now.diffs {
                diff.same = true;
            }
            let here: Vec<&str> = region.iter().map(|&i| show[i].text.as_str()).collect();
            now.first_text = here.join(" ");
            now.second_text = self.second_text.as_ref().map(|_| here.join(" "));
            return now;
        };

        let typed = |i: usize| {
            review
                .fixes
                .iter()
                .any(|f| f.mode != FixMode::DeleteAt && (f.first..=f.last).contains(&i))
        };
        let mut token = 0;
        let mut after: Option<usize> = None;
        // The last word typed for the additions that stand together here.
        let mut typed_last: Option<usize> = None;
        // Where those additions start in `inserted`.
        let mut run = 0;
        let mut answered: Vec<usize> = Vec::new();
        let mut replaced: Vec<(usize, &str)> = Vec::new();
        let mut inserted: Vec<(Option<usize>, &str)> = Vec::new();
        for (diff, read) in now.diffs.iter_mut().zip(&self.diffs) {
            if read.first_text.is_empty() {
                let prev = at[..token].iter().rev().flatten().next().map(|p| p.0);
                let next = at[token..].iter().flatten().next().map(|p| p.0);
                // A word only the second listen heard is answered once it has
                // been typed into the same gap.
                let gap: Vec<usize> = match (prev, next) {
                    (Some(p), Some(n)) => (p + 1..n).filter(|&i| typed(i)).collect(),
                    (Some(p), None) => (p + 1..review.words.len())
                        .take_while(|&i| typed(i))
                        .collect(),
                    (None, Some(n)) => {
                        let mut before: Vec<usize> =
                            (0..n).rev().take_while(|&i| typed(i)).collect();
                        before.reverse();
                        before
                    }
                    (None, None) => Vec::new(),
                };
                let said = normalize_token(&read.second_text);
                // Additions are answered in the order they were heard.
                let answer = gap.into_iter().find(|&i| {
                    typed_last.is_none_or(|last| i > last)
                        && normalize_token(&review.words[i].text) == said
                });
                typed_last = answer.or(typed_last);
                diff.same |= answer.is_some();
                if let Some(i) = answer {
                    // What was heard before it and is still missing goes before it.
                    for (anchor, _) in &mut inserted[run..] {
                        *anchor = (*anchor).min(i.checked_sub(1));
                    }
                    answered.push(i);
                }
                // It goes after the word it followed, or where that one can no
                // longer be told, before the word it preceded.
                let follows = token.checked_sub(1).and_then(|t| at[t]).map(|p| p.0);
                let precedes = at.get(token).copied().flatten().map(|p| p.0);
                let anchor = match (follows, precedes) {
                    (Some(p), _) => Some(p),
                    (None, Some(n)) => (n > from).then(|| n - 1),
                    (None, None) => prev,
                };
                // It is asked about on the line of the word beside it.
                diff.first_word_index = follows.or(precedes).or(prev).or(Some(from));
                if !diff.same {
                    // What is left goes after what was already typed of it.
                    inserted.push((anchor.max(typed_last), &read.second_text));
                }
                continue;
            }
            typed_last = None;
            run = inserted.len();
            let found = at.get(token).copied().flatten();
            token += 1;
            // A lost word stands after the last one still found, which keeps
            // its answer on the line it was given on.
            diff.first_word_index = found
                .map(|p| p.0)
                .or(Some(after.map_or(from, |i| (i + 1).min(to))));
            after = found.map(|p| p.0).or(after);
            match found {
                Some((i, false)) if !read.same => replaced.push((i, &read.second_text)),
                Some((_, false)) => {}
                _ => diff.same = true,
            }
        }

        // Words typed past either end of what was read belong to the choice, so
        // that what is still missing lands on the right side of them.
        let first = from;
        for i in answered
            .into_iter()
            .chain(inserted.iter().filter_map(|(anchor, _)| *anchor))
        {
            from = from.min(i);
            to = to.max(i);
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

        let hidden = |i: usize| show.get(i).is_some_and(|w| w.text != review.words[i].text);
        // A word added beside a hidden one may be the rest of the name.
        let beside_hidden = |anchor: Option<usize>| match anchor {
            Some(i) => hidden(i) || hidden(i + 1),
            None => hidden(from) || hidden(first),
        };
        for diff in &mut now.diffs {
            let Some(i) = diff.first_word_index else {
                continue;
            };
            if hidden(i) || (diff.first_text.is_empty() && beside_hidden(Some(i))) {
                for text in [&mut diff.first_text, &mut diff.second_text] {
                    if !text.is_empty() {
                        *text = MASKED_NAME.into();
                    }
                }
            }
        }
        // A hidden word prints as one `[name]` for each token written over it, so
        // the display copy lines up word for word with what a choice writes.
        let print = |hide: bool, text: &'_ str| -> Vec<String> {
            text.split_whitespace()
                .map(|t| if hide { MASKED_NAME } else { t }.to_string())
                .collect()
        };
        let added = |anchor: Option<usize>| -> Vec<String> {
            let hide = beside_hidden(anchor);
            inserted
                .iter()
                .filter(|(a, _)| *a == anchor)
                .flat_map(|(_, text)| print(hide, text))
                .collect()
        };
        let mut merged = added(None);
        for (i, word) in show.iter().enumerate().take(to + 1).skip(from) {
            match replaced.iter().find(|(at, _)| *at == i) {
                Some((_, text)) => merged.extend(print(hidden(i), text)),
                None => merged.push(word.text.clone()),
            }
            merged.extend(added(Some(i)));
        }
        now.first_text = crate::transcript::join(&show[from..=to]);
        now.second_text = self.second_text.as_ref().map(|_| merged.join(" "));
        now
    }
}

/// Where each word of the first listen stands now, and whether it was typed
/// over. `None` where it is gone or could stand in two places: a choice must
/// never write over another word.
fn locate(
    said: &[String],
    region: &[usize],
    review: &Review,
    begins: u64,
) -> Vec<Option<(usize, bool)>> {
    // A word typed over is read as it was, so it keeps its place and a twin
    // beside it is not taken for it.
    let mut edited = vec![false; region.len()];
    let here: Vec<String> = region
        .iter()
        .zip(&mut edited)
        .map(|(&i, edited)| {
            let word = normalize_token(&review.words[i].text);
            if said.contains(&word) {
                return word;
            }
            let was = review
                .fixes
                .iter()
                .find(|f| {
                    f.mode == FixMode::Replace
                        && (f.first..=f.last).contains(&i)
                        && f.was.len() == f.last - f.first + 1
                })
                .map(|f| normalize_token(&f.was[i - f.first].text))
                .filter(|was| said.contains(was));
            *edited = was.is_some();
            was.unwrap_or(word)
        })
        .collect();
    let (n, m) = (said.len(), here.len());
    let place = |j: usize| (region[j], edited[j]);
    if n > 0 && n <= m {
        let runs: Vec<usize> = (0..=m - n)
            .filter(|&s| here[s..s + n] == said[..])
            .collect();
        // Of two equal runs only the one still at the window's own time is it.
        let timed: Vec<usize> = runs
            .iter()
            .copied()
            .filter(|&s| review.words[region[s]].start_ms == begins)
            .collect();
        if let ([s], _) | ([], [s]) = (&timed[..], &runs[..]) {
            return (*s..s + n).map(|j| Some(place(j))).collect();
        }
    }
    let a: Vec<&str> = said.iter().map(String::as_str).collect();
    let b: Vec<&str> = here.iter().map(String::as_str).collect();
    let mut forward = Vec::new();
    hirschberg_lcs(&a, &b, 0, 0, &mut forward);
    let back_a: Vec<&str> = a.iter().rev().copied().collect();
    let back_b: Vec<&str> = b.iter().rev().copied().collect();
    let mut back = Vec::new();
    hirschberg_lcs(&back_a, &back_b, 0, 0, &mut back);
    // Read from both ends, a word with two possible places lands on each.
    let mut at = vec![None; n];
    for (i, j) in forward {
        if back.contains(&(n - 1 - i, m - 1 - j)) {
            at[i] = Some(place(j));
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
        // A clip cut short, by its length or the recording's end, was heard only
        // as far as it goes, so a window none of whose words fit is not listened to.
        .filter_map(|d| {
            let last_word = (d.first_word..=d.last_word)
                .rev()
                .find(|&i| review.words[i].end_ms <= d.end_ms)?;
            Some((d, last_word))
        })
        .enumerate()
        .map(|(id, (d, last_word))| {
            let mut turn_indices = d.turn_indices;
            turn_indices.sort_unstable();
            let read = &review.words[d.first_word..=last_word];
            let first_text = read
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            let read_ms = read
                .first()
                .map(|w| w.start_ms)
                .zip(read.iter().map(|w| w.end_ms).max());
            SecondListenWindow {
                id,
                read_ms,
                start_ms: d.start_ms,
                end_ms: d.end_ms,
                turn_indices,
                has_live_mark: d.has_live_mark,
                min_score: d.min_score,
                first_word: d.first_word,
                last_word,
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
            });
            i -= 1;
        } else {
            diff_count += 1;
            diffs.push(WordDiff {
                first_text: String::new(),
                second_text: raw_b[j - 1].to_string(),
                same: false,
                first_word_index: None,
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
            let printed = win.shown(review, &review.masked_words()).second_text;
            let second_text = now
                .second_text
                .clone()
                .ok_or_else(|| Error::Invalid("second listen text is not ready yet".into()))?;
            // With nothing left to choose there may be no words found to write.
            let added_fixes = if now.diffs.iter().all(|d| d.same) {
                Vec::new()
            } else if second_text.trim().is_empty() {
                return Err(Error::Invalid("second listen text is empty".into()));
            } else {
                review.replace_words(now.first_word, now.last_word, &second_text)?
            };
            // What the card printed as hidden stays hidden once written.
            for (k, token) in printed
                .iter()
                .flat_map(|t| t.split_whitespace())
                .enumerate()
            {
                if token == MASKED_NAME {
                    review.hide_beside(now.first_word + k);
                }
            }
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
    use crate::transcript::Highlight;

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
            read_ms: Some((2_000, 4_900)),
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

    fn second_heard(text: &str, second: &str) -> (Review, SecondListenState) {
        let said: Vec<&str> = text.split(' ').collect();
        let review = Review {
            words: said
                .iter()
                .zip(0..)
                .map(|(t, i)| w(t, 2_000 + i * 500, 2_400 + i * 500, 0, None))
                .collect(),
            ..Review::default()
        };
        let window = SecondListenWindow {
            id: 0,
            start_ms: 1_000,
            end_ms: 6_000,
            turn_indices: vec![0],
            has_live_mark: false,
            min_score: None,
            first_word: 0,
            last_word: said.len() - 1,
            read_ms: review.words.last().map(|w| (2_000, w.end_ms)),
            status: SecondListenWindowStatus::Done,
            first_text: text.into(),
            second_text: Some(second.into()),
            diffs: compare_texts(text, second, 0).1,
            outcome: None,
            decision: SecondListenDecision::None,
            heard_first: true,
            heard_second: true,
            error: None,
        };
        let state = SecondListenState {
            windows: vec![window],
            ..SecondListenState::default()
        };
        (review, state)
    }

    fn use_second(review: &mut Review, state: &mut SecondListenState) -> String {
        apply_second_listen_choice(review, state, 0, SecondListenDecision::Second).unwrap();
        crate::transcript::join(&review.words)
    }

    /// Intent: a choice never writes over a word other than the one it was
    /// heard on, also where the same word stands twice.
    #[test]
    fn a_repeated_word_already_answered_is_left_alone() {
        let (mut review, mut state) = second_heard("no no today", "on no today");
        review.replace_words(0, 0, "[unclear]").unwrap();
        assert!(
            state.windows[0]
                .against(&review)
                .diffs
                .iter()
                .all(|d| d.same)
        );
        assert_eq!(use_second(&mut review, &mut state), "[unclear] no today");

        // The twin was not edited, so its own difference still waits.
        let (mut review, mut state) = second_heard("no no today", "no on today");
        review.replace_words(0, 0, "[unclear]").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "[unclear] on today");

        // Which of two equal words was deleted cannot be known.
        let (mut review, mut state) = second_heard("no no today", "on no today");
        review.replace_words(0, 2, "no today").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "no today");
    }

    /// Intent: a choice adds only what is still unanswered and keeps the
    /// student's own capitals and stops (DESIGN.md).
    #[test]
    fn a_choice_keeps_typed_additions_and_punctuation() {
        let (mut review, mut state) = second_heard("I like tea", "I love tea too");
        review.replace_words(2, 2, "Tea. too").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "I love Tea. too");
    }

    /// Intent: a hidden name stays hidden in both readings (DESIGN.md).
    #[test]
    fn a_hidden_name_is_hidden_in_both_readings() {
        let (mut review, state) = second_heard("ask Maria today", "ask Marie Santos today");
        review.highlights.push(Highlight {
            first: 0,
            last: 2,
            hidden: vec![1],
            ..Highlight::default()
        });
        let shown = state.windows[0].shown(&review, &review.masked_words());
        assert_eq!(shown.first_text, "ask [name] today");
        assert_eq!(
            shown.second_text.as_deref(),
            Some("ask [name] [name] today")
        );
        let readings = format!("{:?}", shown.diffs);
        assert!(
            !readings.contains("Mari") && !readings.contains("Santos"),
            "{readings}"
        );
    }

    /// Intent: a choice adds a word in the gap it was heard in, and only words
    /// typed into that gap answer it (DESIGN.md).
    #[test]
    fn an_added_word_keeps_its_own_gap() {
        // The tea already read is not the second one the other listen heard.
        let (mut review, mut state) = second_heard("I like tea", "I like tea tea");
        assert!(
            state.windows[0]
                .against(&review)
                .diffs
                .iter()
                .any(|d| !d.same)
        );
        assert_eq!(use_second(&mut review, &mut state), "I like tea tea");

        let (mut review, mut state) = second_heard("we drink tea", "we drink hot tea");
        review.replace_words(1, 1, "sip").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "we sip hot tea");

        let (mut review, mut state) = second_heard("we drink tea", "we drink hot tea");
        review.replace_words(1, 1, "sip up").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "we sip up hot tea");
    }

    /// Intent: a choice never writes over another speaker's equal word.
    #[test]
    fn a_twin_at_an_old_place_is_not_written_over() {
        let (mut review, mut state) = second_heard("yes", "yeah");
        review.words.push(w("yes", 2_600, 2_900, 1, None));
        review.words.insert(0, w("so", 500, 900, 1, None));
        // A word typed in front moves the first yes to where the second was.
        review.replace_words(0, 0, "and so").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "and so yeah yes");
    }

    /// Intent: a choice never writes over the next speaker's equal word, heard
    /// only in the air after the window's own words.
    #[test]
    fn a_deleted_word_is_not_looked_for_in_the_air_after_it() {
        // The air after the line is a full second, or cut short by the recording.
        for (kept, end_ms) in [(true, 4_400), (false, 4_400), (false, 4_000)] {
            let (mut review, mut state) = second_heard("we said yes", "we said yeah");
            review.words.push(w("yes", 3_600, 3_900, 1, None));
            state.windows[0].end_ms = end_ms;
            if !kept {
                // A window saved before its span was kept.
                state.windows[0].read_ms = None;
            }
            review.replace_words(0, 2, "we said").unwrap();
            let said = use_second(&mut review, &mut state);
            assert!(said.starts_with("we said yes"), "{said}");
        }
    }

    /// Intent: an older window that opens with the recording keeps to the passage
    /// marked, though another speaker said the same word just before it.
    #[test]
    fn an_older_window_at_the_start_keeps_to_the_marked_word() {
        let opening = |fixed: bool| {
            let (mut review, mut state) = second_heard("yes", "yeah");
            review.words = vec![w("yes", 100, 300, 0, None), w("yes", 550, 900, 1, None)];
            let window = &mut state.windows[0];
            (window.start_ms, window.end_ms) = (0, 1_900);
            (window.first_word, window.last_word) = (1, 1);
            window.read_ms = None;
            if fixed {
                // Its indices can no longer be trusted, and the two are alike.
                review.replace_words(0, 0, "oh yes").unwrap();
            }
            use_second(&mut review, &mut state)
        };
        assert_eq!(opening(false), "yes yeah");
        assert_eq!(opening(true), "oh yes yes");
    }

    /// Intent: what is left of a heard addition keeps its order beside what the
    /// student has typed of it (DESIGN.md).
    #[test]
    fn a_partly_typed_addition_keeps_its_order() {
        let (mut review, mut state) = second_heard("we drink tea", "we drink very hot tea");
        review.replace_words(1, 1, "drink very").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "we drink very hot tea");

        let (mut review, mut state) = second_heard("I like tea", "I like tea very much");
        review.replace_words(2, 2, "tea very").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "I like tea very much");

        // Also before the first word read, with the later addition typed.
        let (mut review, mut state) = second_heard("tea", "very hot tea");
        review.replace_words(0, 0, "hot tea").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "very hot tea");

        let (mut review, mut state) = second_heard("tea", "very very tea");
        review.replace_words(0, 0, "very very tea").unwrap();
        assert_eq!(use_second(&mut review, &mut state), "very very tea");

        // And where the word the addition followed can no longer be told.
        let (mut review, mut state) = second_heard("so we tea", "so we very hot tea");
        review.replace_words(1, 1, "they all hot").unwrap();
        assert_eq!(
            use_second(&mut review, &mut state),
            "so they all very hot tea"
        );
    }

    /// Intent: a choice changes only what the second listen was given to hear,
    /// so the end of a line longer than its clip stays.
    #[test]
    fn a_line_longer_than_the_clip_keeps_its_unheard_end() {
        let words: Vec<Word> = (0..40)
            .map(|i| {
                let text = format!("w{i}");
                w(&text, 2_000 + i * 1_000, 2_900 + i * 1_000, 0, Some(0.2))
            })
            .collect();
        let mut review = Review {
            words,
            ..Review::default()
        };
        let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 90_000);
        assert_eq!(windows[0].end_ms, 29_000);
        assert!(windows[0].first_text.ends_with("w26"));
        let heard = windows[0].first_text.replace("w26", "so");
        let mut state = SecondListenState {
            windows,
            ..SecondListenState::default()
        };
        record_window_result(&mut state, 0, &heard).unwrap();
        state.windows[0].heard_second = true;
        let said = use_second(&mut review, &mut state);
        assert!(said.contains("w25 so w27"), "{said}");
        assert!(said.ends_with("w38 w39"), "{said}");

        // The recording can end before the window's length does.
        let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 10_000);
        assert_eq!(windows[0].end_ms, 10_000);
        assert!(windows[0].first_text.ends_with("w7"));
        assert_eq!(windows[0].read_ms, Some((2_000, 9_900)));
        // Or before any word of the line does.
        let windows = group_and_order_windows(&review, &[], DEFAULT_UNCLEAR_THRESHOLD, 2_500);
        assert!(windows.is_empty());
    }

    /// Intent: a name stays hidden once the second listen's reading is taken,
    /// and putting the first words back hides nothing else (DESIGN.md).
    #[test]
    fn a_word_added_beside_a_name_is_written_hidden() {
        let (mut review, mut state) = second_heard("ask Maria today", "ask Maria Santos today");
        review.highlights.push(Highlight {
            first: 0,
            last: 2,
            hidden: vec![1],
            ..Highlight::default()
        });
        let fixes =
            apply_second_listen_choice(&mut review, &mut state, 0, SecondListenDecision::Second)
                .unwrap();
        let masked = |review: &Review| crate::transcript::join(&review.masked_words());
        assert_eq!(masked(&review), "ask [name] [name] today");
        review.undo_fix(fixes[0]).unwrap();
        assert_eq!(masked(&review), "ask [name] today");

        // Nor do the first words kept for Undo say it, typed over or deleted.
        let typed = review.replace_words(1, 1, "Marie").unwrap()[0];
        assert_eq!(review.first_words(&review.fixes[typed]), "[name]");
        let gone = review.replace_words(0, 2, "ask today").unwrap()[0];
        let first_words = review.first_words(&review.fixes[gone]);
        assert!(!first_words.contains("Maria"), "{first_words}");

        // Also once a later edit folds the deletion into one of equal length.
        let (mut review, _) = second_heard("ask Maria today", "ask Maria today");
        review.highlights.push(Highlight {
            first: 0,
            last: 2,
            hidden: vec![1],
            ..Highlight::default()
        });
        review.replace_words(0, 2, "ask today").unwrap();
        let folded = review.replace_words(0, 0, "please call").unwrap()[0];
        let first_words = review.first_words(&review.fixes[folded]);
        assert!(!first_words.contains("Maria"), "{first_words}");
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
                read_ms: None,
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
