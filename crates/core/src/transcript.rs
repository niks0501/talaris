//! Words with speakers. The recognizer's `raw_transcript.json` is written once;
//! everything a person changes goes into `transcript.json`.

use std::cmp::Reverse;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::engine::Segment;
use crate::error::{Error, Result};
use crate::fsutil::{read_json, write_json};
use crate::manifest::Chunk;

pub const RAW_FILE: &str = "raw_transcript.json";
pub const REVIEWED_FILE: &str = "transcript.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Word {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    /// The recognizer's phrase, used to break unlabelled speech into paragraphs.
    pub segment: u32,
    #[serde(default)]
    pub speaker: Option<String>,
    /// Token probability reported by the recognizer.
    #[serde(default)]
    pub p: Option<f32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Transcript {
    pub words: Vec<Word>,
}

/// A passage picked out during review, from word `first` to word `last` inclusive.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Highlight {
    #[serde(default)]
    pub id: String,
    pub first: usize,
    pub last: usize,
    /// Set once a person has compared the words with the audio (locked).
    pub checked: bool,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub note: String,
    /// Set once the quote has been replayed for checking.
    #[serde(default)]
    pub heard: bool,
    /// Global word indexes shown as `[name]` and muted in proof clips.
    #[serde(default)]
    pub hidden: Vec<usize>,
}

/// A run of words a person edited, beside the engine's own words for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Fix {
    pub first: usize,
    pub last: usize,
    /// The recognizer's original words replaced by this fix (empty for pure insert).
    pub was: Vec<Word>,
}

/// Words that belong together: one speaker's run, or one unlabelled phrase.
#[derive(Debug, PartialEq)]
pub struct Turn<'a> {
    pub speaker: Option<&'a str>,
    /// Index of the first word in the whole transcript.
    pub first: usize,
    pub words: &'a [Word],
}

impl Turn<'_> {
    pub fn start_ms(&self) -> u64 {
        self.words.first().map_or(0, |w| w.start_ms)
    }

    pub fn end_ms(&self) -> u64 {
        self.words.last().map_or(0, |w| w.end_ms)
    }

    pub fn text(&self) -> String {
        join(self.words)
    }
}

pub fn join(words: &[Word]) -> String {
    let words: Vec<&str> = words.iter().map(|w| w.text.as_str()).collect();
    words.join(" ")
}

pub fn turns(words: &[Word]) -> Vec<Turn<'_>> {
    let mut first = 0;
    words
        .chunk_by(|a, b| a.speaker == b.speaker && (a.speaker.is_some() || a.segment == b.segment))
        .map(|run| {
            let turn = Turn {
                speaker: run[0].speaker.as_deref(),
                first,
                words: run,
            };
            first += run.len();
            turn
        })
        .collect()
}

/// How far apart two chunks may time the same word.
const SEAM_JITTER_MS: u64 = 200;

/// Joins chunk results. A word both chunks heard in their overlap is kept once.
/// Any other word there is kept by the chunk whose side of the overlap's
/// midpoint its middle falls on.
pub fn merge_chunks(chunks: &[(Chunk, Vec<Segment>)]) -> Transcript {
    let line = |next: &Chunk| next.start_ms + crate::manifest::OVERLAP_MS / 2;
    let mut segment = 0;
    let heard: Vec<Vec<Word>> = chunks
        .iter()
        .map(|(chunk, segments)| {
            let mut words = Vec::new();
            for phrase in segments {
                words.extend(phrase.words.iter().map(|word| Word {
                    text: word.text.clone(),
                    start_ms: chunk.start_ms + word.start_ms,
                    end_ms: chunk.start_ms + word.end_ms,
                    segment,
                    speaker: None,
                    p: word.p,
                }));
                segment += 1;
            }
            words
        })
        .collect();

    // `Some` settles a word both chunks heard. This is decided before the
    // midpoint, because timing that differs slightly between chunks can put
    // each copy on the side where its own chunk drops it, or both where kept.
    let mut settled: Vec<Vec<Option<bool>>> =
        heard.iter().map(|words| vec![None; words.len()]).collect();
    for next in 1..heard.len() {
        let previous = next - 1;
        let start_ms = chunks[next].0.start_ms;
        let end_ms = chunks[previous].0.end_ms;
        let tail = heard[previous]
            .iter()
            .position(|word| word.end_ms + SEAM_JITTER_MS >= start_ms)
            .unwrap_or(heard[previous].len());
        let head = heard[next]
            .iter()
            .rposition(|word| word.start_ms < end_ms + SEAM_JITTER_MS)
            .map_or(0, |last| last + 1);
        for (at, index) in twins(&heard[previous][tail..], &heard[next][..head]) {
            let at = tail + at;
            let keep_previous = middle(&heard[previous][at]) < line(&chunks[next].0);
            settled[previous][at] = Some(keep_previous);
            settled[next][index] = Some(!keep_previous);
        }
    }

    let mut words = Vec::new();
    for (index, chunk) in heard.iter().enumerate() {
        let from = if index == 0 {
            0
        } else {
            line(&chunks[index].0)
        };
        let to = chunks
            .get(index + 1)
            .map_or(u64::MAX, |(next, _)| line(next));
        for (at, word) in chunk.iter().enumerate() {
            if settled[index][at].unwrap_or((from..to).contains(&middle(word))) {
                words.push(word.clone());
            }
        }
    }
    Transcript { words }
}

fn middle(word: &Word) -> u64 {
    (word.start_ms + word.end_ms) / 2
}

/// Pairs the words two chunks both heard, as positions in each, without
/// crossing: as many as will pair in spoken order, then those timed closest.
/// Taking each word's closest match alone can use up a repeated word's only
/// partner and leave an extra copy.
fn twins(previous: &[Word], next: &[Word]) -> Vec<(usize, usize)> {
    let apart = |a: &Word, b: &Word| {
        let near =
            a.start_ms <= b.end_ms + SEAM_JITTER_MS && b.start_ms <= a.end_ms + SEAM_JITTER_MS;
        (near && plain(&a.text) == plain(&b.text)).then(|| middle(a).abs_diff(middle(b)))
    };
    // `best[n][p]` scores the first `n` next words against the first `p`
    // previous ones.
    let mut best = vec![vec![(0, Reverse(0)); previous.len() + 1]; next.len() + 1];
    for n in 1..=next.len() {
        for p in 1..=previous.len() {
            let mut score = best[n - 1][p].max(best[n][p - 1]);
            if let Some(apart) = apart(&previous[p - 1], &next[n - 1]) {
                let (pairs, Reverse(sum)) = best[n - 1][p - 1];
                score = score.max((pairs + 1, Reverse(sum + apart)));
            }
            best[n][p] = score;
        }
    }
    let (mut n, mut p) = (next.len(), previous.len());
    let mut twins = Vec::new();
    while n > 0 && p > 0 {
        if best[n][p] == best[n - 1][p] {
            n -= 1;
        } else if best[n][p] == best[n][p - 1] {
            p -= 1;
        } else {
            n -= 1;
            p -= 1;
            twins.push((p, n));
        }
    }
    twins
}

fn plain(word: &str) -> String {
    word.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// The reviewed copy of a transcript.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Review {
    pub words: Vec<Word>,
    #[serde(default)]
    pub highlights: Vec<Highlight>,
    #[serde(default)]
    pub fixes: Vec<Fix>,
}

impl Review {
    /// The saved review, or a fresh one from the raw transcript.
    pub fn load(job_dir: &Path) -> Result<Self> {
        let reviewed = job_dir.join(REVIEWED_FILE);
        if reviewed.exists() {
            return read_json(&reviewed);
        }
        let raw: Transcript = read_json(&job_dir.join(RAW_FILE))?;
        Ok(Self {
            words: raw.words,
            highlights: Vec::new(),
            fixes: Vec::new(),
        })
    }

    pub fn save(&self, job_dir: &Path) -> Result<()> {
        write_json(&job_dir.join(REVIEWED_FILE), self)
    }

    pub fn turns(&self) -> Vec<Turn<'_>> {
        turns(&self.words)
    }

    fn check_range(&self, first: usize, last: usize) -> Result<()> {
        if first > last || last >= self.words.len() {
            return Err(Error::Invalid(
                "that passage is not in the transcript".into(),
            ));
        }
        Ok(())
    }

    pub fn assign_speaker(&mut self, first: usize, last: usize, label: Option<&str>) -> Result<()> {
        self.check_range(first, last)?;
        for word in &mut self.words[first..=last] {
            word.speaker = label.map(str::to_string);
        }
        Ok(())
    }

    /// The labels on both sides of the change after turn `turn`, and the two turns' spans.
    fn boundary(&self, turn: usize) -> Result<[(String, usize, usize); 2]> {
        let turns = self.turns();
        let side = |index: usize| {
            let turn = turns.get(index)?;
            Some((turn.speaker?.to_string(), turn.first, turn.words.len()))
        };
        match (side(turn), side(turn + 1)) {
            (Some(a), Some(b)) => Ok([a, b]),
            _ => Err(Error::Invalid(
                "both turns at a speaker change need speakers".into(),
            )),
        }
    }

    /// Gives the last `count` words of turn `turn` to the speaker who follows.
    pub fn move_to_next(&mut self, turn: usize, count: usize) -> Result<()> {
        let [(_, first, len), (next, ..)] = self.boundary(turn)?;
        if count == 0 || count > len {
            return Err(Error::Invalid(
                "that turn does not have so many words".into(),
            ));
        }
        self.assign_speaker(first + len - count, first + len - 1, Some(&next))
    }

    /// Gives the first `count` words of the turn after `turn` back to its speaker.
    pub fn move_to_previous(&mut self, turn: usize, count: usize) -> Result<()> {
        let [(previous, ..), (_, first, len)] = self.boundary(turn)?;
        if count == 0 || count > len {
            return Err(Error::Invalid(
                "that turn does not have so many words".into(),
            ));
        }
        self.assign_speaker(first, first + count - 1, Some(&previous))
    }

    /// The moment the speaker changes after turn `turn`, for replay. `None`
    /// unless both turns have speakers.
    pub fn boundary_ms(&self, turn: usize) -> Option<u64> {
        let [(_, first, len), (_, next, _)] = self.boundary(turn).ok()?;
        let end_ms = self.words[first + len - 1].end_ms;
        Some(u64::midpoint(end_ms, self.words[next].start_ms))
    }

    fn next_highlight_id(&self) -> String {
        let max_num = self
            .highlights
            .iter()
            .filter_map(|h| h.id.strip_prefix("q-")?.parse::<u64>().ok())
            .max()
            .unwrap_or(0);
        format!("q-{}", max_num + 1)
    }

    /// Returns the highlight's index. It starts unchecked.
    pub fn add_highlight(&mut self, first: usize, last: usize) -> Result<usize> {
        self.check_range(first, last)?;
        let id = self.next_highlight_id();
        self.highlights.push(Highlight {
            id,
            first,
            last,
            checked: false,
            labels: Vec::new(),
            note: String::new(),
            heard: false,
            hidden: Vec::new(),
        });
        Ok(self.highlights.len() - 1)
    }

    pub fn set_checked(&mut self, highlight: usize, checked: bool) -> Result<()> {
        self.highlights
            .get_mut(highlight)
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?
            .checked = checked;
        Ok(())
    }

    pub fn set_heard(&mut self, highlight: usize, heard: bool) -> Result<()> {
        self.highlights
            .get_mut(highlight)
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?
            .heard = heard;
        Ok(())
    }

    pub fn set_note(&mut self, highlight: usize, note: &str) -> Result<()> {
        self.highlights
            .get_mut(highlight)
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?
            .note = note.to_string();
        Ok(())
    }

    pub fn set_hidden(&mut self, highlight: usize, mut hidden: Vec<usize>) -> Result<()> {
        self.check_range(
            self.highlights
                .get(highlight)
                .ok_or_else(|| Error::Invalid("no such highlight".into()))?
                .first,
            self.highlights[highlight].last,
        )?;
        hidden.sort_unstable();
        hidden.dedup();
        self.highlights[highlight].hidden = hidden;
        Ok(())
    }

    /// Replaces words in `first..=last` with `text`, changing only the runs that
    /// differ so unchanged words keep their time, speaker, segment and `p`.
    /// Returns the indices of fixes added to `self.fixes`.
    pub fn replace_words(&mut self, first: usize, last: usize, text: &str) -> Result<Vec<usize>> {
        self.check_range(first, last)?;
        let new_texts: Vec<&str> = text.split_whitespace().collect();
        if new_texts.is_empty() {
            return Err(Error::Invalid("a line cannot be empty".into()));
        }
        let old_words = self.words[first..=last].to_vec();
        let hunks = diff_hunks(&old_words, &new_texts);
        if hunks.is_empty() {
            return Ok(Vec::new());
        }

        let mut added = Vec::with_capacity(hunks.len());
        // Apply right-to-left so earlier word indices stay valid for later iterations.
        for hunk in hunks.into_iter().rev() {
            let abs_old_start = first + hunk.old_start;
            let abs_old_end = first + hunk.old_end;
            let old_len = hunk.old_end - hunk.old_start;
            let new_slice = &new_texts[hunk.new_start..hunk.new_end];
            let new_len = new_slice.len();

            if new_len == 0 {
                // Pure deletion: anchor the fix on a surviving word in this line so
                // `first <= last` remains valid and `undo_fix` restores exact words.
                let deleted = self.words[abs_old_start..abs_old_end].to_vec();
                let anchor_before = hunk.old_start > 0;
                let (fix_pos, was) = if anchor_before {
                    let mut was = vec![self.words[abs_old_start - 1].clone()];
                    was.extend(deleted);
                    (abs_old_start - 1, was)
                } else {
                    let mut was = deleted;
                    was.push(self.words[abs_old_end].clone());
                    (abs_old_start, was)
                };
                self.words.drain(abs_old_start..abs_old_end);
                self.shift_after_splice(abs_old_start, old_len, 0, true);
                let fix = Fix {
                    first: fix_pos,
                    last: fix_pos,
                    was,
                };
                self.fixes.push(fix);
                added.push(self.fixes.len() - 1);
            } else {
                let (span_start, span_end, speaker, segment) = if old_len > 0 {
                    let first_old = &self.words[abs_old_start];
                    let last_old = &self.words[abs_old_end - 1];
                    (
                        first_old.start_ms,
                        last_old.end_ms.max(first_old.start_ms),
                        first_old.speaker.clone(),
                        first_old.segment,
                    )
                } else {
                    insertion_span(&self.words, abs_old_start)
                };
                let replacement = spread_words(new_slice, span_start, span_end, speaker, segment);
                let was = if old_len > 0 {
                    self.words[abs_old_start..abs_old_end].to_vec()
                } else {
                    Vec::new()
                };
                self.words.splice(abs_old_start..abs_old_end, replacement);
                self.shift_after_splice(abs_old_start, old_len, new_len, old_len > 0);
                let fix = Fix {
                    first: abs_old_start,
                    last: abs_old_start + new_len - 1,
                    was,
                };
                self.fixes.push(fix);
                added.push(self.fixes.len() - 1);
            }
        }
        added.reverse();
        Ok(added)
    }

    /// Puts the engine's original words back for `self.fixes[fix_index]`, and
    /// unlocks any quote that overlaps the restored range.
    pub fn undo_fix(&mut self, fix_index: usize) -> Result<Fix> {
        if fix_index >= self.fixes.len() {
            return Err(Error::Invalid("no such fix".into()));
        }
        let fix = self.fixes.remove(fix_index);
        self.check_range(fix.first, fix.last)?;
        let old_len = fix.last - fix.first + 1;
        let new_len = fix.was.len();
        let was = fix.was.clone();
        self.words.splice(fix.first..=fix.last, was);
        self.shift_after_splice(fix.first, old_len, new_len, true);
        Ok(fix)
    }

    fn shift_after_splice(
        &mut self,
        start: usize,
        old_len: usize,
        new_len: usize,
        unlock_boundary: bool,
    ) {
        let old_end = start + old_len;
        let delta = new_len as isize - old_len as isize;
        let shift = |idx: usize| (idx as isize + delta).max(0) as usize;

        let mut keep = Vec::with_capacity(self.highlights.len());
        for mut hl in self.highlights.drain(..) {
            let deleted_all =
                new_len == 0 && old_len > 0 && hl.first >= start && hl.last < old_end;
            if deleted_all {
                continue;
            }
            let touches = if old_len > 0 {
                hl.first < old_end && hl.last >= start
            } else if unlock_boundary {
                hl.first <= start && start <= hl.last
            } else {
                hl.first < start && start <= hl.last
            };
            if touches {
                hl.checked = false;
                hl.heard = false;
            }

            if hl.first >= old_end {
                hl.first = shift(hl.first);
            } else if hl.first >= start {
                hl.first = start;
            }

            if hl.last >= old_end {
                hl.last = shift(hl.last);
            } else if hl.last >= start {
                hl.last = if new_len > 0 {
                    start + new_len - 1
                } else {
                    start.saturating_sub(1)
                };
            }

            let mut had_hidden_inside = false;
            let mut new_hidden = Vec::with_capacity(hl.hidden.len());
            for idx in hl.hidden {
                if idx < start {
                    new_hidden.push(idx);
                } else if idx >= old_end {
                    new_hidden.push(shift(idx));
                } else {
                    had_hidden_inside = true;
                }
            }
            if had_hidden_inside && new_len > 0 {
                new_hidden.extend(start..(start + new_len));
            }
            new_hidden.sort_unstable();
            new_hidden.dedup();
            hl.hidden = new_hidden;

            keep.push(hl);
        }
        self.highlights = keep;

        let mut keep_fixes = Vec::with_capacity(self.fixes.len());
        for mut existing in self.fixes.drain(..) {
            if existing.first >= old_end {
                existing.first = shift(existing.first);
                existing.last = shift(existing.last);
                keep_fixes.push(existing);
            } else if existing.last < start {
                keep_fixes.push(existing);
            } else if new_len > 0 {
                if existing.first >= start {
                    existing.first = start;
                }
                if existing.last >= old_end {
                    existing.last = shift(existing.last);
                } else {
                    existing.last = start + new_len - 1;
                }
                keep_fixes.push(existing);
            }
        }
        self.fixes = keep_fixes;
    }

    /// Removes a highlight and returns it so Undo can put it back.
    pub fn remove_highlight(&mut self, highlight: usize) -> Result<Highlight> {
        if highlight >= self.highlights.len() {
            return Err(Error::Invalid("no such highlight".into()));
        }
        Ok(self.highlights.remove(highlight))
    }

    /// Puts a removed highlight back at `index` (or at the end if shorter).
    pub fn restore_highlight(&mut self, index: usize, highlight: Highlight) -> Result<()> {
        self.check_range(highlight.first, highlight.last)?;
        let at = index.min(self.highlights.len());
        self.highlights.insert(at, highlight);
        Ok(())
    }

    pub(crate) fn highlighted(&self, highlight: &Highlight) -> Result<&[Word]> {
        self.check_range(highlight.first, highlight.last)?;
        Ok(&self.words[highlight.first..=highlight.last])
    }
}

struct Hunk {
    old_start: usize,
    old_end: usize,
    new_start: usize,
    new_end: usize,
}

/// Computes maximal differing hunks between `old` and `new` using LCS so
/// separate edits in one line stay separate fixes and unchanged words stay put.
fn diff_hunks(old: &[Word], new: &[&str]) -> Vec<Hunk> {
    let m = old.len();
    let n = new.len();
    let mut dp = vec![vec![0usize; n + 1]; m + 1];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i][j] = if old[i].text == new[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }
    let mut matches = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < m && j < n {
        if old[i].text == new[j] {
            matches.push((i, j));
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }

    let mut hunks = Vec::new();
    let (mut prev_old, mut prev_new) = (0, 0);
    for (mo, mn) in matches {
        if prev_old < mo || prev_new < mn {
            hunks.push(Hunk {
                old_start: prev_old,
                old_end: mo,
                new_start: prev_new,
                new_end: mn,
            });
        }
        prev_old = mo + 1;
        prev_new = mn + 1;
    }
    if prev_old < m || prev_new < n {
        hunks.push(Hunk {
            old_start: prev_old,
            old_end: m,
            new_start: prev_new,
            new_end: n,
        });
    }
    hunks
}

/// Time span, speaker, and segment for inserted words: share the silence gap
/// between neighbors, or borrow a short moment from the preceding word.
fn insertion_span(words: &[Word], at: usize) -> (u64, u64, Option<String>, u32) {
    let prev = at.checked_sub(1).and_then(|i| words.get(i));
    let next = words.get(at);
    match (prev, next) {
        (Some(p), Some(n)) if n.start_ms > p.end_ms => {
            (p.end_ms, n.start_ms, p.speaker.clone(), p.segment)
        }
        (Some(p), _) => {
            let start = p.end_ms.saturating_sub(100).max(p.start_ms);
            (start, p.end_ms, p.speaker.clone(), p.segment)
        }
        (None, Some(n)) => {
            let end = n.start_ms.saturating_add(100).min(n.end_ms);
            (n.start_ms, end, n.speaker.clone(), n.segment)
        }
        (None, None) => (0, 0, None, 0),
    }
}

fn spread_words(
    texts: &[&str],
    start_ms: u64,
    end_ms: u64,
    speaker: Option<String>,
    segment: u32,
) -> Vec<Word> {
    let total: u64 = texts.iter().map(|w| w.chars().count() as u64).sum();
    let length = end_ms.saturating_sub(start_ms);
    let mut before = 0;
    texts
        .iter()
        .map(|text| {
            let from = start_ms + length * before / total.max(1);
            before += text.chars().count() as u64;
            let to = start_ms + length * before / total.max(1);
            Word {
                text: (*text).to_string(),
                start_ms: from,
                end_ms: to.max(from),
                segment,
                speaker: speaker.clone(),
                p: None,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::parse_whisper_json;
    use crate::manifest::plan_chunks;

    fn jfk() -> Review {
        let segments =
            parse_whisper_json(include_bytes!("../tests/fixtures/jfk.whisper-cli.json")).unwrap();
        let chunk = plan_chunks(11_000)[0];
        Review {
            words: merge_chunks(&[(chunk, segments)]).words,
            highlights: Vec::new(),
            fixes: Vec::new(),
        }
    }

    fn shown(review: &Review) -> Vec<(Option<&str>, String)> {
        review
            .turns()
            .iter()
            .map(|t| (t.speaker, t.text()))
            .collect()
    }

    /// Intent: move misassigned words across speaker turns, wording unchanged.
    #[test]
    fn words_move_across_a_speaker_boundary_both_ways() {
        let mut review = jfk();
        review.assign_speaker(0, 4, Some("1")).unwrap();
        review.assign_speaker(5, 21, Some("2")).unwrap();

        review.move_to_next(0, 1).unwrap();
        assert_eq!(
            shown(&review)[..1],
            [(Some("1"), "And so, my fellow".to_string())]
        );
        assert!(shown(&review)[1].1.starts_with("Americans, ask not"));

        review.move_to_previous(0, 3).unwrap();
        assert_eq!(shown(&review)[0].1, "And so, my fellow Americans, ask not");
        assert_eq!(join(&review.words), join(&jfk().words));
    }

    /// Intent: speaker-boundary replay is for a change of speaker, not for the
    /// pause between two unlabelled phrases.
    #[test]
    fn only_two_labelled_turns_have_a_speaker_boundary() {
        let mut review = jfk();
        assert_eq!(review.boundary_ms(0), None);
        review.assign_speaker(0, 4, Some("1")).unwrap();
        assert_eq!(review.boundary_ms(0), None);
        review.assign_speaker(5, 21, Some("2")).unwrap();
        assert!(review.boundary_ms(0).is_some());
    }

    /// Intent: a word move needs two labelled turns and enough words.
    #[test]
    fn an_impossible_move_changes_nothing() {
        let mut review = jfk();
        assert!(review.move_to_next(0, 1).is_err());
        review.assign_speaker(0, 4, Some("1")).unwrap();
        review.assign_speaker(5, 21, Some("2")).unwrap();
        let before = review.clone();
        assert!(review.move_to_next(0, 6).is_err());
        assert!(review.move_to_previous(0, 0).is_err());
        assert_eq!(review, before);
    }

    /// Intent: a quote can be taken back and restored by Undo without losing its state.
    #[test]
    fn a_highlight_can_be_removed_and_restored() {
        let mut review = jfk();
        let idx = review.add_highlight(0, 3).unwrap();
        review.set_checked(idx, true).unwrap();
        let removed = review.remove_highlight(idx).unwrap();
        assert!(review.highlights.is_empty());
        assert!(removed.checked);
        assert!(review.remove_highlight(idx).is_err());
        review.restore_highlight(idx, removed.clone()).unwrap();
        assert_eq!(review.highlights, vec![removed]);
    }

    /// Intent: deduplication at the seam never loses or repeats a word, and
    /// keeps a word that was said twice. Times are absolute, in ms, on both
    /// sides of the midpoint at 299 s.
    #[test]
    fn a_word_timed_differently_by_each_chunk_appears_once() {
        let merged = |first: &[(u64, u64)], second: &[(u64, u64)]| {
            let heard = |offset: u64, times: &[(u64, u64)]| {
                let words = times
                    .iter()
                    .map(|&(start_ms, end_ms)| crate::engine::TimedWord {
                        text: "no".into(),
                        start_ms: start_ms - offset,
                        end_ms: end_ms - offset,
                        p: None,
                    });
                vec![Segment {
                    words: words.collect(),
                }]
            };
            let chunks = plan_chunks(400_000);
            let pair = [
                (chunks[0], heard(0, first)),
                (chunks[1], heard(298_000, second)),
            ];
            join(&merge_chunks(&pair).words)
        };
        let (late, early) = ((299_010, 299_080), (298_920, 298_990));
        assert_eq!(merged(&[(298_900, 299_200)], &[(298_800, 299_100)]), "no");
        assert_eq!(merged(&[late], &[early]), "no");
        assert_eq!(merged(&[early], &[late]), "no");

        let twice = [(298_850, 298_950), (299_050, 299_150)];
        let jittered = [(298_890, 298_990), (299_090, 299_190)];
        assert_eq!(merged(&twice, &jittered), "no no");
        assert_eq!(merged(&twice, &jittered[1..]), "no no");

        // The second copy is the closer in time to the first word, too.
        let early = [(298_850, 298_950), (299_050, 299_150)];
        let late = [(299_020, 299_120), (299_220, 299_320)];
        assert_eq!(merged(&early, &late), "no no");
        assert_eq!(merged(&late, &early), "no no");
    }

    /// Intent: overlapping chunks must not repeat or drop words at the seam.
    /// The two chunks hear the same stretch with slightly different timing.
    #[test]
    fn words_heard_by_both_chunks_appear_once() {
        let said = |offset: u64, words: &[(&str, u64)]| {
            vec![Segment {
                words: words
                    .iter()
                    .map(|(text, at)| crate::engine::TimedWord {
                        text: (*text).into(),
                        start_ms: at - offset,
                        end_ms: at - offset + 300,
                        p: None,
                    })
                    .collect(),
            }]
        };
        let chunks = plan_chunks(400_000);
        let first = said(0, &[("ask", 298_100), ("not", 298_800), ("what", 299_400)]);
        let second = said(
            298_000,
            &[
                ("ask", 298_150),
                ("not", 298_900),
                ("what", 299_350),
                ("you", 300_200),
            ],
        );
        let merged = merge_chunks(&[(chunks[0], first), (chunks[1], second)]);
        assert_eq!(join(&merged.words), "ask not what you");
    }

    /// Intent: old transcript.json files without quote-data fields load with defaults
    /// and leave raw_transcript.json untouched when saved.
    #[test]
    fn old_transcript_folder_loads_with_defaults_and_preserves_raw() {
        let dir = tempfile::tempdir().unwrap();
        let raw = r#"{"words":[{"text":"hello","start_ms":100,"end_ms":400,"segment":0}]}"#;
        let old = r#"{"words":[{"text":"hello","start_ms":100,"end_ms":400,"segment":0,"speaker":"1"}],"highlights":[{"first":0,"last":0,"checked":true}]}"#;
        std::fs::write(dir.path().join(RAW_FILE), raw).unwrap();
        std::fs::write(dir.path().join(REVIEWED_FILE), old).unwrap();

        let review = Review::load(dir.path()).unwrap();
        assert_eq!(review.words[0].p, None);
        assert!(review.fixes.is_empty());
        assert_eq!(review.highlights[0].id, "");
        assert!(review.highlights[0].checked);
        assert!(!review.highlights[0].heard);
        assert!(review.highlights[0].labels.is_empty());
        assert_eq!(review.highlights[0].note, "");
        assert!(review.highlights[0].hidden.is_empty());

        review.save(dir.path()).unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join(RAW_FILE)).unwrap(), raw);
    }

    /// Intent: replacing, adding, and deleting words preserves unchanged word metadata,
    /// shifts later highlights/hidden words/fixes, keeps hidden runs hidden, unlocks
    /// changed quotes, refuses empty lines, and restores engine words on undo_fix.
    #[test]
    fn replace_words_and_undo_fix_handle_change_add_remove_and_shift() {
        let mut review = jfk();
        review.assign_speaker(0, 5, Some("1")).unwrap();
        let orig_my = review.words[2].clone();
        let orig_americans = review.words[4].clone();
        let orig_ask = review.words[5].clone();

        let hl_changed = review.add_highlight(0, 2).unwrap();
        review.set_checked(hl_changed, true).unwrap();
        review.set_heard(hl_changed, true).unwrap();
        review.set_note(hl_changed, "keep note").unwrap();
        review.highlights[hl_changed].labels.push("Cost".into());
        review.set_hidden(hl_changed, vec![1, 4]).unwrap();

        let hl_after = review.add_highlight(4, 5).unwrap();
        review.set_checked(hl_after, true).unwrap();
        review.set_heard(hl_after, true).unwrap();

        // Empty replacement is refused without mutating state.
        let before = review.clone();
        assert!(review.replace_words(0, 3, "   ").is_err());
        assert_eq!(review, before);

        // Replace 1 word ("so,") with 2 words ("now then"): shifts index >= 2 by +1.
        let added = review
            .replace_words(0, 3, "And now then my fellow")
            .unwrap();
        assert_eq!(added.len(), 1);
        assert_eq!(review.words[3].text, "my");
        assert_eq!(review.words[3].start_ms, orig_my.start_ms);
        assert_eq!(review.words[3].p, orig_my.p);
        assert_eq!(review.words[5].text, orig_americans.text);
        assert_eq!(review.words[5].start_ms, orig_americans.start_ms);
        assert_eq!(review.words[6].start_ms, orig_ask.start_ms);

        // Changed highlight unlocked, cleared heard, kept note & labels, kept hidden run hidden.
        let h0 = &review.highlights[hl_changed];
        assert!(!h0.checked);
        assert!(!h0.heard);
        assert_eq!(h0.note, "keep note");
        assert_eq!(h0.labels, vec!["Cost"]);
        assert_eq!(h0.hidden, vec![1, 2, 5]);
        // Highlight strictly after the fix shifted and stayed locked.
        assert_eq!((review.highlights[hl_after].first, review.highlights[hl_after].last), (5, 6));
        assert!(review.highlights[hl_after].checked);

        // Undo puts back exact original words and times, and unlocks affected quote.
        let orig_so = before.words[1].clone();
        review.undo_fix(added[0]).unwrap();
        assert_eq!(review.words[1].text, orig_so.text);
        assert_eq!(review.words[1].start_ms, orig_so.start_ms);
        assert_eq!(review.words[1].p, orig_so.p);
        assert_eq!((review.highlights[hl_after].first, review.highlights[hl_after].last), (4, 5));

        // Pure insertion adds a word using gap/preceding moment and can be undone.
        let len_before = review.words.len();
        let ins = review.replace_words(0, 2, "And well so, my").unwrap();
        assert_eq!(review.words.len(), len_before + 1);
        assert_eq!(review.words[1].text, "well");
        assert_eq!(review.words[1].p, None);
        review.undo_fix(ins[0]).unwrap();
        assert_eq!(review.words.len(), len_before);

        // Pure deletion anchors on a neighbor and restores deleted words on undo.
        let del = review.replace_words(0, 3, "And my fellow").unwrap();
        assert_eq!(review.words.len(), len_before - 1);
        assert_eq!(review.words[1].text, "my");
        review.undo_fix(del[0]).unwrap();
        assert_eq!(review.words.len(), len_before);
        assert_eq!(review.words[1].text, orig_so.text);
        assert_eq!(review.words[1].start_ms, orig_so.start_ms);
    }

    /// Intent: two separate edits in one line produce two distinct Fix entries and
    /// leave unchanged middle words untouched.
    #[test]
    fn two_separate_fixes_in_one_line_stay_separate() {
        let mut review = jfk();
        let orig_my = review.words[2].clone();
        let added = review
            .replace_words(0, 4, "So so, my dear Americans,")
            .unwrap();
        assert_eq!(added.len(), 2);
        assert_eq!(review.fixes.len(), 2);
        assert_eq!(review.words[0].text, "So");
        assert_eq!(review.words[2].start_ms, orig_my.start_ms);
        assert_eq!(review.words[2].p, orig_my.p);
        assert_eq!(review.words[3].text, "dear");
        assert_eq!(review.words[4].text, "Americans,");
    }
}
