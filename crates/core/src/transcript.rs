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

    /// Ensures every highlight has a stable unique ID (replacing blank or
    /// duplicate IDs) and advances `next_highlight_id` with checked arithmetic
    /// so exhausted IDs return an error instead of looping forever.
    pub fn ensure_highlight_ids(&mut self) -> Result<()> {
        let mut max_num = self.next_highlight_id.saturating_sub(1);
        for hl in &self.highlights {
            if let Some(num) = hl.id.strip_prefix("q-").and_then(|s| s.parse::<u64>().ok()) {
                max_num = max_num.max(num);
            }
        }
        let mut seen = std::collections::BTreeSet::new();
        for hl in &mut self.highlights {
            let trimmed = hl.id.trim();
            if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
                let mut candidate = loop {
                    max_num = max_num
                        .checked_add(1)
                        .ok_or_else(|| Error::Invalid("highlight ID counter exhausted".into()))?;
                    let id = format!("q-{max_num}");
                    if !seen.contains(&id) {
                        break id;
                    }
                };
                seen.insert(candidate.clone());
                std::mem::swap(&mut hl.id, &mut candidate);
            }
        }
        self.next_highlight_id = max_num.saturating_add(1);
        Ok(())
    }

    fn alloc_highlight_id(&mut self) -> Result<String> {
        self.ensure_highlight_ids()?;
        let next = self
            .next_highlight_id
            .checked_add(1)
            .ok_or_else(|| Error::Invalid("highlight ID counter exhausted".into()))?;
        let id = format!("q-{}", self.next_highlight_id);
        self.next_highlight_id = next;
        Ok(id)
    }

    pub fn highlight_by_id(&self, id: &str) -> Option<(usize, &Highlight)> {
        if id.is_empty() {
            return None;
        }
        self.highlights.iter().enumerate().find(|(_, h)| h.id == id)
    }

    pub fn highlight_by_id_mut(&mut self, id: &str) -> Option<(usize, &mut Highlight)> {
        if id.is_empty() {
            return None;
        }
        self.highlights
            .iter_mut()
            .enumerate()
            .find(|(_, h)| h.id == id)
    }

    /// Returns a cloned word list with every hidden word index rendered as `[name]`.
    pub fn masked_words(&self) -> Vec<Word> {
        let mut out = self.words.clone();
        for idx in self.hidden_indexes() {
            if let Some(word) = out.get_mut(idx) {
                word.text = MASKED_NAME.to_string();
            }
        }
        out
    }

    fn hidden_indexes(&self) -> impl Iterator<Item = usize> + '_ {
        self.highlights
            .iter()
            .flat_map(|h| &h.hidden)
            .chain(&self.names.words)
            .copied()
    }

    pub(crate) fn is_hidden(&self, index: usize) -> bool {
        self.names.words.contains(&index)
            || self.highlights.iter().any(|h| h.hidden.contains(&index))
    }

    /// When every hidden word sounds in the recording, once each. A deleted one
    /// is still heard there, and is found among the words its fix kept.
    pub(crate) fn hidden_times(&self) -> Vec<(u64, u64)> {
        let time = |w: &Word| (w.start_ms, w.end_ms);
        let mut times: Vec<(u64, u64)> = self
            .highlights
            .iter()
            .flat_map(|h| &h.hidden)
            .filter_map(|&i| self.words.get(i))
            .map(time)
            .collect();
        for fix in &self.fixes {
            // A snapshot counts words as they stood before its fix.
            times.extend(
                fix.saved_highlights
                    .iter()
                    .map(|s| &s.hidden)
                    .chain(fix.removed_highlights.iter().map(|(_, h)| &h.hidden))
                    .flatten()
                    .filter_map(|&i| fix.was.get(i.checked_sub(fix.first)?))
                    .map(time),
            );
        }
        times.extend(&self.names.times);
        times.sort_unstable();
        times.dedup();
        times
    }

    /// Hides `index` with the quote whose hidden name stands nearest: a word
    /// added beside a name may be the rest of it.
    pub(crate) fn hide_beside(&mut self, index: usize) {
        if self.is_hidden(index) {
            return;
        }
        let nearest = self
            .highlights
            .iter_mut()
            .filter(|h| !h.hidden.is_empty())
            .min_by_key(|h| h.hidden.iter().map(|&i| i.abs_diff(index)).min());
        if let Some(quote) = nearest {
            quote.hidden.push(index);
            quote.hidden.sort_unstable();
            self.forget_shown(&[index]);
        }
    }

    /// The engine's words for `fix` as they may be shown or saved. Where the
    /// edit touched a hidden name, what stood there stays hidden.
    pub fn first_words(&self, fix: &Fix) -> String {
        if fix.was.is_empty() {
            return String::new();
        }
        // A deletion folded into a later edit can leave the lengths equal, with
        // the name no longer at any position of its own.
        let deleted_name = fix.saved_highlights.iter().any(|s| !s.hidden.is_empty())
            || fix
                .removed_highlights
                .iter()
                .any(|(_, h)| !h.hidden.is_empty());
        if deleted_name
            || (fix.mode != FixMode::Replace && fix.was.iter().any(|w| self.names.heard(w)))
        {
            return MASKED_NAME.to_string();
        }
        if fix.mode == FixMode::Replace && fix.was.len() == fix.last - fix.first + 1 {
            let words: Vec<&str> = fix
                .was
                .iter()
                .zip(fix.first..)
                .map(|(w, i)| {
                    if self.is_hidden(i) || self.names.heard(w) {
                        MASKED_NAME
                    } else {
                        &w.text
                    }
                })
                .collect();
            return words.join(" ");
        }
        if (fix.first..=fix.last).any(|i| self.is_hidden(i))
            || fix.was.iter().any(|w| self.names.heard(w))
        {
            MASKED_NAME.to_string()
        } else {
            join(&fix.was)
        }
    }

    /// Returns a masked view of `first..=last` without changing stored words.
    pub fn masked_slice(&self, first: usize, last: usize) -> Result<Vec<Word>> {
        self.check_range(first, last)?;
        let mut out = self.words[first..=last].to_vec();
        for idx in self.hidden_indexes() {
            if idx >= first && idx <= last {
                out[idx - first].text = MASKED_NAME.to_string();
            }
        }
        Ok(out)
    }

    pub fn assign_speaker(&mut self, first: usize, last: usize, label: Option<&str>) -> Result<()> {
        self.check_range(first, last)?;
        for word in &mut self.words[first..=last] {
            word.speaker = label.map(str::to_string);
            word.speaker_source = label.map(|_| SpeakerSource::Chosen);
            word.speaker_unsure = false;
        }
        Ok(())
    }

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

    pub fn move_to_next(&mut self, turn: usize, count: usize) -> Result<()> {
        let [(_, first, len), (next, ..)] = self.boundary(turn)?;
        if count == 0 || count > len {
            return Err(Error::Invalid(
                "that turn does not have so many words".into(),
            ));
        }
        self.assign_speaker(first + len - count, first + len - 1, Some(&next))
    }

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

    /// Returns the highlight's index. It starts unchecked, unless its words are
    /// already heard and settled and their speaker is known.
    pub fn add_highlight(&mut self, first: usize, last: usize) -> Result<usize> {
        self.check_range(first, last)?;
        let id = self.alloc_highlight_id()?;
        // Quoting a passage already confirmed needs no second answer.
        let heard = self.is_heard(first, last);
        // A locked quote says who spoke, so an unnamed one waits to be asked.
        let spoken = self.words[first..=last].iter().all(|w| w.speaker.is_some());
        let checked = heard && spoken && self.is_settled(first, last);
        self.highlights.push(Highlight {
            id,
            first,
            last,
            checked,
            labels: Vec::new(),
            note: String::new(),
            heard,
            hidden: Vec::new(),
        });
        Ok(self.highlights.len() - 1)
    }

    /// Locking needs a replay that reached the end. Unlocking also takes back the
    /// check, or the passage would stay settled with its quote open.
    pub fn set_checked(&mut self, highlight: usize, checked: bool) -> Result<()> {
        let (first, last) = self
            .highlights
            .get(highlight)
            .map(|h| (h.first, h.last))
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
        if checked && !self.is_heard(first, last) {
            return Err(Error::Invalid("Listen to the end first".into()));
        }
        if !checked {
            self.remove_checks(first, last);
        }
        self.highlights[highlight].checked = checked;
        Ok(())
    }

    /// Records a finished replay of one quote's words.
    pub fn set_heard(&mut self, highlight: usize) -> Result<()> {
        let (first, last) = self
            .highlights
            .get(highlight)
            .map(|h| (h.first, h.last))
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
        self.mark_heard(first, last)
    }

    pub fn set_note(&mut self, highlight: usize, note: &str) -> Result<()> {
        self.highlights
            .get_mut(highlight)
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?
            .note = note.to_string();
        Ok(())
    }

    pub fn set_hidden(&mut self, highlight: usize, mut hidden: Vec<usize>) -> Result<()> {
        if highlight >= self.highlights.len() {
            return Err(Error::Invalid("no such highlight".into()));
        }
        if hidden.iter().any(|&idx| idx >= self.words.len()) {
            return Err(Error::Invalid(
                "a hidden word index is outside the transcript".into(),
            ));
        }
        hidden.sort_unstable();
        hidden.dedup();
        let added: Vec<usize> = hidden
            .iter()
            .copied()
            .filter(|i| !self.highlights[highlight].hidden.contains(i))
            .collect();
        self.forget_shown(&added);
        self.highlights[highlight].hidden = hidden;
        Ok(())
    }

    /// Hides `word` under the quote at `highlight`, or shows it again. Showing
    /// clears it from every quote, since any one of them would keep it masked.
    pub fn toggle_hidden(&mut self, highlight: usize, word: usize) -> Result<()> {
        if self.is_hidden(word) {
            for quote in &mut self.highlights {
                quote.hidden.retain(|&i| i != word);
            }
            return Ok(());
        }
        let quote = self
            .highlights
            .get(highlight)
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
        if !(quote.first..=quote.last).contains(&word) {
            return Err(Error::Invalid("that word is not in this quote".into()));
        }
        let mut hidden = quote.hidden.clone();
        hidden.push(word);
        self.set_hidden(highlight, hidden)
    }

    pub fn set_last_word(&mut self, word_index: Option<usize>) -> Result<()> {
        if let Some(idx) = word_index
            && idx >= self.words.len()
        {
            return Err(Error::Invalid(
                "the resume position is outside the transcript".into(),
            ));
        }
        self.last_word = word_index;
        Ok(())
    }

    /// Removes a highlight and returns it so Undo can put it back.
    pub fn remove_highlight(&mut self, highlight: usize) -> Result<Highlight> {
        if highlight >= self.highlights.len() {
            return Err(Error::Invalid("no such highlight".into()));
        }
        Ok(self.highlights.remove(highlight))
    }

    /// Puts a removed highlight back at `index` (or at the end if shorter).
    pub fn restore_highlight(&mut self, index: usize, mut highlight: Highlight) -> Result<()> {
        self.check_range(highlight.first, highlight.last)?;
        if highlight.hidden.iter().any(|&i| i >= self.words.len()) {
            return Err(Error::Invalid(
                "a hidden word index is outside the transcript".into(),
            ));
        }
        if highlight.id.trim().is_empty() {
            highlight.id = self.alloc_highlight_id()?;
        } else if self.highlights.iter().any(|h| h.id == highlight.id) {
            return Err(Error::Invalid(
                "that quote ID is already in the transcript".into(),
            ));
        } else if let Some(num) = highlight
            .id
            .strip_prefix("q-")
            .and_then(|s| s.parse::<u64>().ok())
        {
            self.next_highlight_id = self.next_highlight_id.max(num.saturating_add(1));
        }
        self.forget_shown(&highlight.hidden);
        let at = index.min(self.highlights.len());
        self.highlights.insert(at, highlight);
        Ok(())
    }

    /// Replaces words in `first..=last` with `text`, changing only the runs that
    /// differ so unchanged words keep their time, speaker, segment and `p`.
    /// Overlapping edits compose against the engine's original `was` words so
    /// one `undo_fix` restores the engine text.
    pub fn replace_words(&mut self, first: usize, last: usize, text: &str) -> Result<Vec<usize>> {
        self.check_range(first, last)?;
        self.validate_fixes()?;
        let new_texts: Vec<&str> = text.split_whitespace().collect();
        if new_texts.is_empty() {
            return Err(Error::Invalid("a line cannot be empty".into()));
        }
        let old_words = self.words[first..=last].to_vec();
        // The editor shows a hidden name as `[name]`; left alone, it must match
        // its word, not overwrite it.
        let hunks = if new_texts.contains(&MASKED_NAME) {
            diff_hunks(&self.masked_slice(first, last)?, &new_texts)
        } else {
            diff_hunks(&old_words, &new_texts)
        };
        if hunks.is_empty() {
            return Ok(Vec::new());
        }
        self.record_quoted();
        // The word on each side too: a deletion's anchor can join a later fix.
        let len = self.words.len();
        self.record_shown(
            hunks.iter().flat_map(|h| {
                (first + h.old_start).saturating_sub(1)..len.min(first + h.old_end + 1)
            }),
        );

        let mut line_last = last;
        let mut added = Vec::with_capacity(hunks.len());
        // Apply right-to-left so earlier word indices stay valid for later iterations.
        for hunk in hunks.into_iter().rev() {
            let abs_old_start = first + hunk.old_start;
            let abs_old_end = first + hunk.old_end;
            let old_len = hunk.old_end - hunk.old_start;
            let new_slice = &new_texts[hunk.new_start..hunk.new_end];
            let new_len = new_slice.len();

            // Check whether this edit overlaps any existing fixes. If so, fold
            // them together using their original engine `was` words.
            let overlapping: Vec<usize> = self
                .fixes
                .iter()
                .enumerate()
                .filter(|(_, fx)| fix_overlaps(fx, abs_old_start, abs_old_end))
                .map(|(idx, _)| idx)
                .collect();

            if new_len == 0 {
                let mut fix_pos = if hunk.old_start > 0 {
                    abs_old_start - 1
                } else {
                    abs_old_start
                };
                let mut carried_saved = Vec::new();
                let mut carried_removed = Vec::new();
                let mut carried_pending = Vec::new();
                let mut carried_saved_pending = Vec::new();
                let mut composed_span_end = abs_old_end;
                let mut components: Vec<(usize, usize, usize)> = Vec::new();
                let (combined_was, mode, fix_last_pos) = if !overlapping.is_empty() {
                    let composed = self.compose_overlapping_fixes(
                        &overlapping,
                        abs_old_start,
                        abs_old_end,
                        &mut added,
                        &mut carried_saved,
                        &mut carried_removed,
                        &mut carried_pending,
                        &mut carried_saved_pending,
                    );
                    composed_span_end = composed.max_end;
                    components = composed.components;
                    let remaining_len = composed
                        .max_end
                        .saturating_sub(composed.min_first)
                        .saturating_sub(old_len);
                    fix_pos = composed.min_first;
                    if remaining_len > 0 {
                        // A multi-word replacement was partially deleted; keep Replace
                        // covering ALL surviving words so Undo restores the full original.
                        (
                            composed.orig_was,
                            FixMode::Replace,
                            fix_pos + remaining_len - 1,
                        )
                    } else {
                        (composed.orig_was, FixMode::DeleteAt, fix_pos)
                    }
                } else if hunk.old_start > 0 {
                    let mut was = vec![self.words[abs_old_start - 1].clone()];
                    was.extend(self.words[abs_old_start..abs_old_end].iter().cloned());
                    (was, FixMode::DeleteAfterAnchor, fix_pos)
                } else {
                    let mut was = self.words[abs_old_start..abs_old_end].to_vec();
                    was.push(self.words[abs_old_end].clone());
                    (was, FixMode::DeleteBeforeAnchor, fix_pos)
                };

                // Record partial-overlap quotes for exact mask/bounds restoration.
                // When composing over existing fixes, map through each actual
                // component splice so unchanged neighboring quotes keep their bounds.
                if overlapping.is_empty() {
                    for hl in &self.highlights {
                        let whole_deleted = hl.first >= abs_old_start && hl.last < abs_old_end;
                        let partial_overlap =
                            !whole_deleted && hl.first < abs_old_end && hl.last >= abs_old_start;
                        if partial_overlap {
                            carried_saved.push(SavedHighlightSpan {
                                id: hl.id.clone(),
                                first: hl.first,
                                last: hl.last,
                                hidden: hl.hidden.clone(),
                            });
                        }
                    }
                } else if !combined_was.is_empty() {
                    let span_start = fix_pos;
                    let span_end = composed_span_end;
                    for hl in &self.highlights {
                        let touches = hl.first < span_end && hl.last >= span_start;
                        if touches
                            && let Some((mf, ml, mh)) = map_span_through_components(
                                hl.first,
                                hl.last,
                                &hl.hidden,
                                &components,
                            )
                        {
                            // An older snapshot lacks what was hidden since it was taken.
                            if let Some(saved) = carried_saved.iter_mut().find(|s| s.id == hl.id) {
                                saved.hidden.extend(mh);
                                saved.hidden.sort_unstable();
                                saved.hidden.dedup();
                            } else {
                                carried_saved.push(SavedHighlightSpan {
                                    id: hl.id.clone(),
                                    first: mf,
                                    last: ml,
                                    hidden: mh,
                                });
                            }
                        }
                    }
                }

                // Move wholly-deleted quotes out of active highlights so they never
                // attach to an unrelated neighbor word, mapping through each actual
                // component splice and dropping quotes with zero surviving words.
                let mut kept_highlights = Vec::with_capacity(self.highlights.len());
                for (hl_idx, mut hl) in self.highlights.drain(..).enumerate() {
                    if hl.first >= abs_old_start && hl.last < abs_old_end {
                        if !overlapping.is_empty() {
                            if let Some((mf, ml, mh)) = map_span_through_components(
                                hl.first,
                                hl.last,
                                &hl.hidden,
                                &components,
                            ) {
                                hl.first = mf;
                                hl.last = ml;
                                hl.hidden = mh;
                            } else {
                                // Only added words were left to it. Its own
                                // words may be held by a deletion folded into
                                // this one, or by one still standing.
                                match carried_saved.iter().find(|s| s.id == hl.id) {
                                    Some(saved) => carried_removed.push((hl_idx, held(hl, saved))),
                                    None => hold_with_deletion(&mut self.fixes, hl_idx, hl),
                                }
                                continue;
                            }
                        }
                        hl.checked = false;
                        hl.heard = false;
                        carried_removed.push((hl_idx, hl));
                    } else {
                        kept_highlights.push(hl);
                    }
                }
                self.highlights = kept_highlights;

                // Move wholly-deleted pending unclear moments out, and snapshot
                // partially-shrunk ones mapped through each component splice.
                let mut kept_pending = Vec::with_capacity(self.pending_moments.len());
                for pm in self.pending_moments.drain(..) {
                    if !overlapping.is_empty() && pm.first < composed_span_end && pm.last >= fix_pos
                    {
                        if let Some((mf, ml, _)) =
                            map_span_through_components(pm.first, pm.last, &[], &components)
                        {
                            let mapped = PendingMoment {
                                first: mf,
                                last: ml,
                                time_ms: pm.time_ms,
                                source: pm.source,
                                score: pm.score,
                            };
                            if pm.first >= abs_old_start && pm.last < abs_old_end {
                                carried_pending.push(mapped);
                            } else {
                                carried_saved_pending.push(mapped);
                                kept_pending.push(pm);
                            }
                        }
                    } else if pm.first >= abs_old_start && pm.last < abs_old_end {
                        carried_pending.push(pm);
                    } else {
                        if pm.first < abs_old_end && pm.last >= abs_old_start {
                            carried_saved_pending.push(pm.clone());
                        }
                        kept_pending.push(pm);
                    }
                }
                self.pending_moments = kept_pending;

                let deletions_after = self
                    .fixes
                    .iter()
                    .filter(|fx| deletion_slot(fx) == Some(abs_old_end))
                    .count();
                self.words.drain(abs_old_start..abs_old_end);
                self.shift_after_splice(abs_old_start, old_len, 0, first, line_last, None);
                line_last = line_last.saturating_sub(old_len);

                // A canceled insertion leaves zero original words: drop the fix
                // and any quote/moment that belonged solely to the inserted words,
                // while keeping any displaced same-turn pending moment it saved.
                if mode == FixMode::DeleteAt && combined_was.is_empty() {
                    for saved in &carried_saved_pending {
                        merge_pending_fragment(&mut self.pending_moments, saved, &self.words);
                    }
                    continue;
                }

                let first_pos = if mode == FixMode::DeleteAt {
                    fix_pos.min(self.words.len())
                } else {
                    fix_pos.min(self.words.len().saturating_sub(1))
                };
                let last_pos = if mode == FixMode::DeleteAt {
                    first_pos
                } else {
                    fix_last_pos
                        .max(first_pos)
                        .min(self.words.len().saturating_sub(1))
                };
                let fix = Fix {
                    first: first_pos,
                    last: last_pos,
                    was: combined_was,
                    mode,
                    saved_highlights: carried_saved,
                    removed_highlights: carried_removed,
                    removed_pending: carried_pending,
                    saved_pending: carried_saved_pending,
                    picked: false,
                };
                // Deletions that stood after these words stay after this one.
                let at = deletions_after
                    .checked_sub(1)
                    .and_then(|nth| {
                        self.fixes
                            .iter()
                            .enumerate()
                            .rev()
                            .filter(|(_, fx)| deletion_slot(fx) == Some(abs_old_start))
                            .nth(nth)
                    })
                    .map_or(self.fixes.len(), |(index, _)| index);
                self.fixes.insert(at, fix);
                for index in added.iter_mut().filter(|index| **index >= at) {
                    *index += 1;
                }
                added.push(at);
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
                    insertion_span(&self.words, abs_old_start, first, line_last)
                };
                let replacement = spread_words(new_slice, span_start, span_end, speaker, segment);

                let mut carried_saved = Vec::new();
                let mut carried_removed = Vec::new();
                let mut carried_pending = Vec::new();
                let mut carried_saved_pending = Vec::new();
                let (fix_first, fix_last, was) = if !overlapping.is_empty() {
                    let composed = self.compose_overlapping_fixes(
                        &overlapping,
                        abs_old_start,
                        abs_old_end,
                        &mut added,
                        &mut carried_saved,
                        &mut carried_removed,
                        &mut carried_pending,
                        &mut carried_saved_pending,
                    );
                    let delta = new_len as isize - old_len as isize;
                    let shifted_end = (composed.max_end as isize + delta).max(0) as usize;
                    (
                        composed.min_first,
                        shifted_end.saturating_sub(1).max(composed.min_first),
                        composed.orig_was,
                    )
                } else {
                    let was = if old_len > 0 {
                        self.words[abs_old_start..abs_old_end].to_vec()
                    } else {
                        Vec::new()
                    };
                    (abs_old_start, abs_old_start + new_len - 1, was)
                };

                // Snapshot genuine overlapping or displaced same-turn pending
                // moments in pre-edit coordinates so Undo restores exact bounds
                // and original confidence without keeping temporary markers.
                let introduces_marker =
                    new_slice.iter().any(|w| crate::marks::is_inaudible_word(w));
                if introduces_marker || old_len > 0 {
                    let anchor = introduces_marker
                        .then(|| insertion_anchor(&self.words, abs_old_start, first, line_last))
                        .flatten();
                    for pm in &self.pending_moments {
                        let overlaps_edit = pm.first < abs_old_end && pm.last >= abs_old_start;
                        let same_turn_marker = anchor.is_some_and(|a| {
                            same_turn(&self.words, a, pm.first)
                                || same_turn(&self.words, a, pm.last)
                        });
                        if !(overlaps_edit || same_turn_marker) || pm.source != MomentKind::Unclear
                        {
                            continue;
                        }
                        let is_current_temp = !overlapping.is_empty()
                            && is_temp_marker_span(
                                pm,
                                abs_old_start,
                                abs_old_end.saturating_sub(1),
                                &was,
                                &self.words,
                            );
                        let is_sibling_temp = self
                            .fixes
                            .iter()
                            .any(|fx| is_temp_marker_moment(pm, fx, &self.words));
                        let composed_end = fix_first + was.len();
                        let already_saved = carried_saved_pending.iter().any(|e| {
                            e.source == pm.source
                                && ((e.first == pm.first && e.last == pm.last)
                                    || (!overlapping.is_empty()
                                        && e.first < composed_end
                                        && e.last >= fix_first))
                        });
                        if !is_current_temp && !is_sibling_temp && !already_saved {
                            carried_saved_pending.push(pm.clone());
                        }
                    }
                }

                self.words.splice(abs_old_start..abs_old_end, replacement);
                self.shift_after_splice(abs_old_start, old_len, new_len, first, line_last, None);
                line_last =
                    (line_last as isize + new_len as isize - old_len as isize).max(0) as usize;
                let fix = Fix {
                    first: fix_first,
                    last: fix_last.max(fix_first),
                    was,
                    mode: FixMode::Replace,
                    saved_highlights: carried_saved,
                    removed_highlights: carried_removed,
                    removed_pending: carried_pending,
                    saved_pending: carried_saved_pending,
                    picked: false,
                };
                self.fixes.push(fix);
                added.push(self.fixes.len() - 1);
            }
        }
        added.sort_unstable();
        added.dedup();
        added.sort_by_key(|&i| self.fixes[i].first);
        Ok(added)
    }

    /// Single composition path for overlapping fixes: derives splice ranges
    /// once (tagged by fix index for identity), reconstructs original words and
    /// bounds from those exact splices, removes the old fixes, and rebases any
    /// carried snapshots through sibling splices only.
    #[allow(clippy::too_many_arguments)]
    fn compose_overlapping_fixes(
        &mut self,
        overlapping: &[usize],
        abs_old_start: usize,
        abs_old_end: usize,
        added: &mut Vec<usize>,
        carried_saved: &mut Vec<SavedHighlightSpan>,
        carried_removed: &mut Vec<(usize, Highlight)>,
        carried_pending: &mut Vec<PendingMoment>,
        carried_saved_pending: &mut Vec<PendingMoment>,
    ) -> ComposedFixes {
        // Order descending by start, then non-empty ranges before zero-width
        // insertions at a tied start, then descending by fix index so equal-slot
        // deletions restore in their exact original order.
        let mut tagged: Vec<(usize, usize, usize, &[Word])> = overlapping
            .iter()
            .map(|&i| {
                let (s, e, w) = fix_splice(&self.fixes[i]);
                (i, s, e, w)
            })
            .collect();
        tagged.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| (a.1 == a.2).cmp(&(b.1 == b.2)))
                .then_with(|| b.0.cmp(&a.0))
        });

        let (orig_was, min_first, max_end) =
            reconstruct_from_tagged_splices(&self.words, &tagged, abs_old_start, abs_old_end);
        let components: Vec<(usize, usize, usize)> = tagged
            .iter()
            .map(|(_, s, e, w)| (*s, *e, w.len()))
            .collect();
        let tagged_meta: Vec<(usize, usize, usize, usize)> = tagged
            .iter()
            .map(|(i, s, e, w)| (*i, *s, *e, w.len()))
            .collect();
        drop(tagged);

        let mut remove_indices: Vec<usize> = overlapping.to_vec();
        remove_indices.sort_by(|a, b| b.cmp(a));
        for idx in remove_indices {
            let old_fx = self.fixes.remove(idx);
            let has_snapshots = !old_fx.saved_highlights.is_empty()
                || !old_fx.removed_highlights.is_empty()
                || !old_fx.removed_pending.is_empty()
                || !old_fx.saved_pending.is_empty();
            if has_snapshots {
                let own_meta = tagged_meta.iter().find(|(i, _, _, _)| *i == idx).copied();
                let others: Vec<(usize, usize, usize)> = tagged_meta
                    .iter()
                    .filter(|(i, _, _, _)| *i != idx)
                    .map(|(i, s, e, l)| match own_meta {
                        // A fix's snapshots use restored coordinates, so sibling edits
                        // (including zero-width siblings at a nonempty replacement's end)
                        // translate by restored minus live width, except when the snapshot
                        // belongs to the newer of two tied zero-width deletions.
                        Some((_, os, oe, ol)) => {
                            let same_slot_newer = os == oe && *s == *e && *s == os && idx > *i;
                            let (ns, ne) =
                                translate_snapshot_interval(os, oe, ol, *s, *e, same_slot_newer);
                            (ns, ne, *l)
                        }
                        None => (*s, *e, *l),
                    })
                    .collect();
                carry_rebased_snapshots(
                    old_fx,
                    &others,
                    carried_saved,
                    carried_removed,
                    carried_pending,
                    carried_saved_pending,
                );
            }
            remove_added_index(added, idx);
        }

        ComposedFixes {
            orig_was,
            min_first,
            max_end,
            components,
        }
    }

    /// Puts the engine's original words back for `self.fixes[fix_index]`, and
    /// unlocks any quote that overlaps the restored range. Validates before
    /// removing the fix so a stale/invalid fix leaves state unchanged.
    pub fn undo_fix(&mut self, fix_index: usize) -> Result<Fix> {
        self.validate_fixes()?;
        let fix = self
            .fixes
            .get(fix_index)
            .ok_or_else(|| Error::Invalid("no such fix".into()))?
            .clone();
        self.fixes.remove(fix_index);

        match fix.mode {
            FixMode::DeleteAt => {
                let insert_at = fix.first;
                let new_len = fix.was.len();
                self.words.splice(insert_at..insert_at, fix.was.clone());
                self.shift_after_splice(
                    insert_at,
                    0,
                    new_len,
                    insert_at,
                    insert_at,
                    Some((fix_index, true)),
                );
            }
            FixMode::DeleteAfterAnchor => {
                let insert_at = fix.first + 1;
                let restored: Vec<Word> = fix.was.iter().skip(1).cloned().collect();
                let new_len = restored.len();
                self.words.splice(insert_at..insert_at, restored);
                // Restoring a deletion must not expand an unrelated anchor quote.
                self.shift_after_splice(
                    insert_at,
                    0,
                    new_len,
                    insert_at,
                    insert_at,
                    Some((fix_index, true)),
                );
            }
            FixMode::DeleteBeforeAnchor => {
                let insert_at = fix.first;
                let restored: Vec<Word> = fix
                    .was
                    .iter()
                    .take(fix.was.len().saturating_sub(1))
                    .cloned()
                    .collect();
                let new_len = restored.len();
                self.words.splice(insert_at..insert_at, restored);
                self.shift_after_splice(
                    insert_at,
                    0,
                    new_len,
                    insert_at,
                    insert_at,
                    Some((fix_index, true)),
                );
            }
            FixMode::Replace => {
                let old_len = fix.last - fix.first + 1;
                let new_len = fix.was.len();
                if new_len == 0 {
                    // Undoing an insertion removes any quote covering only those
                    // words rather than clamping it onto an unrelated neighbor.
                    self.drop_quotes_within(fix.first, fix.last);
                }
                let restored_end = fix.first + new_len;
                let has_saved_in_restored = fix
                    .saved_pending
                    .iter()
                    .any(|sp| sp.first < restored_end && sp.last >= fix.first);
                self.pending_moments.retain(|pm| {
                    if has_saved_in_restored && pm.first <= fix.last && pm.last >= fix.first {
                        return false;
                    }
                    !is_temp_marker_moment(pm, &fix, &self.words)
                });
                self.words.splice(fix.first..=fix.last, fix.was.clone());
                self.shift_after_splice(
                    fix.first,
                    old_len,
                    new_len,
                    fix.first,
                    fix.last,
                    Some((fix_index, false)),
                );
            }
        }
        for (at, hl) in &fix.removed_highlights {
            if let Some((_, existing)) = self.highlight_by_id_mut(&hl.id) {
                merge_highlight_fragment(existing, hl.first, hl.last, &hl.hidden);
            } else {
                let pos = (*at).min(self.highlights.len());
                self.highlights.insert(pos, hl.clone());
            }
        }
        for saved in &fix.saved_highlights {
            if let Some((_, hl)) = self.highlight_by_id_mut(&saved.id) {
                merge_highlight_fragment(hl, saved.first, saved.last, &saved.hidden);
            } else {
                // Quote is still held as a removed fragment in another remaining fix;
                // immediately activate this restored fragment with the held quote's
                // metadata so its hidden words stay masked between individual Undos.
                let held = self.fixes.iter().find_map(|other| {
                    other
                        .removed_highlights
                        .iter()
                        .find(|(_, hl)| hl.id == saved.id)
                });
                if let Some((at, rem)) = held {
                    let max_idx = self.words.len().saturating_sub(1);
                    let first = saved.first.min(max_idx);
                    let last = saved.last.min(max_idx).max(first);
                    let hidden: Vec<usize> = saved
                        .hidden
                        .iter()
                        .copied()
                        .filter(|&h| h < self.words.len())
                        .collect();
                    let active = Highlight {
                        id: rem.id.clone(),
                        first,
                        last,
                        checked: false,
                        heard: false,
                        labels: rem.labels.clone(),
                        note: rem.note.clone(),
                        hidden,
                    };
                    let pos = (*at).min(self.highlights.len());
                    self.highlights.insert(pos, active);
                }
            }
        }
        for pm in &fix.removed_pending {
            merge_pending_fragment(&mut self.pending_moments, pm, &self.words);
        }
        for saved in &fix.saved_pending {
            merge_pending_fragment(&mut self.pending_moments, saved, &self.words);
        }
        self.restore_quoted();
        self.drop_spread_hidden();
        Ok(fix)
    }

    fn drop_quotes_within(&mut self, first: usize, last: usize) {
        for (at, hl) in std::mem::take(&mut self.highlights).into_iter().enumerate() {
            if hl.first < first || hl.last > last {
                self.highlights.push(hl);
                continue;
            }
            hold_with_deletion(&mut self.fixes, at, hl);
        }
    }

    /// Each fix as the live words `start..end` and the engine words `from..to`
    /// they stand for, in order.
    fn engine_runs(&self) -> Vec<(usize, usize, usize, usize)> {
        let mut splices: Vec<_> = self.fixes.iter().map(fix_splice).collect();
        splices.sort_by_key(|&(start, end, _)| (start, end));
        let (mut live, mut engine) = (0, 0);
        splices
            .into_iter()
            .map(|(start, end, was)| {
                let from = engine + start.saturating_sub(live);
                (live, engine) = (end, from + was.len());
                (start, end, from, engine)
            })
            .collect()
    }

    /// Notes which of the live words in and beside an edit are shown. A
    /// word already under a fix is skipped: its mask may be the edit's own.
    fn record_shown(&mut self, rewritten: impl Iterator<Item = usize>) {
        let runs = self.engine_runs();
        for i in rewritten {
            if let (false, words) = engine_words(&runs, i) {
                if self.is_hidden(i) {
                    self.shown.remove(&words.start);
                } else {
                    self.shown.insert(words.start);
                }
            }
        }
    }

    /// Keeps hidden what a person hides now. Which engine word a rewritten one
    /// stands for is unknown, so all of its fix's stay hidden.
    fn forget_shown(&mut self, hidden: &[usize]) {
        let runs = self.engine_runs();
        for &i in hidden {
            for word in engine_words(&runs, i).1 {
                self.shown.remove(&word);
            }
        }
    }

    /// Shows again the restored words that only an edit's mask had covered.
    fn drop_spread_hidden(&mut self) {
        let runs = self.engine_runs();
        for hl in &mut self.highlights {
            hl.hidden.retain(|&i| {
                let (fixed, words) = engine_words(&runs, i);
                fixed || !self.shown.contains(&words.start)
            });
        }
    }

    /// Notes the engine's words under each quote not yet noted, while the fixes
    /// still say where those are.
    fn record_quoted(&mut self) {
        let runs = self.engine_runs();
        for hl in &self.highlights {
            if hl.id.is_empty() || self.quoted.contains_key(&hl.id) {
                continue;
            }
            // A deletion just before the quote is outside it, and so is one just
            // after, hence the two different comparisons.
            let first = match runs.iter().rfind(|r| r.1 <= hl.first || r.0 <= hl.first) {
                Some(&(_, end, _, to)) if end <= hl.first => to + hl.first - end,
                Some(&(_, _, from, _)) => from,
                None => hl.first,
            };
            let after = hl.last + 1;
            let after = match runs.iter().rfind(|r| r.0 < after) {
                Some(&(_, end, _, to)) if end <= after => to + after - end,
                Some(&(_, _, _, to)) => to,
                None => after,
            };
            if first < after {
                self.quoted.insert(hl.id.clone(), (first, after - 1));
            }
        }
    }

    /// Puts each quote back on its own engine words once no fix left touches
    /// them. While one does, the fix's words stay with the quote as they are.
    fn restore_quoted(&mut self) {
        let runs = self.engine_runs();
        for hl in &mut self.highlights {
            let Some(&(first, last)) = self.quoted.get(&hl.id) else {
                continue;
            };
            let touched = runs.iter().any(|&(_, _, from, to)| {
                if from == to {
                    // Added words, which may have joined the quote at an edge.
                    first <= from && from <= last + 1
                } else {
                    from <= last && first < to
                }
            });
            if touched {
                continue;
            }
            let before = runs.iter().rfind(|r| r.3 <= first);
            let live = before.map_or(first, |&(_, end, _, to)| end + first - to);
            let bounds = (live, live + last - first);
            if bounds.1 < self.words.len() && bounds != (hl.first, hl.last) {
                (hl.first, hl.last) = bounds;
                hl.checked = false;
                hl.heard = false;
            }
        }
    }

    /// Deletions that share a slot restore their words in list order, so the
    /// ones about to meet because `start..end` is going are put in text order.
    fn order_meeting_deletions(&mut self, start: usize, end: usize) {
        let (places, mut meeting): (Vec<usize>, Vec<Fix>) = self
            .fixes
            .iter()
            .enumerate()
            .filter(|(_, fx)| deletion_slot(fx).is_some_and(|at| (start..=end).contains(&at)))
            .map(|(index, fx)| (index, fx.clone()))
            .unzip();
        meeting.sort_by_key(deletion_slot);
        for (place, fix) in places.into_iter().zip(meeting) {
            self.fixes[place] = fix;
        }
    }

    fn shift_after_splice(
        &mut self,
        start: usize,
        old_len: usize,
        new_len: usize,
        line_first: usize,
        line_last: usize,
        undo_ctx: Option<(usize, bool)>,
    ) {
        let is_undo = undo_ctx.is_some();
        let old_end = start + old_len;
        let delta = new_len as isize - old_len as isize;
        let shift = |idx: usize| (idx as isize + delta).max(0) as usize;
        let new_words_len = self.words.len();

        if old_len > 0 && new_len == 0 {
            self.order_meeting_deletions(start, old_end);
        }

        for hl in &mut self.highlights {
            let hl_in_line = hl.first >= line_first && hl.last <= line_last;
            let edge_insert = !is_undo
                && old_len == 0
                && new_len > 0
                && hl_in_line
                && start >= line_first
                && start <= line_last + 1
                && (hl.first == start || hl.last + 1 == start);
            let touches = if old_len > 0 {
                hl.first < old_end && hl.last >= start
            } else if is_undo {
                hl.first < start && start <= hl.last
            } else {
                (hl.first < start && start <= hl.last) || edge_insert
            };
            if touches {
                hl.checked = false;
                hl.heard = false;
            }

            if new_words_len == 0 {
                hl.first = 0;
                hl.last = 0;
            } else if hl.first >= old_end {
                if old_len == 0 && edge_insert && hl.first == start {
                    // Keep hl.first at `start` so the prepended words join the quote.
                } else {
                    hl.first = shift(hl.first);
                }
            } else if hl.first >= start {
                hl.first = start.min(new_words_len - 1);
            }

            if new_words_len == 0 {
                hl.last = 0;
            } else if hl.last >= old_end || (old_len == 0 && edge_insert && hl.last + 1 == start) {
                hl.last = shift(hl.last);
            } else if hl.last >= start {
                hl.last = if new_len > 0 {
                    (start + new_len - 1).min(new_words_len - 1)
                } else {
                    start.saturating_sub(1).min(new_words_len - 1)
                };
            }
            if hl.first > hl.last && new_words_len > 0 {
                hl.first = hl.last;
            }

            let mut had_hidden_inside = false;
            let mut new_hidden = Vec::with_capacity(hl.hidden.len());
            for idx in hl.hidden.drain(..) {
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
        }

        if let Some(lw) = self.last_word {
            self.last_word = if new_words_len == 0 {
                None
            } else if lw >= old_end {
                Some(shift(lw).min(new_words_len - 1))
            } else if lw >= start {
                Some(start.min(new_words_len - 1))
            } else {
                Some(lw)
            };
        }

        for pm in &mut self.pending_moments {
            if new_words_len == 0 {
                pm.first = 0;
                pm.last = 0;
                continue;
            }
            if pm.first >= old_end {
                pm.first = shift(pm.first).min(new_words_len - 1);
            } else if pm.first >= start {
                pm.first = start.min(new_words_len - 1);
            }
            if pm.last >= old_end {
                pm.last = shift(pm.last).min(new_words_len - 1);
            } else if pm.last >= start {
                pm.last = if new_len > 0 {
                    (start + new_len - 1).min(new_words_len - 1)
                } else {
                    start.saturating_sub(1).min(new_words_len - 1)
                };
            }
            if pm.first > pm.last {
                pm.first = pm.last;
            }
        }

        for (i, existing) in self.fixes.iter_mut().enumerate() {
            let (live_start, live_end, orig_len) = {
                let (s, e, orig) = fix_splice(existing);
                (s, e, orig.len())
            };
            let is_zero_width = live_start == live_end;
            let snap_offset = orig_len as isize - live_end.saturating_sub(live_start) as isize;
            let (same_slot_older, same_slot_newer) = match undo_ctx {
                Some((undone_idx, true))
                    if is_zero_width && old_len == 0 && new_len > 0 && live_start == start =>
                {
                    let orig_idx = if i < undone_idx { i } else { i + 1 };
                    (orig_idx < undone_idx, orig_idx > undone_idx)
                }
                _ => (false, false),
            };
            let (snap_start, snap_end) = translate_snapshot_interval(
                live_start,
                live_end,
                orig_len,
                start,
                old_end,
                same_slot_newer,
            );
            let snap_words_len = (new_words_len as isize + snap_offset).max(0) as usize;
            let map_snap_bounds = |f: &mut usize, l: &mut usize| {
                if snap_words_len == 0 {
                    *f = 0;
                    *l = 0;
                    return;
                }
                if *f >= snap_end {
                    *f = shift(*f).min(snap_words_len - 1);
                } else if *f >= snap_start {
                    *f = snap_start.min(snap_words_len - 1);
                }
                if *l >= snap_end {
                    *l = shift(*l).min(snap_words_len - 1);
                } else if *l >= snap_start {
                    *l = if new_len > 0 {
                        (snap_start + new_len - 1).min(snap_words_len - 1)
                    } else {
                        snap_start.saturating_sub(1).min(snap_words_len - 1)
                    };
                }
                if *f > *l {
                    *f = *l;
                }
            };
            let map_snap_hidden = |hidden: &mut Vec<usize>| {
                let mut had_inside = false;
                let mut next = Vec::with_capacity(hidden.len());
                for idx in hidden.drain(..) {
                    if idx < snap_start {
                        next.push(idx);
                    } else if idx >= snap_end {
                        next.push(shift(idx));
                    } else {
                        had_inside = true;
                    }
                }
                if had_inside && new_len > 0 {
                    next.extend(snap_start..(snap_start + new_len));
                }
                next.sort_unstable();
                next.dedup();
                *hidden = next;
            };

            if same_slot_newer {
                existing.was = fix_splice(existing).2.to_vec();
                existing.mode = FixMode::DeleteAt;
                existing.first = (start + new_len).min(new_words_len);
                existing.last = existing.first;
            } else if same_slot_older {
                // Older sibling at the same deletion slot belongs before the
                // words just restored, so its slot stays put.
            } else if (existing.mode == FixMode::DeleteAfterAnchor
                || existing.mode == FixMode::DeleteBeforeAnchor)
                && old_len > 0
                && existing.first >= start
                && existing.first < old_end
            {
                // Anchor word disappeared or was replaced (e.g. an insertion or
                // multi-word replacement was undone before this deletion); convert
                // to DeleteAt so Undo restores to the exact slot.
                let was_after = existing.mode == FixMode::DeleteAfterAnchor;
                existing.was = match existing.mode {
                    FixMode::DeleteAfterAnchor => existing.was.iter().skip(1).cloned().collect(),
                    FixMode::DeleteBeforeAnchor => existing
                        .was
                        .iter()
                        .take(existing.was.len().saturating_sub(1))
                        .cloned()
                        .collect(),
                    _ => existing.was.clone(),
                };
                existing.mode = FixMode::DeleteAt;
                let slot = if was_after { start + new_len } else { start };
                existing.first = slot.min(new_words_len);
                existing.last = existing.first;
            } else if existing.first >= old_end {
                existing.first = shift(existing.first);
                existing.last = shift(existing.last);
            }
            for saved in &mut existing.saved_highlights {
                map_snap_bounds(&mut saved.first, &mut saved.last);
                map_snap_hidden(&mut saved.hidden);
            }
            for (_, rem) in &mut existing.removed_highlights {
                map_snap_bounds(&mut rem.first, &mut rem.last);
                map_snap_hidden(&mut rem.hidden);
            }
            for pm in &mut existing.removed_pending {
                map_snap_bounds(&mut pm.first, &mut pm.last);
            }
            if new_len == 0
                && old_len > 0
                && existing.mode == FixMode::Replace
                && existing.was.is_empty()
            {
                existing
                    .saved_pending
                    .retain(|pm| !(pm.first >= snap_start && pm.last < snap_end));
            }
            for pm in &mut existing.saved_pending {
                map_snap_bounds(&mut pm.first, &mut pm.last);
            }
        }
    }

    pub(crate) fn highlighted(&self, highlight: &Highlight) -> Result<&[Word]> {
        self.check_range(highlight.first, highlight.last)?;
        Ok(&self.words[highlight.first..=highlight.last])
    }
}

struct ComposedFixes {
    orig_was: Vec<Word>,
    min_first: usize,
    max_end: usize,
    components: Vec<(usize, usize, usize)>,
}

/// Keeps a quote whose live words are going, if a deletion still holds words of
/// its own, so that undoing the deletion brings it back. Call before the splice
/// that takes those words away: it moves the held bounds along with the fix's
/// other snapshots, which count as if that fix were undone.
fn hold_with_deletion(fixes: &mut [Fix], at: usize, hl: Highlight) {
    for fx in fixes {
        if let Some(saved) = fx.saved_highlights.iter().find(|s| s.id == hl.id) {
            let hl = held(hl, saved);
            fx.removed_highlights.push((at, hl));
            return;
        }
    }
}

/// `hl` as a deletion holds it: on the words it had before that deletion, and
/// to be heard again.
fn held(mut hl: Highlight, saved: &SavedHighlightSpan) -> Highlight {
    (hl.first, hl.last) = (saved.first, saved.last);
    hl.hidden.clone_from(&saved.hidden);
    hl.checked = false;
    hl.heard = false;
    hl
}

fn fix_splice(fx: &Fix) -> (usize, usize, &[Word]) {
    match fx.mode {
        FixMode::DeleteAfterAnchor => (fx.first + 1, fx.first + 1, fx.was.get(1..).unwrap_or(&[])),
        FixMode::DeleteBeforeAnchor => (
            fx.first,
            fx.first,
            &fx.was[..fx.was.len().saturating_sub(1)],
        ),
        FixMode::Replace | FixMode::DeleteAt => (fx.first, fix_end_exclusive(fx), &fx.was),
    }
}

/// The place among the live words where a fix that only removed words puts
/// them back.
fn deletion_slot(fx: &Fix) -> Option<usize> {
    let (start, end, _) = fix_splice(fx);
    (start == end).then_some(start)
}

/// Whether live word `i` is under one of `Review::engine_runs`, and the engine
/// words it stands for: its fix's, or else its own.
fn engine_words(runs: &[(usize, usize, usize, usize)], i: usize) -> (bool, Range<usize>) {
    if let Some(&(_, _, from, to)) = runs.iter().find(|r| r.0 <= i && i < r.1) {
        return (true, from..to);
    }
    let word = runs
        .iter()
        .rfind(|r| r.1 <= i)
        .map_or(i, |&(_, end, _, to)| to + i - end);
    (false, word..word + 1)
}

/// Translates an edit interval from live coordinates into a fix's restored
/// snapshot coordinates, preserving an explicit same-slot exception for newer
/// zero-width deletion siblings.
fn translate_snapshot_interval(
    live_start: usize,
    live_end: usize,
    orig_len: usize,
    other_start: usize,
    other_end: usize,
    is_same_slot_newer: bool,
) -> (usize, usize) {
    let offset = orig_len as isize - live_end.saturating_sub(live_start) as isize;
    if !is_same_slot_newer && other_start >= live_end {
        (
            (other_start as isize + offset).max(0) as usize,
            (other_end as isize + offset).max(0) as usize,
        )
    } else {
        (other_start, other_end)
    }
}

fn reconstruct_from_tagged_splices(
    words: &[Word],
    splices: &[(usize, usize, usize, &[Word])],
    abs_old_start: usize,
    abs_old_end: usize,
) -> (Vec<Word>, usize, usize) {
    let mut min_first = abs_old_start;
    let mut max_end = abs_old_end;
    for (_, s, e, _) in splices {
        min_first = min_first.min(*s);
        max_end = max_end.max(*e);
    }
    let mut orig = words[min_first..max_end].to_vec();
    for (_, s, e, restored) in splices {
        let rel_end = (e - min_first).min(orig.len());
        let rel_start = (s - min_first).min(rel_end);
        orig.splice(rel_start..rel_end, restored.iter().cloned());
    }
    (orig, min_first, max_end)
}

fn carry_rebased_snapshots(
    old_fx: Fix,
    others: &[(usize, usize, usize)],
    carried_saved: &mut Vec<SavedHighlightSpan>,
    carried_removed: &mut Vec<(usize, Highlight)>,
    carried_pending: &mut Vec<PendingMoment>,
    carried_saved_pending: &mut Vec<PendingMoment>,
) {
    for mut s in old_fx.saved_highlights {
        if let Some((mf, ml, mh)) = map_span_through_components(s.first, s.last, &s.hidden, others)
        {
            s.first = mf;
            s.last = ml;
            s.hidden = mh;
            carried_saved.push(s);
        }
    }
    for (at, mut hl) in old_fx.removed_highlights {
        if let Some((mf, ml, mh)) =
            map_span_through_components(hl.first, hl.last, &hl.hidden, others)
        {
            hl.first = mf;
            hl.last = ml;
            hl.hidden = mh;
            carried_removed.push((at, hl));
        }
    }
    for mut pm in old_fx.removed_pending {
        if let Some((mf, ml, _)) = map_span_through_components(pm.first, pm.last, &[], others) {
            pm.first = mf;
            pm.last = ml;
            carried_pending.push(pm);
        }
    }
    for mut pm in old_fx.saved_pending {
        if let Some((mf, ml, _)) = map_span_through_components(pm.first, pm.last, &[], others) {
            pm.first = mf;
            pm.last = ml;
            carried_saved_pending.push(pm);
        }
    }
}

fn map_span_through_components(
    first: usize,
    last: usize,
    hidden: &[usize],
    components: &[(usize, usize, usize)],
) -> Option<(usize, usize, Vec<usize>)> {
    let mut cur_first = first;
    let mut cur_last = last;
    let mut cur_hidden = hidden.to_vec();
    for &(span_start, span_end, orig_len) in components {
        let (nf, nl, nh) = map_span_to_original(
            cur_first,
            cur_last,
            &cur_hidden,
            span_start,
            span_end,
            orig_len,
        )?;
        cur_first = nf;
        cur_last = nl;
        cur_hidden = nh;
    }
    Some((cur_first, cur_last, cur_hidden))
}

fn map_span_to_original(
    first: usize,
    last: usize,
    hidden: &[usize],
    span_start: usize,
    span_end: usize,
    orig_len: usize,
) -> Option<(usize, usize, Vec<usize>)> {
    if orig_len == 0 && first >= span_start && last < span_end {
        return None;
    }
    let orig_end = span_start + orig_len;
    let span_len = span_end.saturating_sub(span_start);
    let delta = orig_len as isize - span_len as isize;
    let had_hidden_in_span = hidden.iter().any(|&h| h >= span_start && h < span_end);
    let mut mapped_hidden: Vec<usize> = hidden
        .iter()
        .filter(|&&h| h < span_start || h >= span_end)
        .map(|&h| {
            if h >= span_end {
                (h as isize + delta).max(0) as usize
            } else {
                h
            }
        })
        .collect();
    if had_hidden_in_span && orig_len > 0 {
        mapped_hidden.extend(span_start..orig_end);
    }
    mapped_hidden.sort_unstable();
    mapped_hidden.dedup();
    let mapped_first = if first >= span_start && first < span_end {
        span_start
    } else if first >= span_end {
        (first as isize + delta).max(0) as usize
    } else {
        first
    };
    let mapped_last = if last >= span_start && last < span_end {
        orig_end.saturating_sub(1).max(mapped_first)
    } else if last >= span_end {
        (last as isize + delta).max(mapped_first as isize) as usize
    } else {
        last.max(mapped_first)
    };
    Some((mapped_first, mapped_last, mapped_hidden))
}

fn fix_end_exclusive(fx: &Fix) -> usize {
    if fx.mode == FixMode::DeleteAt {
        fx.first
    } else {
        fx.last + 1
    }
}

fn merge_highlight_fragment(target: &mut Highlight, first: usize, last: usize, hidden: &[usize]) {
    target.first = target.first.min(first);
    target.last = target.last.max(last);
    // Merge restored masks with any newer masks added after deletion
    // so Undo never exposes a newly hidden word.
    target.hidden.extend(hidden.iter().copied());
    target.hidden.sort_unstable();
    target.hidden.dedup();
    target.checked = false;
    target.heard = false;
}

fn is_temp_marker_span(
    pm: &PendingMoment,
    first: usize,
    last: usize,
    was: &[Word],
    words: &[Word],
) -> bool {
    if pm.first < first || pm.last > last {
        return false;
    }
    if was.is_empty() {
        return true;
    }
    pm.score == Some(0.0)
        || words[first..=last]
            .iter()
            .any(|w| crate::marks::is_inaudible_word(&w.text))
}

fn is_temp_marker_moment(pm: &PendingMoment, fix: &Fix, words: &[Word]) -> bool {
    if fix.mode != FixMode::Replace {
        return false;
    }
    is_temp_marker_span(pm, fix.first, fix.last, &fix.was, words)
}

fn same_turn(words: &[Word], a: usize, b: usize) -> bool {
    let (lo, hi) = (a.min(b), a.max(b));
    if hi >= words.len() {
        return false;
    }
    words[lo..=hi].windows(2).all(|pair| {
        pair[0].speaker == pair[1].speaker
            && (pair[0].speaker.is_some() || pair[0].segment == pair[1].segment)
    })
}

fn merge_pending_fragment(
    moments: &mut Vec<PendingMoment>,
    incoming: &PendingMoment,
    words: &[Word],
) {
    if let Some(existing) = moments.iter_mut().find(|pm| {
        pm.source == incoming.source
            && same_turn(
                words,
                pm.first.min(incoming.first),
                pm.last.max(incoming.last),
            )
            && (pm.time_ms == incoming.time_ms
                || (pm.last.saturating_add(1) >= incoming.first
                    && incoming.last.saturating_add(1) >= pm.first))
    }) {
        existing.first = existing.first.min(incoming.first);
        existing.last = existing.last.max(incoming.last);
        existing.time_ms = existing.time_ms.min(incoming.time_ms);
        existing.score = match (existing.score, incoming.score) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
    } else {
        moments.push(incoming.clone());
    }
}

fn remove_added_index(added: &mut Vec<usize>, removed: usize) {
    added.retain(|&a| a != removed);
    for a in added.iter_mut() {
        if *a > removed {
            *a -= 1;
        }
    }
}

fn fix_overlaps(fx: &Fix, start: usize, end: usize) -> bool {
    let fx_end = fix_end_exclusive(fx);
    if start == end {
        fx.first <= start && start <= fx_end
    } else if fx.mode == FixMode::DeleteAt {
        start <= fx.first && fx.first <= end
    } else {
        fx.first < end && fx_end > start
    }
}

struct Hunk {
    old_start: usize,
    old_end: usize,
    new_start: usize,
    new_end: usize,
}

/// Computes maximal differing hunks between `old` and `new` by trimming equal
/// ends first and running linear-space LCS on the middle slice so an edit in
/// an 8,000-word turn stays fast and small in memory.
fn diff_hunks(old: &[Word], new: &[&str]) -> Vec<Hunk> {
    let mut prefix = 0;
    while prefix < old.len() && prefix < new.len() && old[prefix].text == new[prefix] {
        prefix += 1;
    }
    let mut old_end = old.len();
    let mut new_end = new.len();
    while old_end > prefix && new_end > prefix && old[old_end - 1].text == new[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
    }
    if prefix == old_end && prefix == new_end {
        return Vec::new();
    }

    let old_mid: Vec<&str> = old[prefix..old_end]
        .iter()
        .map(|w| w.text.as_str())
        .collect();
    let new_mid = &new[prefix..new_end];
    let mut matches = Vec::new();
    hirschberg_lcs(&old_mid, new_mid, prefix, prefix, &mut matches);

    let mut hunks = Vec::new();
    let (mut prev_old, mut prev_new) = (prefix, prefix);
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
    if prev_old < old_end || prev_new < new_end {
        hunks.push(Hunk {
            old_start: prev_old,
            old_end,
            new_start: prev_new,
            new_end,
        });
    }
    hunks
}

/// Linear-space Hirschberg LCS returning matched `(old_idx, new_idx)` pairs.
pub(crate) fn hirschberg_lcs(
    a: &[&str],
    b: &[&str],
    a_off: usize,
    b_off: usize,
    out: &mut Vec<(usize, usize)>,
) {
    let m = a.len();
    let n = b.len();
    if m == 0 || n == 0 {
        return;
    }
    if m == 1 {
        if let Some(j) = b.iter().position(|&x| x == a[0]) {
            out.push((a_off, b_off + j));
        }
        return;
    }
    if n == 1 {
        if let Some(i) = a.iter().position(|&x| x == b[0]) {
            out.push((a_off + i, b_off));
        }
        return;
    }
    let mid = m / 2;
    let l1 = lcs_len_row(&a[..mid], b, false);
    let l2 = lcs_len_row(&a[mid..], b, true);
    let mut split = 0;
    let mut best = 0;
    for j in 0..=n {
        let score = l1[j] + l2[n - j];
        if score >= best {
            best = score;
            split = j;
        }
    }
    hirschberg_lcs(&a[..mid], &b[..split], a_off, b_off, out);
    hirschberg_lcs(&a[mid..], &b[split..], a_off + mid, b_off + split, out);
}

fn lcs_len_row(a: &[&str], b: &[&str], reverse: bool) -> Vec<usize> {
    let n = b.len();
    let mut prev = vec![0usize; n + 1];
    let mut curr = vec![0usize; n + 1];
    for ai in 0..a.len() {
        let aw = if reverse { a[a.len() - 1 - ai] } else { a[ai] };
        curr[0] = 0;
        for bj in 0..n {
            let bw = if reverse { b[n - 1 - bj] } else { b[bj] };
            curr[bj + 1] = if aw == bw {
                prev[bj] + 1
            } else {
                prev[bj + 1].max(curr[bj])
            };
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev
}

/// Index of the word whose speaker and segment inserted words inherit,
/// preferring the edited line (`line_first..=line_last`) over an adjacent speaker.
fn insertion_anchor(
    words: &[Word],
    at: usize,
    line_first: usize,
    line_last: usize,
) -> Option<usize> {
    let prev = at.checked_sub(1).filter(|&i| i < words.len());
    let next = (at < words.len()).then_some(at);
    if at <= line_first {
        (line_first < words.len())
            .then_some(line_first)
            .or(next)
            .or(prev)
    } else {
        let idx = (at - 1).min(line_last);
        (idx < words.len()).then_some(idx).or(prev).or(next)
    }
}

/// Time span, speaker, and segment for inserted words.
fn insertion_span(
    words: &[Word],
    at: usize,
    line_first: usize,
    line_last: usize,
) -> (u64, u64, Option<String>, u32) {
    let prev = at.checked_sub(1).and_then(|i| words.get(i));
    let next = words.get(at);
    let attr = insertion_anchor(words, at, line_first, line_last).and_then(|i| words.get(i));
    let (speaker, segment) = attr
        .map(|w| (w.speaker.clone(), w.segment))
        .unwrap_or((None, 0));
    let (start, end) = match (prev, next) {
        (Some(p), Some(n)) if n.start_ms > p.end_ms => (p.end_ms, n.start_ms),
        (Some(p), _) => (p.end_ms.saturating_sub(100).max(p.start_ms), p.end_ms),
        (None, Some(n)) => (n.start_ms, n.start_ms.saturating_add(100).min(n.end_ms)),
        (None, None) => (0, 0),
    };
    (start, end, speaker, segment)
}

fn spread_words(
    texts: &[&str],
    start_ms: u64,
    end_ms: u64,
    speaker: Option<String>,
    segment: u32,
) -> Vec<Word> {
    let spans = spread(
        texts,
        Offsets {
            from: start_ms,
            to: end_ms,
        },
    );
    texts
        .iter()
        .zip(spans)
        .map(|(text, span)| Word {
            text: (*text).to_string(),
            start_ms: span.from,
            end_ms: span.to.max(span.from),
            segment,
            speaker: speaker.clone(),
            p: None,
            speaker_source: None,
            speaker_unsure: false,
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
            next_highlight_id: 1,
            last_word: None,
            pending_moments: Vec::new(),
            ..Review::default()
        }
    }

    fn shown(review: &Review) -> Vec<(Option<&str>, String)> {
        review
            .turns()
            .iter()
            .map(|t| (t.speaker, t.text()))
            .collect()
    }

    /// Intent: undoing combined edits restores a quote to its original word
    /// boundaries.
    #[test]
    fn undo_puts_a_quote_back_on_its_own_words() {
        // A deletion beside the quote and a repeat in its place become one fix.
        let mut review = jfk();
        review.words.truncate(6);
        let quote = review.add_highlight(2, 2).unwrap();
        review
            .replace_words(0, 5, "And so, my Americans, ask")
            .unwrap();
        review
            .replace_words(0, 4, "And so, my my Americans, ask")
            .unwrap();
        review.undo_fix(0).unwrap();
        let restored = &review.highlights[quote];
        assert_eq!((restored.first, restored.last), (2, 2));

        // Two fixes, the older undone first: the newer one saw the quote widened.
        let mut review = jfk();
        review.words.truncate(6);
        let quote = review.add_highlight(2, 3).unwrap();
        review
            .replace_words(0, 5, "And so, my dear friends, ask")
            .unwrap();
        review
            .replace_words(0, 5, "And so, dear friends, ask")
            .unwrap();
        review.undo_fix(0).unwrap();
        review.undo_fix(0).unwrap();
        let restored = &review.highlights[quote];
        assert_eq!((restored.first, restored.last), (2, 3));
    }

    /// Intent: undoing every edit keeps each quote that was there before them.
    #[test]
    fn undo_keeps_a_quote_left_on_added_words() {
        // In each, an added word joins the quote and the quote's own words are
        // then deleted, so for a while it stands on the added word alone.
        let cases: [((usize, usize), &[&str]); 4] = [
            // The addition is undone first, after or before the quoted word.
            (
                (2, 2),
                &[
                    "And so, about my fellow Americans, ask",
                    "And so, about fellow Americans, ask",
                ],
            ),
            (
                (2, 2),
                &[
                    "And so, my about fellow Americans, ask",
                    "And so, about fellow Americans, ask",
                ],
            ),
            // The added word is deleted too, while the first deletion stands.
            (
                (2, 3),
                &[
                    "And so, my fellow fellow Americans, ask",
                    "And so, fellow Americans, ask",
                    "And so, Americans, ask",
                ],
            ),
            // The added word is deleted by an edit that absorbs that deletion.
            (
                (1, 2),
                &[
                    "And about so, my fellow Americans, ask",
                    "And about fellow Americans, ask",
                    "And fellow Americans, ask",
                ],
            ),
        ];
        for ((first, last), lines) in cases {
            let mut review = jfk();
            review.words.truncate(6);
            let words = review.words.clone();
            let quote = review.add_highlight(first, last).unwrap();
            review.set_hidden(quote, vec![first]).unwrap();
            review.highlights[quote].labels = vec!["Greeting".into()];
            review.highlights[quote].note = "Opening words".into();
            let original = review.highlights.clone();
            for line in lines {
                review
                    .replace_words(0, review.words.len() - 1, line)
                    .unwrap();
            }
            while !review.fixes.is_empty() {
                review.undo_fix(0).unwrap();
            }
            assert_eq!(review.words, words, "{lines:?}");
            assert_eq!(review.highlights, original, "{lines:?}");
        }
    }

    /// Intent: Undo restores the hidden words a quote had, without unmasking
    /// anything the person hid afterwards.
    #[test]
    fn undo_hides_what_the_quote_hid_and_what_was_hidden_since() {
        let edit = |review: &mut Review, text: &str| {
            let last = review.words.len() - 1;
            review.replace_words(0, last, text).unwrap();
        };
        // "my" is hidden, then rewritten together with its neighbour.
        let mut review = jfk();
        review.words.truncate(6);
        let quote = review.add_highlight(2, 3).unwrap();
        review.set_hidden(quote, vec![2]).unwrap();
        edit(&mut review, "And so, our dear Americans, ask");
        edit(&mut review, "And so, our our dear Americans, ask");
        review.undo_fix(0).unwrap();
        assert!(review.fixes.is_empty());
        assert_eq!(review.highlights[quote].hidden, [2]);

        // The word a deletion is anchored on was never typed over itself.
        let mut review = jfk();
        review.words.truncate(6);
        let quote = review.add_highlight(0, 4).unwrap();
        review.set_hidden(quote, vec![3]).unwrap();
        edit(&mut review, "And so, fellow Americans, ask");
        edit(&mut review, "And well so, fellow Americans, ask");
        edit(&mut review, "And well then dear Americans, ask");
        while !review.fixes.is_empty() {
            review.undo_fix(0).unwrap();
        }
        assert_eq!(review.highlights[quote].hidden, [3]);

        // Hidden between two deletions, then taken out by the second.
        let mut review = jfk();
        review.words.truncate(6);
        let quote = review.add_highlight(1, 4).unwrap();
        edit(&mut review, "And so, my Americans, ask");
        review.toggle_hidden(quote, 3).unwrap();
        edit(&mut review, "And so, ask");
        while !review.fixes.is_empty() {
            review.undo_fix(0).unwrap();
        }
        assert!(review.highlights[quote].hidden.contains(&4));

        // Hidden only after the rewrite, so which of the old words it names is
        // unknown and both stay hidden.
        let mut review = jfk();
        review.words.truncate(6);
        let quote = review.add_highlight(2, 3).unwrap();
        edit(&mut review, "And so, our dear Americans, ask");
        review.toggle_hidden(quote, 3).unwrap();
        edit(&mut review, "And so, our our dear Americans, ask");
        review.undo_fix(0).unwrap();
        assert!(review.fixes.is_empty());
        assert_eq!(review.highlights[quote].hidden, [2, 3]);
    }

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

    #[test]
    fn only_two_labelled_turns_have_a_speaker_boundary() {
        let mut review = jfk();
        assert_eq!(review.boundary_ms(0), None);
        review.assign_speaker(0, 4, Some("1")).unwrap();
        assert_eq!(review.boundary_ms(0), None);
        review.assign_speaker(5, 21, Some("2")).unwrap();
        assert!(review.boundary_ms(0).is_some());
    }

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

        let early = [(298_850, 298_950), (299_050, 299_150)];
        let late = [(299_020, 299_120), (299_220, 299_320)];
        assert_eq!(merged(&early, &late), "no no");
        assert_eq!(merged(&late, &early), "no no");
    }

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

    /// Intent: legacy transcripts load with defaults and stable IDs, malformed
    /// JSON errors, and Review::fresh ignores old edits without touching raw.
    #[test]
    fn old_transcript_loads_and_fresh_ignores_old_review() {
        let dir = tempfile::tempdir().unwrap();
        let raw = r#"{"words":[{"text":"hello","start_ms":100,"end_ms":400,"segment":0}]}"#;
        let old = r#"{"words":[{"text":"edited","start_ms":100,"end_ms":400,"segment":0,"speaker":"1"}],"highlights":[{"first":0,"last":0,"checked":true}]}"#;
        std::fs::write(dir.path().join(RAW_FILE), raw).unwrap();
        std::fs::write(dir.path().join(REVIEWED_FILE), old).unwrap();

        let review = Review::load(dir.path()).unwrap();
        assert_eq!(review.words[0].p, None);
        assert_eq!(review.highlights[0].id, "q-1");
        assert!(review.highlights[0].checked);
        assert!(!review.highlights[0].heard);

        let fresh = Review::fresh(dir.path()).unwrap();
        assert_eq!(fresh.words[0].text, "hello");
        assert!(fresh.highlights.is_empty());
        assert!(fresh.fixes.is_empty());

        review.save(dir.path()).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join(RAW_FILE)).unwrap(),
            raw
        );

        std::fs::write(dir.path().join(REVIEWED_FILE), "{bad json").unwrap();
        assert!(Review::load(dir.path()).is_err());
    }

    /// Intent: editing A -> B -> C composes against engine word A so one Undo
    /// restores A, and prepending to speaker 2 keeps speaker 2 attribution.
    #[test]
    fn editing_twice_keeps_engine_origin_and_prepends_inherit_line_speaker() {
        let mut review = jfk();
        review.assign_speaker(0, 1, Some("1")).unwrap();
        review.assign_speaker(2, 5, Some("2")).unwrap();
        let orig_my = review.words[2].clone();
        let hl = review.add_highlight(2, 4).unwrap();
        review.set_heard(hl).unwrap();
        review.set_checked(hl, true).unwrap();
        review.set_heard(hl).unwrap();

        // Prepend to speaker 2's line (starting at index 2); adjacent speaker-1 quote stays locked.
        let s1_hl = review.add_highlight(0, 1).unwrap();
        review.set_heard(s1_hl).unwrap();
        review.set_checked(s1_hl, true).unwrap();
        let ins = review
            .replace_words(2, 5, "Well my fellow Americans, ask")
            .unwrap();
        assert_eq!(review.words[2].speaker.as_deref(), Some("2"));
        assert!(!review.highlights[hl].checked);
        assert!(!review.highlights[hl].heard);
        assert_eq!(review.highlights[hl].first, 2);
        assert!(review.highlights[s1_hl].checked);
        assert_eq!(
            (
                review.highlights[s1_hl].first,
                review.highlights[s1_hl].last
            ),
            (0, 1)
        );
        review.undo_fix(ins[0]).unwrap();
        assert_eq!(review.words[2].text, orig_my.text);

        // Edit A -> B then B -> C: Undo must restore original A.
        assert!(review.replace_words(2, 4, "   ").is_err());
        review
            .replace_words(2, 4, "your fellow Americans,")
            .unwrap();
        let f2 = review.replace_words(2, 4, "our fellow Americans,").unwrap();
        assert_eq!(review.fixes.len(), 1);
        assert_eq!(review.fixes[0].was[0].text, "my");
        review.undo_fix(f2[0]).unwrap();
        assert_eq!(review.words[2].text, "my");
        assert_eq!(review.words[2].start_ms, orig_my.start_ms);

        // Replace B -> X then delete X: Undo must restore B (never drop it).
        review.replace_words(2, 4, "our fellow Americans,").unwrap();
        let del_x = review.replace_words(2, 4, "fellow Americans,").unwrap();
        assert_eq!(review.words[2].text, "fellow");
        review.undo_fix(del_x[0]).unwrap();
        assert_eq!(review.words[2].text, "my");
        assert_eq!(review.words[2].start_ms, orig_my.start_ms);
    }

    /// Intent: deleting a quoted word retains quote metadata without masking its
    /// neighbor, and undoing restores exact bounds and hidden index without
    /// expanding an unrelated anchor quote.
    #[test]
    fn deletion_and_undo_preserve_anchor_and_quote_state() {
        let mut review = jfk();
        let anchor_hl = review.add_highlight(0, 0).unwrap();
        review.set_heard(anchor_hl).unwrap();
        review.set_checked(anchor_hl, true).unwrap();
        let victim_hl = review.add_highlight(1, 1).unwrap();
        review.highlights[victim_hl].labels.push("Cost".into());
        review.set_note(victim_hl, "keep me").unwrap();
        review.set_hidden(victim_hl, vec![1]).unwrap();
        review.set_last_word(Some(4)).unwrap();

        // Deleting the only word of victim_hl keeps it in removed_highlights
        // rather than attaching its labels/note to anchor word "And".
        let del = review.replace_words(0, 3, "And my fellow").unwrap();
        assert_eq!(review.highlights.len(), 1);
        assert_eq!(review.highlights[0].id, "q-1");
        assert_eq!(review.fixes[del[0]].removed_highlights[0].1.id, "q-2");
        assert_eq!(review.masked_words()[1].text, "my");
        assert_eq!(review.last_word, Some(3));

        review.undo_fix(del[0]).unwrap();
        assert_eq!(review.highlights.len(), 2);
        assert_eq!(
            (
                review.highlights[anchor_hl].first,
                review.highlights[anchor_hl].last
            ),
            (0, 0)
        );
        assert!(review.highlights[anchor_hl].checked);
        assert_eq!(review.words[1].text, "so,");
        assert_eq!(review.highlights[victim_hl].labels, vec!["Cost"]);
        assert_eq!(review.highlights[victim_hl].note, "keep me");
        assert_eq!(review.highlights[victim_hl].hidden, vec![1]);
        assert_eq!(review.masked_words()[1].text, "[name]");
        assert_eq!(review.masked_words()[2].text, "my");
        assert_eq!(review.last_word, Some(4));

        // Multi-edit mask restoration: delete hidden word 2 ("my"), prepend "Well",
        // then undo the deletion: "my" returns at index 3 and stays masked while "so," stays unmasked.
        let mut r2 = jfk();
        let h2 = r2.add_highlight(0, 4).unwrap();
        r2.set_hidden(h2, vec![2]).unwrap();
        let d2 = r2.replace_words(0, 4, "And so, fellow Americans,").unwrap();
        r2.replace_words(0, 3, "Well And so, fellow").unwrap();
        r2.undo_fix(d2[0]).unwrap();
        assert_eq!(r2.words[3].text, "my");
        assert_eq!(r2.masked_words()[3].text, "[name]");
        assert_eq!(r2.masked_words()[2].text, "so,");
    }

    /// Intent: deleting the last word after replacing it (A B -> A X -> A),
    /// replacing B with X Y Z then deleting Z (A B C -> A X Y Z C -> A X Y C -> Undo),
    /// and deleting B then replacing A -> X all restore the full original Word list.
    #[test]
    fn composed_delete_at_end_and_partial_multiword_restore_original() {
        let mut review = jfk();
        review.words.truncate(2);
        let orig_ab = review.words.clone();
        review.replace_words(0, 1, "And X").unwrap();
        let del = review.replace_words(0, 1, "And").unwrap();
        review.undo_fix(del[0]).unwrap();
        assert_eq!(review.words, orig_ab);

        let mut r2 = jfk();
        r2.words.truncate(3);
        let orig_words2 = r2.words.clone();
        r2.replace_words(0, 2, "And X Y Z my").unwrap();
        let del2 = r2.replace_words(0, 4, "And X Y my").unwrap();
        review_assert_text(&r2, &["And", "X", "Y", "my"]);
        r2.undo_fix(del2[0]).unwrap();
        assert_eq!(r2.words, orig_words2);

        // Delete B then replace A -> X: Undo must restore full A B C without losing A.
        let mut r3 = jfk();
        r3.words.truncate(3);
        let orig_words3 = r3.words.clone();
        r3.replace_words(0, 2, "And my").unwrap();
        let rep = r3.replace_words(0, 1, "X my").unwrap();
        review_assert_text(&r3, &["X", "my"]);
        r3.undo_fix(rep[0]).unwrap();
        assert_eq!(r3.words, orig_words3);

        // Deleting B from A B C, hiding C, then undoing deletion keeps C masked.
        let mut r4 = jfk();
        r4.words.truncate(3);
        let q4 = r4.add_highlight(0, 2).unwrap();
        let d4 = r4.replace_words(0, 2, "And my").unwrap();
        r4.set_hidden(q4, vec![1]).unwrap();
        r4.undo_fix(d4[0]).unwrap();
        assert_eq!(r4.masked_words()[2].text, "[name]");

        // Inserting X, labeling only X, then undoing insertion drops the quote
        // instead of clamping it onto neighbor A.
        let mut r5 = jfk();
        r5.words.truncate(2);
        let ins5 = r5.replace_words(0, 1, "And X so,").unwrap();
        r5.add_highlight(1, 1).unwrap();
        r5.undo_fix(ins5[0]).unwrap();
        assert!(r5.highlights.is_empty());

        // Bad saved fix ranges return Err instead of panicking or overflowing.
        let mut bad = jfk();
        bad.fixes.push(Fix {
            first: 0,
            last: usize::MAX,
            was: Vec::new(),
            mode: FixMode::Replace,
            saved_highlights: Vec::new(),
            removed_highlights: Vec::new(),
            removed_pending: Vec::new(),
            saved_pending: Vec::new(),
            picked: false,
        });
        assert!(bad.replace_words(0, 1, "And now").is_err());
        let dir = tempfile::tempdir().unwrap();
        let raw = r#"{"words":[{"text":"hello","start_ms":100,"end_ms":400,"segment":0}]}"#;
        std::fs::write(dir.path().join(RAW_FILE), raw).unwrap();
        bad.save(dir.path()).unwrap();
        assert!(Review::load(dir.path()).is_err());

        // Canceled insertion (insert X, label X, delete X via replace_words)
        // must not leave an orphan quote attached to B.
        let mut r6 = jfk();
        r6.words.truncate(2);
        r6.replace_words(0, 1, "And X so,").unwrap();
        r6.add_highlight(1, 1).unwrap();
        r6.replace_words(0, 2, "And so,").unwrap();
        assert!(r6.highlights.is_empty());
        assert!(r6.fixes.is_empty());

        // Insert X into A B C, quote/hide B, delete B, undo insertion BEFORE deletion:
        // deletion must rebase from disappearing anchor X onto DeleteAt so Undo restores B.
        let mut r7 = jfk();
        r7.words.truncate(3);
        let orig_r7 = r7.words.clone();
        let ins7 = r7.replace_words(0, 2, "And X so, my").unwrap();
        let q7 = r7.add_highlight(2, 2).unwrap();
        r7.set_hidden(q7, vec![2]).unwrap();
        let del7 = r7.replace_words(0, 3, "And X my").unwrap();
        assert_eq!(del7, vec![1]);
        r7.undo_fix(ins7[0]).unwrap();
        // After removing fix 0, the rebased deletion fix is now at index 0.
        r7.undo_fix(0).unwrap();
        assert_eq!(r7.words, orig_r7);
        assert_eq!(r7.masked_words()[1].text, "[name]");
        assert_eq!(r7.masked_words()[2].text, "my");

        // Quote A B C, hide B, replace B -> X Y Z, delete Z, undo composed fix:
        // words return to A B C with only B masked (never spilling onto C).
        let mut r8 = jfk();
        r8.words.truncate(3);
        let orig_r8 = r8.words.clone();
        let q8 = r8.add_highlight(0, 2).unwrap();
        r8.set_hidden(q8, vec![1]).unwrap();
        r8.replace_words(0, 2, "And X Y Z my").unwrap();
        let d8 = r8.replace_words(0, 4, "And X Y my").unwrap();
        r8.undo_fix(d8[0]).unwrap();
        assert_eq!(r8.words, orig_r8);
        assert_eq!((r8.highlights[q8].first, r8.highlights[q8].last), (0, 2));
        assert_eq!(r8.masked_words()[1].text, "[name]");
        assert_eq!(r8.masked_words()[2].text, "my");

        // Replace A -> X Y before B C, quote/hide B, delete B, undo X Y replacement
        // then undo deletion: anchor Y was replaced, so B must return at index 1 masked.
        let mut r9 = jfk();
        r9.words.truncate(3);
        let orig_r9 = r9.words.clone();
        let rep9 = r9.replace_words(0, 2, "X Y so, my").unwrap();
        let q9 = r9.add_highlight(2, 2).unwrap();
        r9.set_hidden(q9, vec![2]).unwrap();
        let del9 = r9.replace_words(0, 3, "X Y my").unwrap();
        r9.undo_fix(rep9[0]).unwrap();
        assert_eq!(del9, vec![1]);
        r9.undo_fix(0).unwrap();
        assert_eq!(r9.words, orig_r9);
        assert_eq!(r9.masked_words()[1].text, "[name]");
        assert_eq!(r9.masked_words()[2].text, "my");

        // Quote A B C, hide B, replace B -> X, delete X, undo: B stays masked.
        let mut r10 = jfk();
        r10.words.truncate(3);
        let orig_r10 = r10.words.clone();
        let q10 = r10.add_highlight(0, 2).unwrap();
        r10.set_hidden(q10, vec![1]).unwrap();
        r10.replace_words(0, 2, "And X my").unwrap();
        let d10 = r10.replace_words(0, 2, "And my").unwrap();
        r10.undo_fix(d10[0]).unwrap();
        assert_eq!(r10.words, orig_r10);
        assert_eq!(
            (r10.highlights[q10].first, r10.highlights[q10].last),
            (0, 2)
        );
        assert_eq!(r10.masked_words()[1].text, "[name]");
        assert_eq!(r10.masked_words()[2].text, "my");

        // Quote and hide B C in A B C D, replace B C -> X, delete X, undo:
        // removed quote must map back to 1..=2 with both B and C masked.
        let mut r11 = jfk();
        r11.words.truncate(4);
        let orig_r11 = r11.words.clone();
        let q11 = r11.add_highlight(1, 2).unwrap();
        r11.set_hidden(q11, vec![1, 2]).unwrap();
        r11.replace_words(0, 3, "And X fellow").unwrap();
        let d11 = r11.replace_words(0, 2, "And fellow").unwrap();
        r11.undo_fix(d11[0]).unwrap();
        assert_eq!(r11.words, orig_r11);
        assert_eq!((r11.highlights[0].first, r11.highlights[0].last), (1, 2));
        assert_eq!(r11.masked_words()[1].text, "[name]");
        assert_eq!(r11.masked_words()[2].text, "[name]");

        // Neighboring quote preservation: quote/label/hide C alone in A B C D,
        // replace B -> X, delete X C together, undo: quote stays on C alone (2..=2).
        let mut r12 = jfk();
        r12.words.truncate(4);
        let orig_r12 = r12.words.clone();
        let q12 = r12.add_highlight(2, 2).unwrap();
        r12.highlights[q12].labels.push("Privacy".into());
        r12.set_hidden(q12, vec![2]).unwrap();
        r12.replace_words(0, 3, "And X my fellow").unwrap();
        let d12 = r12.replace_words(0, 3, "And fellow").unwrap();
        r12.undo_fix(d12[0]).unwrap();
        assert_eq!(r12.words, orig_r12);
        assert_eq!((r12.highlights[0].first, r12.highlights[0].last), (2, 2));
        assert_eq!(r12.highlights[0].labels, vec!["Privacy"]);
        assert_eq!(r12.masked_words()[1].text, "so,");
        assert_eq!(r12.masked_words()[2].text, "[name]");

        // Expand B -> X Y in A B C D, quote/hide C, delete C, then delete X Y and undo:
        // carried removed quote must rebase from index 3 back to C at index 2 (not D at 3).
        let mut r13 = jfk();
        r13.words.truncate(4);
        let orig_r13 = r13.words.clone();
        r13.replace_words(0, 3, "And X Y my fellow").unwrap();
        let q13 = r13.add_highlight(3, 3).unwrap();
        r13.set_hidden(q13, vec![3]).unwrap();
        r13.replace_words(0, 4, "And X Y fellow").unwrap();
        let d13 = r13.replace_words(0, 3, "And fellow").unwrap();
        r13.undo_fix(d13[0]).unwrap();
        assert_eq!(r13.words, orig_r13);
        assert_eq!((r13.highlights[0].first, r13.highlights[0].last), (2, 2));
        assert_eq!(r13.masked_words()[2].text, "[name]");
        assert_eq!(r13.masked_words()[3].text, "fellow");

        // Insert X into A B C, label X alone, delete X B together, undo:
        // zero-original component drops X's quote rather than attaching it to B.
        let mut r14 = jfk();
        r14.words.truncate(3);
        let orig_r14 = r14.words.clone();
        r14.replace_words(0, 2, "And X so, my").unwrap();
        r14.add_highlight(1, 1).unwrap();
        let d14 = r14.replace_words(0, 3, "And my").unwrap();
        r14.undo_fix(d14[0]).unwrap();
        assert_eq!(r14.words, orig_r14);
        assert!(r14.highlights.is_empty());

        // Delete A from A B C, prepend X to B C, undo: restores full A B C.
        let mut r15 = jfk();
        r15.words.truncate(3);
        let orig_r15 = r15.words.clone();
        r15.replace_words(0, 2, "so, my").unwrap();
        let prep15 = r15.replace_words(0, 1, "X so, my").unwrap();
        r15.undo_fix(prep15[0]).unwrap();
        assert_eq!(r15.words, orig_r15);

        // Quote/hide B in A B C D, delete B then C separately, delete A, undo:
        // restores A B C D in original order with B masked and C unmasked.
        let mut r16 = jfk();
        r16.words.truncate(4);
        let orig_r16 = r16.words.clone();
        let q16 = r16.add_highlight(1, 1).unwrap();
        r16.set_hidden(q16, vec![1]).unwrap();
        r16.replace_words(0, 3, "And my fellow").unwrap();
        r16.replace_words(0, 2, "And fellow").unwrap();
        let d16 = r16.replace_words(0, 1, "fellow").unwrap();
        r16.undo_fix(d16[0]).unwrap();
        assert_eq!(r16.words, orig_r16);
        assert_eq!((r16.highlights[0].first, r16.highlights[0].last), (1, 1));
        assert_eq!(r16.masked_words()[1].text, "[name]");
        assert_eq!(r16.masked_words()[2].text, "my");
    }

    /// Intent: undoing same-slot deletions individually in either order and
    /// composing a tied-start replacement with a deletion restore exact original
    /// words and masks.
    #[test]
    fn individual_undo_and_tied_start_restore_exact_order() {
        // r16 undo C then B: B's mask must stay on B (index 1), not shift to C (index 2).
        let mut r16_cb = jfk();
        r16_cb.words.truncate(4);
        let orig = r16_cb.words.clone();
        let q = r16_cb.add_highlight(1, 1).unwrap();
        r16_cb.set_hidden(q, vec![1]).unwrap();
        let del_b = r16_cb.replace_words(0, 3, "And my fellow").unwrap();
        let del_c = r16_cb.replace_words(0, 2, "And fellow").unwrap();
        r16_cb.undo_fix(del_c[0]).unwrap();
        r16_cb.undo_fix(del_b[0]).unwrap();
        assert_eq!(r16_cb.words, orig);
        assert_eq!(
            (r16_cb.highlights[0].first, r16_cb.highlights[0].last),
            (1, 1)
        );
        assert_eq!(r16_cb.masked_words()[1].text, "[name]");
        assert_eq!(r16_cb.masked_words()[2].text, "my");

        // r16 undo B then C: C must shift past restored B so order is A B C D.
        let mut r16_bc = jfk();
        r16_bc.words.truncate(4);
        let orig_bc = r16_bc.words.clone();
        let q_bc = r16_bc.add_highlight(1, 1).unwrap();
        r16_bc.set_hidden(q_bc, vec![1]).unwrap();
        let del_b2 = r16_bc.replace_words(0, 3, "And my fellow").unwrap();
        let _del_c2 = r16_bc.replace_words(0, 2, "And fellow").unwrap();
        r16_bc.undo_fix(del_b2[0]).unwrap();
        r16_bc.undo_fix(0).unwrap();
        assert_eq!(r16_bc.words, orig_bc);
        assert_eq!(
            (r16_bc.highlights[0].first, r16_bc.highlights[0].last),
            (1, 1)
        );
        assert_eq!(r16_bc.masked_words()[1].text, "[name]");
        assert_eq!(r16_bc.masked_words()[2].text, "my");

        // r17: change C -> X in A B C D, delete B, delete A X together, undo:
        // non-empty replacement (X -> C) must restore before zero-width insertion (B).
        let mut r17 = jfk();
        r17.words.truncate(4);
        let orig_r17 = r17.words.clone();
        r17.replace_words(0, 3, "And so, X fellow").unwrap();
        r17.replace_words(0, 3, "And X fellow").unwrap();
        let del_ax = r17.replace_words(0, 2, "fellow").unwrap();
        r17.undo_fix(del_ax[0]).unwrap();
        assert_eq!(r17.words, orig_r17);
    }

    /// Intent: offsets inside a multi-word removed run stay intact when a later
    /// word is deleted and undone, and a removed quote at a zero-width slot is
    /// not erased by an adjacent canceled insertion sharing the same index.
    #[test]
    fn multiword_removed_run_and_adjacent_insertion_preserve_mask() {
        // r18: quote/hide C in A B C D E, delete B C together, delete D, undo D then B C.
        let mut r18 = jfk();
        r18.words.truncate(5);
        let orig_r18 = r18.words.clone();
        let q18 = r18.add_highlight(2, 2).unwrap();
        r18.set_hidden(q18, vec![2]).unwrap();
        let del_bc = r18.replace_words(0, 4, "And fellow Americans,").unwrap();
        let del_d = r18.replace_words(0, 2, "And Americans,").unwrap();
        r18.undo_fix(del_d[0]).unwrap();
        r18.undo_fix(del_bc[0]).unwrap();
        assert_eq!(r18.words, orig_r18);
        assert_eq!((r18.highlights[0].first, r18.highlights[0].last), (2, 2));
        assert_eq!(r18.masked_words()[1].text, "so,");
        assert_eq!(r18.masked_words()[2].text, "[name]");

        // r19: insert X after B in A B C, quote/hide B alone, delete B,
        // then delete A X together and undo.
        let mut r19 = jfk();
        r19.words.truncate(3);
        let orig_r19 = r19.words.clone();
        r19.replace_words(0, 2, "And so, X my").unwrap();
        let q19 = r19.add_highlight(1, 1).unwrap();
        r19.set_hidden(q19, vec![1]).unwrap();
        r19.replace_words(0, 3, "And X my").unwrap();
        let del_ax = r19.replace_words(0, 2, "my").unwrap();
        r19.undo_fix(del_ax[0]).unwrap();
        assert_eq!(r19.words, orig_r19);
        assert_eq!(r19.highlights.len(), 1);
        assert_eq!((r19.highlights[0].first, r19.highlights[0].last), (1, 1));
        assert_eq!(r19.masked_words()[1].text, "[name]");
    }

    /// Intent: when a quote spans a deleted word and surviving words that are
    /// later replaced with fewer words, undoing just the deletion maps the
    /// surviving end and hidden mask through the replacement so the quote stays
    /// in bounds and masked.
    #[test]
    fn surviving_quote_end_maps_through_replacement_on_undo() {
        // r20: quote B C D in A B C D, hide D, delete B, replace C D with X, undo B.
        let mut r20 = jfk();
        r20.words.truncate(4);
        let q20 = r20.add_highlight(1, 3).unwrap();
        r20.set_hidden(q20, vec![3]).unwrap();
        let del_b = r20.replace_words(0, 3, "And my fellow").unwrap();
        r20.replace_words(0, 2, "And X").unwrap();
        r20.undo_fix(del_b[0]).unwrap();
        assert_eq!(
            r20.words
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>(),
            vec!["And", "so,", "X"]
        );
        assert_eq!((r20.highlights[0].first, r20.highlights[0].last), (1, 2));
        assert_eq!(r20.masked_words()[2].text, "[name]");
    }

    /// Intent: deleting a word before a deleted end-of-line quote keeps the
    /// restored quote and its mask aligned with the restored final word.
    #[test]
    fn deleted_end_quote_survives_preceding_deletion() {
        // r21: quote/hide D alone in A B C D, delete D, delete A, undo D.
        let mut r21 = jfk();
        r21.words.truncate(4);
        let q21 = r21.add_highlight(3, 3).unwrap();
        r21.set_hidden(q21, vec![3]).unwrap();
        let del_d = r21.replace_words(0, 3, "And so, my").unwrap();
        r21.replace_words(0, 2, "so, my").unwrap();
        r21.undo_fix(del_d[0]).unwrap();
        assert_eq!(
            r21.words
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>(),
            vec!["so,", "my", "fellow"]
        );
        assert_eq!((r21.highlights[0].first, r21.highlights[0].last), (2, 2));
        assert_eq!(r21.masked_words()[1].text, "my");
        assert_eq!(r21.masked_words()[2].text, "[name]");
    }

    /// Intent: when a replacement absorbs a deletion and holds more restored
    /// words than live words, deleting a following word keeps the hidden word
    /// offset intact when undoing the replacement.
    #[test]
    fn replacement_absorbing_deletion_keeps_mask_on_later_edit() {
        // r22: quote/hide D alone in A B C D E, delete D, replace C with X,
        // delete E, undo only X.
        let mut r22 = jfk();
        r22.words.truncate(5);
        let q22 = r22.add_highlight(3, 3).unwrap();
        r22.set_hidden(q22, vec![3]).unwrap();
        r22.replace_words(0, 4, "And so, my Americans,").unwrap();
        let rep_x = r22.replace_words(0, 3, "And so, X Americans,").unwrap();
        r22.replace_words(0, 3, "And so, X").unwrap();
        r22.undo_fix(rep_x[0]).unwrap();
        assert_eq!(
            r22.words
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>(),
            vec!["And", "so,", "my", "fellow"]
        );
        assert_eq!((r22.highlights[0].first, r22.highlights[0].last), (3, 3));
        assert_eq!(r22.masked_words()[2].text, "my");
        assert_eq!(r22.masked_words()[3].text, "[name]");

        // r23: same setup through deleting E, then delete X and undo the combined fix:
        // E's zero-width sibling at the replacement's live end must translate to 4 so D stays masked.
        let mut r23 = jfk();
        r23.words.truncate(5);
        let orig_r23 = r23.words.clone();
        let q23 = r23.add_highlight(3, 3).unwrap();
        r23.set_hidden(q23, vec![3]).unwrap();
        r23.replace_words(0, 4, "And so, my Americans,").unwrap();
        r23.replace_words(0, 3, "And so, X Americans,").unwrap();
        r23.replace_words(0, 3, "And so, X").unwrap();
        let del_x = r23.replace_words(0, 2, "And so,").unwrap();
        r23.undo_fix(del_x[0]).unwrap();
        assert_eq!(r23.words, orig_r23);
        assert_eq!((r23.highlights[0].first, r23.highlights[0].last), (3, 3));
        assert_eq!(r23.masked_words()[3].text, "[name]");
        assert_eq!(r23.masked_words()[4].text, "Americans,");
    }

    /// Intent: when the newer of two tied zero-width deletions holds a hidden
    /// quote, undoing a combined deletion keeps the older word unmasked and the
    /// newer word masked.
    #[test]
    fn newer_tied_deletion_keeps_mask_on_combined_undo() {
        // r24: quote/hide C alone in A B C D, delete B, delete C, delete A, undo.
        let mut r24 = jfk();
        r24.words.truncate(4);
        let orig_r24 = r24.words.clone();
        let q24 = r24.add_highlight(2, 2).unwrap();
        r24.set_hidden(q24, vec![2]).unwrap();
        r24.replace_words(0, 3, "And my fellow").unwrap();
        r24.replace_words(0, 2, "And fellow").unwrap();
        let d24 = r24.replace_words(0, 1, "fellow").unwrap();
        r24.undo_fix(d24[0]).unwrap();
        assert_eq!(r24.words, orig_r24);
        assert_eq!((r24.highlights[0].first, r24.highlights[0].last), (2, 2));
        assert_eq!(r24.masked_words()[1].text, "so,");
        assert_eq!(r24.masked_words()[2].text, "[name]");
    }

    /// Intent: when a quote spanning B C with B hidden is split across separate
    /// deletions of B and C, undoing B then C, C then B, or a combined A deletion
    /// all restore the full B C quote with B masked and C unmasked.
    #[test]
    fn partial_quote_fragments_reconcile_in_every_undo_order() {
        // Order 1: undo B then C.
        let mut bc = jfk();
        bc.words.truncate(4);
        let orig = bc.words.clone();
        let q = bc.add_highlight(1, 2).unwrap();
        bc.set_hidden(q, vec![1]).unwrap();
        let del_b = bc.replace_words(0, 3, "And my fellow").unwrap();
        let _del_c = bc.replace_words(0, 2, "And fellow").unwrap();
        bc.undo_fix(del_b[0]).unwrap();
        assert_eq!(bc.masked_words()[1].text, "[name]");
        bc.undo_fix(0).unwrap();
        assert_eq!(bc.words, orig);
        assert_eq!((bc.highlights[0].first, bc.highlights[0].last), (1, 2));
        assert_eq!(bc.masked_words()[1].text, "[name]");
        assert_eq!(bc.masked_words()[2].text, "my");

        // Order 2: undo C then B.
        let mut cb = jfk();
        cb.words.truncate(4);
        let q2 = cb.add_highlight(1, 2).unwrap();
        cb.set_hidden(q2, vec![1]).unwrap();
        let del_b2 = cb.replace_words(0, 3, "And my fellow").unwrap();
        let del_c2 = cb.replace_words(0, 2, "And fellow").unwrap();
        cb.undo_fix(del_c2[0]).unwrap();
        cb.undo_fix(del_b2[0]).unwrap();
        assert_eq!(cb.words, orig);
        assert_eq!((cb.highlights[0].first, cb.highlights[0].last), (1, 2));
        assert_eq!(cb.masked_words()[1].text, "[name]");
        assert_eq!(cb.masked_words()[2].text, "my");

        // Order 3: delete A and undo combined fix.
        let mut comb = jfk();
        comb.words.truncate(4);
        let q3 = comb.add_highlight(1, 2).unwrap();
        comb.set_hidden(q3, vec![1]).unwrap();
        comb.replace_words(0, 3, "And my fellow").unwrap();
        comb.replace_words(0, 2, "And fellow").unwrap();
        let del_a = comb.replace_words(0, 1, "fellow").unwrap();
        comb.undo_fix(del_a[0]).unwrap();
        assert_eq!(comb.words, orig);
        assert_eq!((comb.highlights[0].first, comb.highlights[0].last), (1, 2));
        assert_eq!(comb.masked_words()[1].text, "[name]");
        assert_eq!(comb.masked_words()[2].text, "my");

        // r26: sync shifts a surviving fragment's playback time to C's start,
        // so reconciliation matches adjacent fragments within the same turn.
        let mut pend = jfk();
        pend.words.truncate(4);
        pend.pending_moments.push(PendingMoment {
            first: 1,
            last: 2,
            time_ms: pend.words[1].start_ms,
            source: MomentKind::Unclear,
            score: Some(0.2),
        });
        let pdel_b = pend.replace_words(0, 3, "And my fellow").unwrap();
        crate::marks::sync_pending_moments(&mut pend, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
        let _pdel_c = pend.replace_words(0, 2, "And fellow").unwrap();
        pend.undo_fix(pdel_b[0]).unwrap();
        pend.undo_fix(0).unwrap();
        crate::marks::sync_pending_moments(&mut pend, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(pend.pending_moments.len(), 1);
        assert_eq!(
            (pend.pending_moments[0].first, pend.pending_moments[0].last),
            (1, 2)
        );
        let qb = pend.add_highlight(1, 1).unwrap();
        pend.set_heard(qb).unwrap();
        pend.set_checked(qb, true).unwrap();
        let pmoments =
            crate::marks::key_moments(&pend, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
        assert!(matches!(
            crate::marks::resume_point(&pend, &pmoments, None),
            Some(crate::marks::ResumeTarget::KeyMoment(m)) if m.first_word == 1 && m.last_word == 2
        ));

        // r27: older snapshots must translate a surviving mask past a later
        // tied deletion so D stays hidden instead of spilling onto C.
        let mut r27 = jfk();
        r27.words.truncate(4);
        let orig_r27 = r27.words.clone();
        let q27 = r27.add_highlight(1, 3).unwrap();
        r27.set_hidden(q27, vec![3]).unwrap();
        r27.replace_words(0, 3, "And my fellow").unwrap();
        r27.replace_words(0, 2, "And fellow").unwrap();
        let d27 = r27.replace_words(0, 1, "fellow").unwrap();
        r27.undo_fix(d27[0]).unwrap();
        assert_eq!(r27.words, orig_r27);
        assert_eq!((r27.highlights[0].first, r27.highlights[0].last), (1, 3));
        assert_eq!(r27.masked_words()[1].text, "so,");
        assert_eq!(r27.masked_words()[2].text, "my");
        assert_eq!(r27.masked_words()[3].text, "[name]");
    }

    /// Intent: undoing an inserted `[inaudible]` marker discards its pending
    /// moment instead of clamping it onto a clear neighbor word.
    #[test]
    fn cancelled_insertion_discards_pending_moment_and_falls_back() {
        let mut review = jfk();
        review.words.truncate(2);
        review.last_word = Some(1);
        for w in &mut review.words {
            w.p = Some(0.95);
        }
        let ins = review.replace_words(0, 1, "And [inaudible] so,").unwrap();
        assert_eq!(ins.len(), 1);
        crate::marks::sync_pending_moments(
            &mut review,
            &[],
            crate::marks::DEFAULT_UNCLEAR_THRESHOLD,
        );
        assert_eq!(review.pending_moments.len(), 1);
        review.undo_fix(ins[0]).unwrap();
        crate::marks::sync_pending_moments(
            &mut review,
            &[],
            crate::marks::DEFAULT_UNCLEAR_THRESHOLD,
        );
        assert!(review.pending_moments.is_empty());
        let moments =
            crate::marks::key_moments(&review, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
        assert_eq!(
            crate::marks::resume_point(&review, &moments, None),
            Some(crate::marks::ResumeTarget::LastRead(1))
        );
    }

    fn review_assert_text(review: &Review, expected: &[&str]) {
        let actual: Vec<&str> = review.words.iter().map(|w| w.text.as_str()).collect();
        assert_eq!(actual, expected);
    }

    /// Intent: undoing every edit restores the engine's words in their original
    /// order, also when two deletions end up at the same place.
    #[test]
    fn undoing_deletions_that_meet_keeps_the_engine_word_order() {
        let original = jfk().words;

        // The first word of one line, then the last word of the line before it.
        let mut lines = jfk();
        lines.replace_words(2, 3, "fellow").unwrap();
        lines.replace_words(0, 1, "And").unwrap();
        lines.undo_fix(0).unwrap();
        lines.undo_fix(0).unwrap();
        assert_eq!(lines.words, original);

        // An added word keeps two deletions apart until its own Undo.
        let mut added = jfk();
        added.replace_words(0, 3, "And X so, my fellow").unwrap();
        added.replace_words(0, 4, "And X my fellow").unwrap();
        added.replace_words(0, 3, "X my fellow").unwrap();
        while !added.fixes.is_empty() {
            added.undo_fix(0).unwrap();
        }
        assert_eq!(added.words, original);
    }

    /// Intent: two separate edits in one line return distinct valid indices even
    /// when one hunk overlaps an earlier fix that gets removed.
    #[test]
    fn two_separate_fixes_in_one_line_stay_separate() {
        let mut review = jfk();
        let orig_my = review.words[2].clone();
        review
            .replace_words(0, 4, "First so, my fellow Americans,")
            .unwrap();
        let added = review
            .replace_words(0, 4, "Second so, my dear Americans,")
            .unwrap();
        assert_eq!(added.len(), 2);
        assert_ne!(added[0], added[1]);
        assert_eq!(review.fixes.len(), 2);
        assert_eq!(review.words[0].text, "Second");
        assert_eq!(review.words[2].start_ms, orig_my.start_ms);
        assert_eq!(review.words[2].p, orig_my.p);
        assert_eq!(review.words[3].text, "dear");
        assert_eq!(review.words[4].text, "Americans,");
        review.undo_fix(added[0]).unwrap();
        assert_eq!(review.words[0].text, "And");
        assert_eq!(review.words[3].text, "dear");

        // Expanding A -> X Y Z then editing both ends P Y Q returns one unique fix index,
        // and undoing it restores A.
        let mut r3 = jfk();
        r3.words.truncate(1);
        let orig_r3 = r3.words.clone();
        r3.replace_words(0, 0, "X Y Z").unwrap();
        let both = r3.replace_words(0, 2, "P Y Q").unwrap();
        assert_eq!(both.len(), 1);
        r3.undo_fix(both[0]).unwrap();
        assert_eq!(r3.words, orig_r3);
    }

    /// Intent: pressing a word hides it, pressing again shows it even when two
    /// quotes held it, and saving the editor's `[name]` keeps the real word.
    #[test]
    fn a_hidden_word_toggles_and_survives_the_fix_editor() {
        let mut review = jfk();
        let wide = review.add_highlight(0, 4).unwrap();
        assert!(review.toggle_hidden(wide, 9).is_err());
        review.toggle_hidden(wide, 2).unwrap();
        assert_eq!(review.masked_words()[2].text, "[name]");

        review
            .replace_words(0, 4, "And so, [name] fellow Americans,")
            .unwrap();
        assert_eq!(review.words[2].text, "my");
        assert!(review.fixes.is_empty());
        review
            .replace_words(0, 4, "And so, [name] dear Americans,")
            .unwrap();
        assert_eq!(review.words[2].text, "my");
        assert_eq!(review.words[3].text, "dear");
        assert_eq!(review.masked_words()[2].text, "[name]");

        let narrow = review.add_highlight(1, 2).unwrap();
        review.set_hidden(narrow, vec![2]).unwrap();
        review.toggle_hidden(wide, 2).unwrap();
        assert_eq!(review.masked_words()[2].text, "my");
    }

    /// Intent: hidden word indexes are validated, masked_slice renders [name]
    /// without altering stored words, duplicate legacy IDs are repaired, and
    /// u64::MAX ID exhaustion returns Err instead of looping forever.
    #[test]
    fn masking_validates_bounds_and_duplicate_ids_are_repaired() {
        let mut review = jfk();
        let hl = review.add_highlight(0, 3).unwrap();
        assert!(review.set_hidden(hl, vec![999]).is_err());
        review.set_hidden(hl, vec![2]).unwrap();
        let masked = review.masked_slice(0, 3).unwrap();
        assert_eq!(masked[2].text, "[name]");
        assert_eq!(review.words[2].text, "my");

        let mut dup = review.highlights[0].clone();
        dup.id = "q-1".into();
        assert!(review.restore_highlight(1, dup.clone()).is_err());
        review.highlights.push(dup);
        review.ensure_highlight_ids().unwrap();
        assert_ne!(review.highlights[0].id, review.highlights[1].id);

        // Exhausted numeric ID returns Err instead of hanging.
        review.highlights[0].id = format!("q-{}", u64::MAX);
        review.highlights[1].id = String::new();
        assert!(review.ensure_highlight_ids().is_err());
    }

    /// Intent: inserted and replaced words receive exact independent intervals
    /// (weighted replacement, zero-gap fallback, and positive gap), and removing
    /// then restoring a highlight round-trips full metadata and masking.
    #[test]
    fn edit_timing_and_full_quote_metadata_round_trip() {
        let mut review = jfk();
        review.words.truncate(4);
        assert_eq!(
            (review.words[1].start_ms, review.words[1].end_ms),
            (370, 860)
        );
        assert_eq!(review.words[2].start_ms, 860);

        review.replace_words(1, 1, "two words").unwrap();
        assert_eq!(
            (review.words[1].start_ms, review.words[1].end_ms),
            (370, 553)
        );
        assert_eq!(
            (review.words[2].start_ms, review.words[2].end_ms),
            (553, 860)
        );

        review.replace_words(2, 3, "words gap my").unwrap();
        assert_eq!(review.words[3].text, "gap");
        assert_eq!(
            (review.words[3].start_ms, review.words[3].end_ms),
            (760, 860)
        );

        let mut gapped = Review {
            words: vec![
                Word {
                    text: "one".into(),
                    start_ms: 0,
                    end_ms: 200,
                    segment: 0,
                    speaker: Some("S1".into()),
                    p: Some(0.9),
                    speaker_source: None,
                    speaker_unsure: false,
                },
                Word {
                    text: "two".into(),
                    start_ms: 500,
                    end_ms: 700,
                    segment: 0,
                    speaker: Some("S1".into()),
                    p: Some(0.9),
                    speaker_source: None,
                    speaker_unsure: false,
                },
            ],
            ..Review::default()
        };
        gapped.replace_words(0, 1, "one mid two").unwrap();
        assert_eq!(gapped.words[1].text, "mid");
        assert_eq!(
            (gapped.words[1].start_ms, gapped.words[1].end_ms),
            (200, 500)
        );

        let hl_idx = review.add_highlight(0, 3).unwrap();
        review.highlights[hl_idx].labels = vec!["Theme".into()];
        review.highlights[hl_idx].note = "keep this note".into();
        review.set_heard(hl_idx).unwrap();
        review.set_checked(hl_idx, true).unwrap();
        review.set_hidden(hl_idx, vec![1, 2]).unwrap();
        let saved = review.highlights[hl_idx].clone();
        let masked_before: Vec<String> = review
            .masked_slice(0, 3)
            .unwrap()
            .iter()
            .map(|w| w.text.clone())
            .collect();
        assert_eq!(masked_before[1], "[name]");
        assert_eq!(masked_before[2], "[name]");

        let removed = review.remove_highlight(hl_idx).unwrap();
        assert!(review.highlights.is_empty());
        assert!(removed.heard && removed.checked);
        assert_eq!(removed, saved);
        assert!(review.remove_highlight(hl_idx).is_err());
        review.restore_highlight(hl_idx, removed).unwrap();
        assert_eq!(review.highlights.len(), 1);
        assert_eq!(review.highlights[0], saved);

        let dir = tempfile::tempdir().unwrap();
        review.save(dir.path()).unwrap();
        let reloaded = Review::load(dir.path()).unwrap();
        assert_eq!(reloaded.highlights[0], saved);
        let masked_after_words = reloaded.masked_words();
        let reloaded_turns = turns(&masked_after_words);
        assert_eq!(reloaded_turns.len(), 1);
        assert!(reloaded_turns[0].text().contains("[name]"));
        assert!(!reloaded_turns[0].text().contains(&reloaded.words[1].text));
        assert!(!reloaded_turns[0].text().contains(&reloaded.words[2].text));
        let masked_after: Vec<String> = reloaded
            .masked_slice(0, 3)
            .unwrap()
            .iter()
            .map(|w| w.text.clone())
            .collect();
        assert_eq!(masked_after, masked_before);
    }
}
