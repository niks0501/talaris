//! The passages and selected words a reader chose to copy, as current words with their start
//! times. Nothing here is saved, and no speaker, note or name goes with them.

use std::fmt::Write as _;
use std::path::Path;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::ask::Spoken;
use crate::error::{Error, Result};
use crate::export::clock;
use crate::my_words::MyWordEntry;
use crate::plain;
use crate::transcript::{Review, Word};

const HEADING: &str = "Transcript excerpts, not verified minutes";

#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "ExcerptsDto"))]
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Excerpts {
    pub text: String,
    /// Changes with anything behind the chosen passages, masked words included.
    pub stamp: String,
}

/// A passage or a run of selected words is named by when it sounds, so that an
/// edit which moves or reshapes it loses the choice instead of passing it to
/// other words. `covered` names, the same way, the words the page still keeps
/// covered. Words chosen twice leave once.
pub fn excerpts(
    job_dir: &Path,
    my_words: &[MyWordEntry],
    redactions: &[String],
    picked: &[(u64, u64)],
    selected: &[(u64, u64)],
    covered: &[(u64, u64)],
) -> Result<Excerpts> {
    let review = Review::load_hiding(job_dir, my_words)?;
    let turns = review.turns();
    let passages = picked.iter().map(|&time| {
        let mut at = turns.iter().filter(|t| (t.start_ms(), t.end_ms()) == time);
        match (at.next(), at.next()) {
            (Some(turn), None) => Some((turn.first, turn.first + turn.words.len() - 1)),
            _ => None,
        }
    });
    let runs = selected.iter().map(|&time| word_run(&review.words, time));
    let found: Option<Vec<(usize, usize)>> = passages.chain(runs).collect();
    let Some(mut chosen) = found.filter(|chosen| !chosen.is_empty()) else {
        return Err(Error::Refused(plain!(
            "A chosen passage changed. Remove it, then choose it again."
        )));
    };
    chosen.sort_unstable();
    chosen.dedup_by(|next, kept| {
        let overlaps = next.0 <= kept.1;
        if overlaps {
            kept.1 = kept.1.max(next.1);
        }
        overlaps
    });
    let mut spoken = Spoken::new(&review, redactions);
    for (index, word) in review.words.iter().enumerate() {
        if covered.contains(&(word.start_ms, word.end_ms)) {
            spoken.cover(index);
        }
    }

    let mut text = format!("{HEADING}\n");
    let mut hash = Sha256::new();
    for (first, last) in chosen {
        let words = &review.words[first..=last];
        let line = spoken.text(first, last);
        let _ = write!(
            text,
            "\n\u{2022} {} \u{2014} {line}",
            clock(words[0].start_ms)
        );
        for word in words {
            hash.update(word.text.as_bytes());
            hash.update([0]);
            hash.update(word.start_ms.to_le_bytes());
            hash.update(word.end_ms.to_le_bytes());
        }
    }
    let mut stamp = String::new();
    for byte in hash.finalize() {
        let _ = write!(stamp, "{byte:02x}");
    }
    Ok(Excerpts { text, stamp })
}

/// The one run of words from the word starting at `start` to the word ending at
/// `end`, or nothing when either time no longer names exactly one word.
fn word_run(words: &[Word], (start, end): (u64, u64)) -> Option<(usize, usize)> {
    let only = |matches: &dyn Fn(&Word) -> bool| {
        let mut at = (0..words.len()).filter(|&i| matches(&words[i]));
        match (at.next(), at.next()) {
            (Some(index), None) => Some(index),
            _ => None,
        }
    };
    let first = only(&|w| w.start_ms == start)?;
    let last = only(&|w| w.end_ms == end)?;
    (first <= last).then_some((first, last))
}

#[cfg(test)]
mod tests;
