//! The names My words marks hidden, found wherever text is about to leave Talaris.

use crate::my_words::MyWordEntry;
use crate::transcript::{MASKED_NAME, Word};
use std::collections::BTreeSet;
use std::ops::Range;

/// What a copy of a review hides on top of the words pressed by hand.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HiddenNames {
    /// Each name as its lowercased runs of letters and digits.
    names: Vec<Vec<String>>,
    /// Words of the review that spell one.
    pub(crate) words: BTreeSet<usize>,
    /// When one is heard, including where only the recognizer wrote it.
    pub(crate) times: Vec<(u64, u64)>,
}

/// Lowercased runs of letters and digits with the bytes they take, so that
/// punctuation and a possessive never keep a name from matching.
fn runs(text: &str) -> Vec<(Range<usize>, String)> {
    let mut out = Vec::new();
    let mut start = None;
    for (at, c) in text.char_indices().chain([(text.len(), ' ')]) {
        match (start, c.is_alphanumeric()) {
            (None, true) => start = Some(at),
            (Some(from), false) => {
                out.push((from..at, text[from..at].to_lowercase()));
                start = None;
            }
            _ => {}
        }
    }
    out
}

impl HiddenNames {
    /// `words` are the review's own; `heard` are the recognizer's first words,
    /// which still say a name a later fix wrote over or deleted.
    pub(crate) fn new(entries: &[MyWordEntry], words: &[Word], heard: &[Word]) -> Self {
        let mut out = Self {
            names: entries
                .iter()
                .filter(|entry| entry.hidden)
                .map(|entry| runs(&entry.text).into_iter().map(|(_, run)| run).collect())
                .filter(|name: &Vec<String>| !name.is_empty())
                .collect(),
            ..Self::default()
        };
        out.words = out.spelled_in(words);
        out.times = out
            .words
            .iter()
            .map(|&i| &words[i])
            .chain(out.spelled_in(heard).iter().map(|&i| &heard[i]))
            .map(|w| (w.start_ms, w.end_ms))
            .collect();
        out
    }

    /// Where each name stands in `runs`, as first and last run.
    fn found<'a>(&'a self, runs: &'a [&str]) -> impl Iterator<Item = (usize, usize)> + 'a {
        self.names.iter().flat_map(move |name| {
            runs.windows(name.len())
                .enumerate()
                .filter(move |(_, window)| window.iter().zip(name).all(|(a, b)| a == b))
                .map(move |(at, _)| (at, at + name.len() - 1))
        })
    }

    /// Indexes of `words` that are part of a name, which may span several.
    fn spelled_in(&self, words: &[Word]) -> BTreeSet<usize> {
        let tokens: Vec<(usize, String)> = words
            .iter()
            .enumerate()
            .flat_map(|(i, w)| runs(&w.text).into_iter().map(move |(_, run)| (i, run)))
            .collect();
        let text: Vec<&str> = tokens.iter().map(|(_, run)| run.as_str()).collect();
        self.found(&text)
            .flat_map(|(first, last)| tokens[first..=last].iter().map(|(i, _)| *i))
            .collect()
    }

    /// Whether `word` sounds while a name is heard.
    pub(crate) fn heard(&self, word: &Word) -> bool {
        self.times.iter().any(|&(start, end)| {
            (word.start_ms, word.end_ms) == (start, end)
                || (word.start_ms < end && word.end_ms > start)
        })
    }

    /// `text` with every name in it written as `[name]`.
    pub(crate) fn mask(&self, text: &str) -> String {
        let mut out = String::new();
        let mut done = 0;
        for span in self.spans(text) {
            if span.start >= done {
                out.push_str(&text[done..span.start]);
                out.push_str(MASKED_NAME);
            }
            done = done.max(span.end);
        }
        out.push_str(&text[done..]);
        out
    }

    /// The byte ranges of every name in `text`, by where they start.
    pub(crate) fn spans(&self, text: &str) -> Vec<Range<usize>> {
        let tokens = runs(text);
        let words: Vec<&str> = tokens.iter().map(|(_, run)| run.as_str()).collect();
        let mut spans: Vec<Range<usize>> = self
            .found(&words)
            .map(|(first, last)| tokens[first].0.start..tokens[last].0.end)
            .collect();
        spans.sort_by_key(|span| span.start);
        spans
    }
}
