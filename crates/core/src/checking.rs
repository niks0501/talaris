//! What a student has heard and checked, and what is still waiting for them.

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::marks::KeyMoment;
use crate::playback::Window;
use crate::transcript::{MomentKind, Review, join, turns};

/// What each passage costs on top of its sound, until the student's own times say otherwise.
pub const DEFAULT_PASSAGE_EXTRA_MS: u64 = 5_000;
/// Checks timed on this PC before their median replaces the default.
pub const TIMED_CHECKS_NEEDED: usize = 10;

/// The words a student listened to or approved, remembered by their sound and
/// their text rather than by word index. An edit inside the passage changes the
/// text, so it opens again; an edit elsewhere moves indexes and changes
/// nothing here; Undo brings the same text back and the passage with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Passage {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueKind {
    // The order of the variants is the order the student is asked in.
    Quote,
    Marked,
    Spot,
}

/// One passage still waiting to be heard and judged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QueueItem {
    pub first: usize,
    pub last: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub kind: QueueKind,
}

fn covers(outer: (usize, usize), first: usize, last: usize) -> bool {
    outer.0 <= first && outer.1 >= last
}

/// True when one of `ranges` holds all of `first..=last`.
pub fn is_covered(ranges: &[(usize, usize)], first: usize, last: usize) -> bool {
    ranges.iter().any(|&r| covers(r, first, last))
}

impl Review {
    fn passage(&self, first: usize, last: usize) -> Result<Passage> {
        let words = self
            .words
            .get(first..=last)
            .filter(|w| !w.is_empty())
            .ok_or_else(|| Error::Invalid("that passage is not in the transcript".into()))?;
        Ok(Passage {
            start_ms: words[0].start_ms,
            end_ms: words[words.len() - 1].end_ms,
            text: join(words),
        })
    }

    /// The word range that still reads and sounds as `passage` did, if any.
    fn locate(&self, passage: &Passage) -> Option<(usize, usize)> {
        (0..self.words.len())
            .filter(|&first| self.words[first].start_ms == passage.start_ms)
            .find_map(|first| {
                (first..self.words.len())
                    .filter(|&last| self.words[last].end_ms == passage.end_ms)
                    .find(|&last| join(&self.words[first..=last]) == passage.text)
                    .map(|last| (first, last))
            })
    }

    /// Word ranges a person confirmed against the sound without needing a quote.
    pub fn checked_ranges(&self) -> Vec<(usize, usize)> {
        self.checks.iter().filter_map(|p| self.locate(p)).collect()
    }

    /// Word ranges a replay has run to the end of. A quote's own `heard` flag
    /// is left out: the previous release set it as playback started.
    pub fn heard_ranges(&self) -> Vec<(usize, usize)> {
        self.heard.iter().filter_map(|p| self.locate(p)).collect()
    }

    /// What to play for `first..=last`: the words and half a second before them.
    /// Refuses words that a recording of `total_ms` does not reach to the last
    /// one, or a replay short of them would count as hearing them.
    pub fn passage_window(&self, first: usize, last: usize, total_ms: u64) -> Result<Window> {
        let passage = self.passage(first, last)?;
        // The recognizer may time a last word a little past the file.
        let end_ms = passage.end_ms.min(total_ms);
        if passage.start_ms >= end_ms
            || self.words[last].start_ms >= total_ms
            || passage.end_ms > total_ms + 1_000
        {
            return Err(Error::Invalid(
                "The sound for this passage is missing.".into(),
            ));
        }
        Ok(Window {
            start_ms: passage.start_ms.saturating_sub(500),
            end_ms,
        })
    }

    /// True once a replay of these words, or of a passage around them, ran to its end.
    pub fn is_heard(&self, first: usize, last: usize) -> bool {
        self.heard_ranges()
            .into_iter()
            .any(|r| covers(r, first, last))
    }

    /// "Can't tell": writes `[unclear]` over `words` through the ordinary fix, so
    /// Undo restores them. The passage stays heard: the sound has not changed and
    /// not making a word out is what listening to it found.
    pub fn mark_unclear(&mut self, first: usize, last: usize, words: &[usize]) -> Result<()> {
        if !self.is_heard(first, last) {
            return Err(Error::Invalid("Listen to the end first".into()));
        }
        let (Some(&from), Some(&to)) = (words.iter().min(), words.iter().max()) else {
            return Err(Error::Invalid("choose a word".into()));
        };
        if from < first || to > last || last >= self.words.len() {
            return Err(Error::Invalid("that word is not in the passage".into()));
        }
        let text: Vec<&str> = (from..=to)
            .map(|i| {
                if words.contains(&i) {
                    "[unclear]"
                } else {
                    self.words[i].text.trim()
                }
            })
            .collect();
        let text = text.join(" ");
        let before = self.words.len();
        self.replace_words(from, to, &text)?;
        // A word that held a space splits, which moves the passage's end.
        let last = (last + self.words.len()).saturating_sub(before);
        self.mark_heard(first, last)
    }

    /// The one answer to "what no longer needs the student?": locked quotes and
    /// checks. Finding a check reads the whole transcript, so a caller with many
    /// passages takes this once and asks [`is_covered`].
    pub fn settled_ranges(&self) -> Vec<(usize, usize)> {
        let locked = self.highlights.iter().filter(|h| h.checked);
        locked
            .map(|h| (h.first, h.last))
            .chain(self.checked_ranges())
            .collect()
    }

    pub fn is_settled(&self, first: usize, last: usize) -> bool {
        is_covered(&self.settled_ranges(), first, last)
    }

    /// Records that the player reached the end of these words.
    pub fn mark_heard(&mut self, first: usize, last: usize) -> Result<()> {
        let passage = self.passage(first, last)?;
        if !self.heard.contains(&passage) {
            self.heard.push(passage);
        }
        for hl in &mut self.highlights {
            if covers((first, last), hl.first, hl.last) {
                hl.heard = true;
            }
        }
        Ok(())
    }

    /// "Sounds right": the words match the sound, whether or not they are quoted.
    pub fn add_check(&mut self, first: usize, last: usize) -> Result<()> {
        let passage = self.passage(first, last)?;
        if !self.is_heard(first, last) {
            return Err(Error::Invalid("Listen to the end first".into()));
        }
        if !self.checks.contains(&passage) {
            self.checks.push(passage);
        }
        Ok(())
    }

    /// Takes back every check that shares a word with `first..=last`.
    pub fn remove_checks(&mut self, first: usize, last: usize) {
        let keep: Vec<bool> = self
            .checks
            .iter()
            .map(|p| self.locate(p).is_none_or(|(a, b)| a > last || b < first))
            .collect();
        let mut keep = keep.into_iter();
        self.checks.retain(|_| keep.next().unwrap_or(true));
    }

    /// Open quotes, then the student's marks, then hard-to-hear spots, each as
    /// spoken. A mark or spot asks for its whole turn, so it is heard in context.
    pub fn check_queue(&self, moments: &[KeyMoment]) -> Vec<QueueItem> {
        let item = |first: usize, last: usize, kind| QueueItem {
            first,
            last,
            start_ms: self.words[first].start_ms,
            end_ms: self.words[last].end_ms,
            kind,
        };
        let mut queue: Vec<QueueItem> = self
            .highlights
            .iter()
            .filter(|h| !h.checked && h.first <= h.last && h.last < self.words.len())
            .map(|h| item(h.first, h.last, QueueKind::Quote))
            .collect();
        let turns = turns(&self.words);
        let settled = self.settled_ranges();
        for kind in [QueueKind::Marked, QueueKind::Spot] {
            let source = match kind {
                QueueKind::Marked => MomentKind::Marked,
                _ => MomentKind::Unclear,
            };
            for m in moments.iter().filter(|m| m.source == source) {
                let waiting = queue
                    .iter()
                    .any(|q| covers((q.first, q.last), m.first_word, m.last_word));
                if waiting || is_covered(&settled, m.first_word, m.last_word) {
                    continue;
                }
                if let Some(turn) = turns.get(m.turn_index)
                    && !turn.words.is_empty()
                {
                    queue.push(item(turn.first, turn.first + turn.words.len() - 1, kind));
                }
            }
        }
        queue.sort_by_key(|q| (q.kind, q.first));
        queue
    }
}

/// The student's middle time per check once there are enough of them.
pub fn passage_extra_ms(timed: &[u64]) -> u64 {
    if timed.len() < TIMED_CHECKS_NEEDED {
        return DEFAULT_PASSAGE_EXTRA_MS;
    }
    let mut sorted = timed.to_vec();
    sorted.sort_unstable();
    let mid = sorted.len() / 2;
    if sorted.len().is_multiple_of(2) {
        u64::midpoint(sorted[mid - 1], sorted[mid])
    } else {
        sorted[mid]
    }
}
