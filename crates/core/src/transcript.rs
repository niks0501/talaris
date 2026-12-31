//! Words with speakers. The recognizer's `raw_transcript.json` is written once;
//! everything a person changes goes into `transcript.json`.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::engine::{Offsets, Segment, spread};
use crate::error::{Error, Result};
use crate::fsutil::{read_json, write_json};
use crate::manifest::Chunk;
use crate::my_words::MyWordEntry;
use crate::names::HiddenNames;

mod fixes;
mod highlights;
mod splices;
#[cfg(test)]
mod tests;

pub(crate) use fixes::hirschberg_lcs;
use splices::*;

pub const RAW_FILE: &str = "raw_transcript.json";
pub const REVIEWED_FILE: &str = "transcript.json";
pub const MASKED_NAME: &str = "[name]";

/// Whether a word's speaker was guessed offline or chosen by the student.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeakerSource {
    Guessed,
    Chosen,
}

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
    /// Origin of `speaker`: soft offline guess or explicit student choice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_source: Option<SpeakerSource>,
    /// True when offline speaker guessing was doubtful for this word's turn.
    #[serde(default, skip_serializing_if = "is_false")]
    pub speaker_unsure: bool,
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

/// Origin of a key moment.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MomentKind {
    Marked,
    Unclear,
}

/// Snapshot of a quote's bounds and hidden indices before a deletion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedHighlightSpan {
    pub id: String,
    pub first: usize,
    pub last: usize,
    #[serde(default)]
    pub hidden: Vec<usize>,
}

/// How `Fix::was` maps back onto `Review::words` during `undo_fix`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FixMode {
    /// `first..=last` holds the replacement words; `was` holds the original words.
    #[default]
    Replace,
    /// Pure deletion with no anchor word in `was`; undo inserts `was` at `first`
    /// where `0 <= first <= words.len()`.
    DeleteAt,
    /// Pure deletion anchored after `first`; `was[0]` is anchor, `was[1..]` are deleted.
    DeleteAfterAnchor,
    /// Pure deletion anchored before `first`; `was[last]` is anchor, `was[..last]` are deleted.
    DeleteBeforeAnchor,
}

/// A run of words a person edited, beside the engine's own words for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Fix {
    pub first: usize,
    pub last: usize,
    /// The recognizer's original words replaced by this fix (empty for pure insert).
    pub was: Vec<Word>,
    #[serde(default)]
    pub mode: FixMode,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub saved_highlights: Vec<SavedHighlightSpan>,
    /// Highlights whose entire word span was deleted, kept here for Undo so they
    /// never attach to an unrelated neighbor word.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_highlights: Vec<(usize, Highlight)>,
    /// Pending unclear moments whose entire span was deleted, restored on Undo.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_pending: Vec<PendingMoment>,
    /// Original bounds of pending unclear moments partially shrunk by a deletion.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub saved_pending: Vec<PendingMoment>,
    /// The words were picked from two readings, not typed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub picked: bool,
}

/// A key moment span persisted across word edits and reloads until a lock or a check covers it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingMoment {
    pub first: usize,
    pub last: usize,
    pub time_ms: u64,
    pub source: MomentKind,
    /// Original lowest confidence score preserved until Lock so fully corrected
    /// passages keep their ranking instead of falling behind newer candidates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f32>,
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
                    speaker_source: None,
                    speaker_unsure: false,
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

/// Lowercase alphanumeric comparison key with spaces and symbols removed.
pub(crate) fn plain(word: &str) -> String {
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
    #[serde(default)]
    pub next_highlight_id: u64,
    #[serde(default)]
    pub last_word: Option<usize>,
    #[serde(default)]
    pub pending_moments: Vec<PendingMoment>,
    /// Passages whose replay ran to its end.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub heard: Vec<crate::checking::Passage>,
    /// Passages confirmed against the sound. Themes and exports read quotes, never these.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<crate::checking::Passage>,
    /// By quote id, the first and last of the engine's words it stood on before
    /// an edit reached it, counted as in a transcript with no fixes. Edits move
    /// a quote's bounds but never change these.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub quoted: BTreeMap<String, (usize, usize)>,
    /// The engine's words, counted the same way, that an edit rewrote or stood
    /// beside while they were shown, and nobody has hidden since. An edit of a hidden
    /// word hides all its new words, so Undo may show these again and no others.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub shown: BTreeSet<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rejected_word_matches: Vec<crate::my_words::RejectedWordMatch>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub applied_word_matches: Vec<crate::my_words::AppliedWordMatch>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub auto_word_matches_ran: bool,
    /// Set only on a copy loaded to be written out, so it is never saved and
    /// pressing a word cannot show one of these names.
    #[serde(skip)]
    pub names: HiddenNames,
}

fn is_false(v: &bool) -> bool {
    !*v
}

impl Review {
    /// Validates all saved fixes so malformed ranges cannot panic or overflow
    /// during overlap arithmetic or Undo.
    pub fn validate_fixes(&self) -> Result<()> {
        for fx in &self.fixes {
            match fx.mode {
                FixMode::DeleteAt => {
                    if fx.first > self.words.len() || fx.last != fx.first {
                        return Err(Error::Invalid(
                            "a saved deletion fix is outside the transcript".into(),
                        ));
                    }
                }
                FixMode::Replace | FixMode::DeleteAfterAnchor | FixMode::DeleteBeforeAnchor => {
                    if fx.first > fx.last
                        || fx.last >= self.words.len()
                        || fx.last.checked_add(1).is_none()
                    {
                        return Err(Error::Invalid(
                            "a saved fix range is outside the transcript".into(),
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    /// The saved review, or a fresh one from the raw transcript.
    /// Assigns stable unique IDs to any legacy highlights lacking one.
    pub fn load(job_dir: &Path) -> Result<Self> {
        let reviewed = job_dir.join(REVIEWED_FILE);
        if reviewed.exists() {
            let mut review: Self = read_json(&reviewed)?;
            review.ensure_highlight_ids()?;
            review.validate_fixes()?;
            return Ok(review);
        }
        Self::fresh(job_dir)
    }

    /// The review as it may be written out: the names My words marks hidden are
    /// masked and silenced along with the words hidden by hand.
    pub fn load_hiding(job_dir: &Path, my_words: &[MyWordEntry]) -> Result<Self> {
        let mut review = Self::load(job_dir)?;
        review.hide_names(job_dir, my_words)?;
        Ok(review)
    }

    /// `load_hiding` for a review already in hand.
    pub(crate) fn hide_names(&mut self, job_dir: &Path, my_words: &[MyWordEntry]) -> Result<()> {
        if my_words.iter().any(|entry| entry.hidden) {
            let raw: Transcript = read_json(&job_dir.join(RAW_FILE))?;
            self.names = HiddenNames::new(my_words, &self.words, &raw.words);
        }
        Ok(())
    }

    /// `text` as it may be written out, for what was typed rather than heard.
    pub(crate) fn mask_names(&self, text: &str) -> String {
        self.names.mask(text)
    }

    /// Where `mask_names` would write `[name]` in `text`, as byte ranges.
    pub(crate) fn name_spans(&self, text: &str) -> Vec<std::ops::Range<usize>> {
        self.names.spans(text)
    }

    /// Initializes a clean review from `raw_transcript.json`, ignoring any
    /// prior `transcript.json` fixes or highlights (for confirmed retranscription).
    pub fn fresh(job_dir: &Path) -> Result<Self> {
        let raw: Transcript = read_json(&job_dir.join(RAW_FILE))?;
        Ok(Self {
            words: raw.words,
            highlights: Vec::new(),
            fixes: Vec::new(),
            next_highlight_id: 1,
            last_word: None,
            pending_moments: Vec::new(),
            heard: Vec::new(),
            checks: Vec::new(),
            quoted: BTreeMap::new(),
            shown: BTreeSet::new(),
            rejected_word_matches: Vec::new(),
            applied_word_matches: Vec::new(),
            auto_word_matches_ran: false,
            names: HiddenNames::default(),
        })
    }

    /// Word index ranges covered by locked (`checked`) quotes.
    pub fn locked_ranges(&self) -> Vec<(usize, usize)> {
        self.highlights
            .iter()
            .filter(|hl| hl.checked)
            .map(|hl| (hl.first, hl.last))
            .collect()
    }

    /// Finds sound-alike matches for `entries`, skipping locked quotes and
    /// previously rejected matches.
    pub fn word_matches(
        &self,
        entries: &[crate::my_words::MyWordEntry],
    ) -> Vec<crate::my_words::WordMatch> {
        crate::my_words::find_word_matches(
            &self.words,
            entries,
            &self.locked_ranges(),
            &self.rejected_word_matches,
        )
    }

    /// Replaces `first..=last` with `entry` via `replace_words` (keeping the
    /// original text in `fixes`). Refuses to touch locked quotes.
    pub fn apply_word_match(
        &mut self,
        first: usize,
        last: usize,
        entry: &str,
    ) -> Result<Vec<usize>> {
        self.check_range(first, last)?;
        let locked = self.locked_ranges();
        if locked.iter().any(|&(lf, ll)| first <= ll && last >= lf) {
            return Err(Error::Invalid("locked quotes cannot be changed".into()));
        }
        let original_text = self.words[first..=last]
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        let start_ms = self.words[first].start_ms;
        let end_ms = self.words[last].end_ms;
        let new_count = entry.split_whitespace().count();
        let added = self.replace_words(first, last, entry)?;
        let new_last = first + new_count.saturating_sub(1);
        let id = format!(
            "wm-{}-{start_ms}-{end_ms}",
            self.applied_word_matches.len() + 1
        );
        self.applied_word_matches
            .push(crate::my_words::AppliedWordMatch {
                id,
                entry: entry.to_string(),
                original_text,
                first,
                last: new_last,
                start_ms,
                end_ms,
                undone: false,
                auto: false,
            });
        Ok(added)
    }

    /// Records a refused match so it is not offered again for this place.
    pub fn refuse_word_match(&mut self, first: usize, last: usize, entry: &str) -> Result<()> {
        self.check_range(first, last)?;
        let start_ms = self.words[first].start_ms;
        let end_ms = self.words[last].end_ms;
        let text = self.words[first..=last]
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        let entry_lower = entry.to_lowercase();
        let already = self.rejected_word_matches.iter().any(|r| {
            r.entry.to_lowercase() == entry_lower
                && ((r.first == first && r.last == last)
                    || (r.start_ms == start_ms && r.end_ms == end_ms))
        });
        if !already {
            self.rejected_word_matches
                .push(crate::my_words::RejectedWordMatch {
                    entry: entry.to_string(),
                    first,
                    last,
                    start_ms,
                    end_ms,
                    text,
                });
        }
        Ok(())
    }

    /// Applies auto-safe matches once per interview, right to left so indices
    /// stay valid. Look-alikes (`auto_safe == false`) are left untouched.
    pub fn apply_auto_word_matches(
        &mut self,
        entries: &[crate::my_words::MyWordEntry],
    ) -> Result<usize> {
        if self.auto_word_matches_ran {
            return Ok(0);
        }
        self.auto_word_matches_ran = true;
        let mut safe: Vec<_> = self
            .word_matches(entries)
            .into_iter()
            .filter(|m| m.auto_safe)
            .collect();
        safe.sort_by_key(|a| std::cmp::Reverse(a.first));
        let mut applied = 0usize;
        for m in safe {
            let entry_len = m.entry.split_whitespace().count();
            let old_len = m.last - m.first + 1;
            let delta = entry_len as isize - old_len as isize;
            let old_first = m.first;
            // Shift previously recorded applied match indices that sit after this replacement.
            self.apply_word_match(m.first, m.last, &m.entry)?;
            if let Some(made) = self.applied_word_matches.last_mut() {
                made.auto = true;
            }
            for prev in self.applied_word_matches.iter_mut().rev().skip(1) {
                if prev.first > old_first {
                    prev.first = (prev.first as isize + delta).max(0) as usize;
                    prev.last = (prev.last as isize + delta).max(0) as usize;
                }
            }
            applied += 1;
        }
        Ok(applied)
    }

    /// Undoes a specific applied word match by restoring its original text and
    /// recording it as refused so auto mode does not re-apply it.
    pub fn undo_applied_word_match(&mut self, match_id: &str) -> Result<()> {
        let idx = self
            .applied_word_matches
            .iter()
            .position(|m| m.id == match_id && !m.undone)
            .ok_or_else(|| Error::Invalid("that word change was already undone".into()))?;
        let record = self.applied_word_matches[idx].clone();
        // Verify span bounds and that it isn't locked.
        let locked = self.locked_ranges();
        if locked
            .iter()
            .any(|&(lf, ll)| record.first <= ll && record.last >= lf)
        {
            return Err(Error::Invalid("locked quotes cannot be changed".into()));
        }
        let orig_len = record.original_text.split_whitespace().count();
        let cur_len = record.last - record.first + 1;
        let delta = orig_len as isize - cur_len as isize;
        self.replace_words(record.first, record.last, &record.original_text)?;
        let restored_last = record.first + orig_len.saturating_sub(1);
        self.applied_word_matches[idx].undone = true;
        self.applied_word_matches[idx].last = restored_last;
        for other in &mut self.applied_word_matches {
            if other.id != match_id && other.first > record.first {
                other.first = (other.first as isize + delta).max(0) as usize;
                other.last = (other.last as isize + delta).max(0) as usize;
            }
        }
        self.rejected_word_matches
            .push(crate::my_words::RejectedWordMatch {
                entry: record.entry,
                first: record.first,
                last: restored_last,
                start_ms: record.start_ms,
                end_ms: record.end_ms,
                text: record.original_text,
            });
        Ok(())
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
}
