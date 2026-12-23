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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Word {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    /// The recognizer's phrase, used to break unlabelled speech into paragraphs.
    pub segment: u32,
    #[serde(default)]
    pub speaker: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transcript {
    pub words: Vec<Word>,
}

/// A passage picked out during review, from word `first` to word `last` inclusive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Highlight {
    pub first: usize,
    pub last: usize,
    /// Set once a person has compared the words with the audio.
    pub checked: bool,
}

/// Words that belong together: one speaker's run, or one unlabelled phrase.
#[derive(Debug, PartialEq, Eq)]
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
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Review {
    pub words: Vec<Word>,
    #[serde(default)]
    pub highlights: Vec<Highlight>,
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

    /// Returns the highlight's index. It starts unchecked.
    pub fn add_highlight(&mut self, first: usize, last: usize) -> Result<usize> {
        self.check_range(first, last)?;
        self.highlights.push(Highlight {
            first,
            last,
            checked: false,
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
}
