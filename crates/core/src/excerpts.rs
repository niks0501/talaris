//! The passages a reader chose to copy, as current words with their start
//! times. Nothing here is saved, and no speaker, note or name goes with them.

use std::fmt::Write as _;
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::ask::Spoken;
use crate::error::{Error, Result};
use crate::export::clock;
use crate::my_words::MyWordEntry;
use crate::plain;
use crate::transcript::Review;

const HEADING: &str = "Transcript excerpts, not verified minutes";

#[derive(Debug, PartialEq, Eq)]
pub struct Excerpts {
    pub text: String,
    /// Changes with anything behind the chosen passages, masked words included.
    pub stamp: String,
}

/// A passage is named by when it sounds, so that an edit which moves or
/// reshapes it loses the choice instead of passing it to other words.
/// `covered` names, the same way, the words the page still keeps covered.
pub fn excerpts(
    job_dir: &Path,
    my_words: &[MyWordEntry],
    redactions: &[String],
    picked: &[(u64, u64)],
    covered: &[(u64, u64)],
) -> Result<Excerpts> {
    let review = Review::load_hiding(job_dir, my_words)?;
    let turns = review.turns();
    let stale = picked.iter().any(|&time| {
        let at = turns.iter().filter(|t| (t.start_ms(), t.end_ms()) == time);
        at.count() != 1
    });
    if picked.is_empty() || stale {
        return Err(Error::Refused(plain!(
            "A chosen passage changed. Remove it, then choose it again."
        )));
    }
    let mut spoken = Spoken::new(&review, redactions);
    for (index, word) in review.words.iter().enumerate() {
        if covered.contains(&(word.start_ms, word.end_ms)) {
            spoken.cover(index);
        }
    }

    let mut text = format!("{HEADING}\n");
    let mut hash = Sha256::new();
    for turn in turns
        .iter()
        .filter(|t| picked.contains(&(t.start_ms(), t.end_ms())))
    {
        let line = spoken.text(turn.first, turn.first + turn.words.len() - 1);
        let _ = write!(
            text,
            "\n\u{2022} {} \u{2014} {line}",
            clock(turn.start_ms())
        );
        for word in turn.words {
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

#[cfg(test)]
mod tests;
