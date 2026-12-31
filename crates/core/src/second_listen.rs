//! Second listen (TALA-28 part 4): re-listen to key moments with the more
//! accurate model in quiet mode, compare both texts word by word, keep proof
//! in `second_listen.json`, and change nothing until the student chooses by ear.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::audio::{ms_to_samples, read_samples, wav_bytes, wav_len};
use crate::checking::{QueueItem, QueueKind};
use crate::engine::{Control, TranscriptionEngine};
use crate::error::{Error, Result};
use crate::fsutil::{read_json, write_json};
use crate::marks::{Mark, key_moments};
use crate::recording::audio_path;
use crate::transcript::{FixMode, MASKED_NAME, MomentKind, Review, Word, hirschberg_lcs};

pub const SECOND_LISTEN_FILE: &str = "second_listen.json";
/// Maximum duration of a single second-listen window (28 seconds).
pub const MAX_WINDOW_MS: u64 = 28_000;
/// Padding added before and after each key moment before merging.
pub const WINDOW_AIR_MS: u64 = 1_000;
/// If more than half the words in a window differ, show both lines whole.
pub const WHOLE_LINE_DIFF_RATIO: f32 = 0.5;

mod types;
pub use types::*;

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
                diff.same |= read.kept;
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
            diff.same |= read.kept;
            let found = at.get(token).copied().flatten();
            token += 1;
            // A lost word stands after the last one still found, which keeps
            // its answer on the line it was given on.
            diff.first_word_index = found
                .map(|p| p.0)
                .or(Some(after.map_or(from, |i| (i + 1).min(to))));
            after = found.map(|p| p.0).or(after);
            match found {
                Some((i, false)) if !diff.same => replaced.push((i, &read.second_text)),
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

mod compare;
pub use compare::*;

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

/// The words a window read, on the clock.
fn read_of(window: &SecondListenWindow) -> (u64, u64) {
    window.read_ms.unwrap_or((window.start_ms, window.end_ms))
}

/// A waiting window over `first..=last` with air around it.
fn window_over(review: &Review, first: usize, last: usize, duration_ms: u64) -> SecondListenWindow {
    let words = &review.words[first..=last];
    let begins = words[0].start_ms;
    let ends = words.iter().map(|w| w.end_ms).max().unwrap_or(begins);
    let start_ms = begins.saturating_sub(WINDOW_AIR_MS);
    let mut end_ms = ends.saturating_add(WINDOW_AIR_MS);
    if duration_ms > 0 {
        end_ms = end_ms.min(duration_ms).max(start_ms);
    }
    SecondListenWindow {
        id: 0,
        start_ms,
        end_ms: end_ms.min(start_ms.saturating_add(MAX_WINDOW_MS)),
        turn_indices: review
            .turns()
            .iter()
            .enumerate()
            .filter(|(_, t)| t.first <= last && t.first + t.words.len() > first)
            .map(|(i, _)| i)
            .collect(),
        has_live_mark: false,
        min_score: None,
        first_word: first,
        last_word: last,
        read_ms: Some((begins, ends)),
        status: SecondListenWindowStatus::Pending,
        first_text: words
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>()
            .join(" "),
        second_text: None,
        diffs: Vec::new(),
        outcome: None,
        decision: SecondListenDecision::None,
        heard_first: false,
        heard_second: false,
        error: None,
    }
}

/// A difference still waiting for the student's ear.
struct Open {
    window: usize,
    diff: usize,
    word: usize,
    heard: bool,
}

impl SecondListenState {
    fn next_id(&self) -> usize {
        self.windows.iter().map(|w| w.id + 1).max().unwrap_or(0)
    }

    /// Adds the windows for the key moments, behind anything a quote asked for.
    pub fn plan_moments(
        &mut self,
        review: &Review,
        marks: &[Mark],
        threshold: f32,
        duration_ms: u64,
    ) -> bool {
        if self.moments_planned {
            return false;
        }
        self.moments_planned = true;
        // A file saved before the flag was kept already holds its moments.
        if self
            .windows
            .iter()
            .any(|w| !self.quote_windows.contains(&w.id))
        {
            return true;
        }
        for mut window in group_and_order_windows(review, marks, threshold, duration_ms) {
            let (from, to) = read_of(&window);
            let covered = self.windows.iter().any(|w| {
                let (a, b) = read_of(w);
                a <= from && b >= to
            });
            if !covered {
                window.id = self.next_id();
                self.windows.push(window);
            }
        }
        true
    }

    /// Gives the quote `first..=last` its second listen, first in line. A window
    /// that already covers it serves, and quotes that fit one clip share it.
    pub fn add_quote(
        &mut self,
        review: &Review,
        first: usize,
        last: usize,
        duration_ms: u64,
    ) -> bool {
        let Some(words) = review.words.get(first..=last).filter(|w| !w.is_empty()) else {
            return false;
        };
        let begins = words[0].start_ms;
        let ends = words.iter().map(|w| w.end_ms).max().unwrap_or(begins);
        let covering = self.windows.iter().position(|w| {
            let (a, b) = read_of(w);
            a <= begins
                && b >= ends
                && !matches!(
                    w.status,
                    SecondListenWindowStatus::Failed | SecondListenWindowStatus::Skipped
                )
        });
        if let Some(at) = covering {
            if self.windows[at].status != SecondListenWindowStatus::Pending {
                return false;
            }
            let window = self.windows.remove(at);
            self.windows.insert(0, window);
            return true;
        }
        // The clip must hold the words and the air on both sides of them.
        let longest = MAX_WINDOW_MS - 2 * WINDOW_AIR_MS;
        let shared = self.windows.iter().position(|w| {
            let (a, b) = read_of(w);
            w.status == SecondListenWindowStatus::Pending
                && self.quote_windows.contains(&w.id)
                && b.max(ends) - a.min(begins) <= longest
        });
        if let Some(at) = shared {
            let (a, b) = read_of(&self.windows[at]);
            let (a, b) = (a.min(begins), b.max(ends));
            let inside = |w: &Word| w.start_ms >= a && w.end_ms <= b;
            let from = review.words.iter().position(inside).unwrap_or(first);
            let to = review.words.iter().rposition(inside).unwrap_or(last);
            let mut window = window_over(review, from, to, duration_ms);
            window.id = self.windows.remove(at).id;
            self.windows.insert(0, window);
            return true;
        }
        let mut runs = Vec::new();
        let mut from = first;
        for i in first + 1..=last {
            if review.words[i]
                .end_ms
                .saturating_sub(review.words[from].start_ms)
                > longest
            {
                runs.push((from, i - 1));
                from = i;
            }
        }
        runs.push((from, last));
        for (at, (from, to)) in runs.into_iter().enumerate() {
            let mut window = window_over(review, from, to, duration_ms);
            window.id = self.next_id();
            self.quote_windows.push(window.id);
            self.windows.insert(at, window);
        }
        true
    }

    /// Removes the waiting windows of quotes that were taken back.
    pub fn drop_unquoted(&mut self, review: &Review) -> bool {
        let before = self.windows.len();
        let asked = &self.quote_windows;
        self.windows.retain(|window| {
            let (a, b) = read_of(window);
            window.status != SecondListenWindowStatus::Pending
                || !asked.contains(&window.id)
                || review.highlights.iter().any(|h| {
                    review
                        .words
                        .get(h.first..=h.last)
                        .is_some_and(|words| words.iter().any(|w| w.start_ms < b && w.end_ms > a))
                })
        });
        let left = &self.windows;
        self.quote_windows
            .retain(|id| left.iter().any(|w| w.id == *id));
        left.len() != before
    }

    fn open(&self, review: &Review) -> Vec<Open> {
        let mut out = Vec::new();
        for (at, window) in self.windows.iter().enumerate() {
            if window.status != SecondListenWindowStatus::Done
                || window.decision != SecondListenDecision::None
            {
                continue;
            }
            for (d, diff) in window.against(review).diffs.iter().enumerate() {
                if let Some(word) = diff.first_word_index.filter(|_| !diff.same) {
                    out.push(Open {
                        window: at,
                        diff: d,
                        word,
                        heard: diff.heard,
                    });
                }
            }
        }
        out
    }

    /// Words whose difference arrived after the student last heard them, so
    /// their passage has to be heard again before they choose.
    pub fn unheard_words(&self, review: &Review) -> Vec<usize> {
        self.open(review)
            .into_iter()
            .filter(|o| !o.heard)
            .map(|o| o.word)
            .collect()
    }

    /// A replay of `first..=last` reached its end.
    pub fn mark_heard(&mut self, review: &Review, first: usize, last: usize) -> bool {
        let mut changed = false;
        for o in self.open(review) {
            if !o.heard && (first..=last).contains(&o.word) {
                self.windows[o.window].diffs[o.diff].heard = true;
                changed = true;
            }
        }
        changed
    }

    /// Puts locked quotes holding an unanswered difference back in the queue.
    /// Their words and locks stay as they are.
    pub fn reopen_quotes(&self, review: &Review, queue: &mut Vec<QueueItem>) {
        let open = self.open(review);
        for h in review.highlights.iter().filter(|h| h.checked) {
            if h.last < review.words.len()
                && open.iter().any(|o| (h.first..=h.last).contains(&o.word))
                && !queue.iter().any(|q| q.first <= h.first && q.last >= h.last)
            {
                queue.push(QueueItem {
                    first: h.first,
                    last: h.last,
                    start_ms: review.words[h.first].start_ms,
                    end_ms: review.words[h.last].end_ms,
                    kind: QueueKind::Quote,
                });
            }
        }
        queue.sort_by_key(|q| (q.kind, q.first));
    }

    /// Answers the differences `diffs` of one window, asked on the passage
    /// `first..=last`, with the reading heard by ear. The other differences
    /// keep waiting, and the passage stays heard: its sound has not changed.
    pub fn choose(
        &mut self,
        review: &mut Review,
        window_id: usize,
        diffs: &[usize],
        choice: SecondListenDecision,
        (first, last): (usize, usize),
    ) -> Result<Vec<usize>> {
        if !review.is_heard(first, last)
            || self
                .unheard_words(review)
                .iter()
                .any(|i| (first..=last).contains(i))
        {
            return Err(Error::Invalid("Listen to the end first".into()));
        }
        let window = self
            .windows
            .iter_mut()
            .find(|w| w.id == window_id)
            .ok_or_else(|| Error::Invalid(format!("second listen window {window_id} not found")))?;
        if diffs.iter().any(|&d| d >= window.diffs.len()) {
            return Err(Error::Invalid("that difference is not there".into()));
        }
        match choice {
            SecondListenDecision::None => {
                Err(Error::Invalid("choose first or second listen".into()))
            }
            SecondListenDecision::First => {
                for &d in diffs {
                    window.diffs[d].kept = true;
                }
                Ok(Vec::new())
            }
            SecondListenDecision::Second => {
                // Written through the whole-window choice, with every other
                // difference held at its first reading.
                let mut only = window.clone();
                for (d, diff) in only.diffs.iter_mut().enumerate() {
                    diff.kept |= !diffs.contains(&d);
                }
                only.heard_second = true;
                only.decision = SecondListenDecision::None;
                let mut one = SecondListenState {
                    windows: vec![only],
                    ..SecondListenState::default()
                };
                let before = review.words.len();
                let fixes = apply_second_listen_choice(review, &mut one, window_id, choice)?;
                for &i in &fixes {
                    review.fixes[i].picked = true;
                }
                let last = (last + review.words.len()).saturating_sub(before);
                review.mark_heard(first, last)?;
                Ok(fixes)
            }
        }
    }
}

/// Every writer of `second_listen.json` holds this from load to save, so a
/// listen finishing in the background and a student's press do not lose each other.
pub fn hold(file: &Mutex<()>) -> MutexGuard<'_, ()> {
    file.lock().unwrap_or_else(|e| e.into_inner())
}

/// Listens to the window next in line and records what it heard. `false` when
/// none is waiting. A stopped listen leaves its window waiting.
pub fn listen_next(
    job_dir: &Path,
    file: &Mutex<()>,
    engine: &dyn TranscriptionEngine,
    control: &Control,
) -> Result<bool> {
    let review = Review::load(job_dir)?;
    let (id, start_ms, end_ms) = {
        let _held = hold(file);
        let Some(mut state) = load_second_listen(job_dir)? else {
            return Ok(false);
        };
        let next = next_pending_window(&state);
        let Some(window) = state.windows.iter_mut().find(|w| Some(w.id) == next) else {
            return Ok(false);
        };
        window.status = SecondListenWindowStatus::Running;
        let clip = (window.id, window.start_ms, window.end_ms);
        save_second_listen(job_dir, &state)?;
        clip
    };
    let heard = (|| {
        let audio = audio_path(job_dir);
        let total = wav_len(&audio)?;
        let from = ms_to_samples(start_ms).min(total);
        let to = ms_to_samples(end_ms).min(total).max(from);
        engine.transcribe(&wav_bytes(&read_samples(&audio, from, to)?)?, control)
    })();

    let _held = hold(file);
    // The interview may have been deleted while it was listened to.
    let Some(mut state) = load_second_listen(job_dir)? else {
        return Ok(false);
    };
    match heard {
        Ok(Some(segments)) => {
            let text = segments
                .iter()
                .flat_map(|s| s.words.iter().map(|w| w.text.as_str().trim()))
                .collect::<Vec<_>>()
                .join(" ");
            let first_text = state.windows.iter().find(|w| w.id == id);
            let text = match first_text {
                Some(window) => {
                    let spoken = |words: &[Word]| {
                        words
                            .iter()
                            .map(|w| w.text.as_str())
                            .collect::<Vec<_>>()
                            .join(" ")
                    };
                    let first = window.first_word.min(review.words.len());
                    let next = (window.last_word + 1).min(review.words.len());
                    let end = (next + NEIGHBOURS).min(review.words.len());
                    without_air(
                        &spoken(&review.words[first.saturating_sub(NEIGHBOURS)..first]),
                        &window.first_text,
                        &spoken(&review.words[next..end]),
                        &text,
                    )
                }
                None => text,
            };
            record_window_result(&mut state, id, &text)?;
        }
        Ok(None) => set_status(&mut state, id, SecondListenWindowStatus::Pending, None),
        Err(err) => set_status(
            &mut state,
            id,
            SecondListenWindowStatus::Failed,
            Some(err.to_string()),
        ),
    }
    save_second_listen(job_dir, &state)?;
    Ok(true)
}

/// How many first-read words on each side of a window can be told apart from it.
const NEIGHBOURS: usize = 12;

/// The air around the clip holds the neighbours' words, so the second reading is
/// aligned with the window's words and theirs, and only what falls to the window
/// is kept. A word heard at its edge that is no neighbour's stays: the first
/// listen may have lost it, and a lost "not" is what the student must hear.
/// Told by the text, since two engines time the same word apart.
fn without_air(before: &str, first: &str, after: &str, second: &str) -> String {
    let mut asked = normalize_for_compare(before);
    let from = asked.len();
    asked.extend(normalize_for_compare(first));
    let to = asked.len();
    asked.extend(normalize_for_compare(after));
    let heard: Vec<&str> = second.split_whitespace().collect();
    let said: Vec<String> = heard.iter().map(|w| normalize_token(w)).collect();

    let (n, m) = (asked.len(), said.len());
    let mut cost = vec![vec![0usize; m + 1]; n + 1];
    for (i, row) in cost.iter_mut().enumerate() {
        // The clip may begin anywhere among the words before.
        row[0] = i.saturating_sub(from);
    }
    for (j, cell) in cost[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=n {
        for j in 1..=m {
            let swapped = cost[i - 1][j - 1] + usize::from(asked[i - 1] != said[j - 1]);
            cost[i][j] = swapped.min(cost[i - 1][j] + 1).min(cost[i][j - 1] + 1);
        }
    }

    // And it may end anywhere among the words after.
    let mut i = (0..=n)
        .min_by_key(|&i| cost[i][m] + to.saturating_sub(i))
        .unwrap_or(n);
    let mut j = m;
    let mut kept = Vec::new();
    while j > 0 {
        if i > 0 && cost[i][j] == cost[i - 1][j - 1] + usize::from(asked[i - 1] != said[j - 1]) {
            if (from..to).contains(&(i - 1)) {
                kept.push(heard[j - 1]);
            }
            i -= 1;
            j -= 1;
        } else if cost[i][j] == cost[i][j - 1] + 1 {
            if (from..=to).contains(&i) {
                kept.push(heard[j - 1]);
            }
            j -= 1;
        } else {
            i -= 1;
        }
    }
    kept.reverse();
    kept.join(" ")
}

fn set_status(
    state: &mut SecondListenState,
    id: usize,
    status: SecondListenWindowStatus,
    error: Option<String>,
) {
    if let Some(window) = state.windows.iter_mut().find(|w| w.id == id) {
        window.status = status;
        window.error = error;
    }
}

#[cfg(test)]
mod tests;
