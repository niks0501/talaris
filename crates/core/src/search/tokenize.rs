//! Unicode folding, privacy-redacted tokenization, and optional cover helpers for search.

use std::collections::BTreeSet;
use std::ops::Range;

use crate::my_words::MyWordEntry;
use crate::transcript::{Review, Word};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct FieldToken {
    pub(super) term: String,
    pub(super) pos: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TranscriptToken {
    pub(super) term: String,
    pub(super) pos: u32,
    pub(super) run_id: u32,
    pub(super) snippet_idx: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SnippetWord {
    pub(super) text: String,
    pub(super) word_idx: usize,
    pub(super) start_ms: u64,
    pub(super) run_id: u32,
}

/// Lowercases and folds common Latin diacritics and combining marks to ASCII bases.
fn fold_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if is_combining_mark(ch) {
            continue;
        }
        for lower in ch.to_lowercase() {
            if is_combining_mark(lower) {
                continue;
            }
            match fold_char(lower) {
                Folded::Str(s) => out.push_str(s),
                Folded::Char(c) => out.push(c),
            }
        }
    }
    out
}

enum Folded {
    Char(char),
    Str(&'static str),
}

fn is_combining_mark(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036f}'
            | '\u{1ab0}'..='\u{1aff}'
            | '\u{1dc0}'..='\u{1dff}'
            | '\u{20d0}'..='\u{20ff}'
            | '\u{fe20}'..='\u{fe2f}'
    )
}

fn fold_char(ch: char) -> Folded {
    match ch {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => Folded::Char('a'),
        'æ' => Folded::Str("ae"),
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => Folded::Char('c'),
        'ď' | 'đ' => Folded::Char('d'),
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => Folded::Char('e'),
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => Folded::Char('g'),
        'ĥ' | 'ħ' => Folded::Char('h'),
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' => Folded::Char('i'),
        'ĵ' => Folded::Char('j'),
        'ķ' => Folded::Char('k'),
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => Folded::Char('l'),
        'ñ' | 'ń' | 'ņ' | 'ň' | 'ŋ' => Folded::Char('n'),
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' => Folded::Char('o'),
        'œ' => Folded::Str("oe"),
        'ŕ' | 'ŗ' | 'ř' => Folded::Char('r'),
        'ś' | 'ŝ' | 'ş' | 'š' => Folded::Char('s'),
        'ß' => Folded::Str("ss"),
        'ţ' | 'ť' | 'ŧ' => Folded::Char('t'),
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => Folded::Char('u'),
        'ŵ' => Folded::Char('w'),
        'ý' | 'ÿ' | 'ŷ' => Folded::Char('y'),
        'ź' | 'ż' | 'ž' => Folded::Char('z'),
        other => Folded::Char(other),
    }
}

/// Extracts folded alphanumeric runs, matching `review-find.ts` tokenization.
pub fn folded_runs(text: &str) -> Vec<String> {
    let folded = fold_text(text);
    let mut out = Vec::new();
    let mut current = String::new();
    for ch in folded.chars() {
        if ch.is_alphanumeric() {
            current.push(ch);
        } else if !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

fn is_masked_token(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("[name]") || lower.contains("[redacted]")
}

/// Mirrors `/\d(?:[ ()-]*\d){6,}/g` over the space-joined transcript text.
fn find_number_spans(joined: &str) -> Vec<Range<usize>> {
    let bytes = joined.as_bytes();
    let mut spans = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        let mut digits = 1usize;
        let mut last_digit_end = i + 1;
        let mut j = i + 1;
        while j < bytes.len() {
            let b = bytes[j];
            if b.is_ascii_digit() {
                digits += 1;
                last_digit_end = j + 1;
                j += 1;
            } else if matches!(b, b' ' | b'(' | b')' | b'-') {
                j += 1;
            } else {
                break;
            }
        }
        if digits >= 7 {
            spans.push(start..last_digit_end);
            i = last_digit_end;
        } else {
            i = start + 1;
        }
    }
    spans
}

/// Computes word indices that must never enter search counts, postings,
/// phrase adjacency, or snippets.
pub fn blocked_word_indices(
    review: &Review,
    my_words: &[MyWordEntry],
    extra_hidden: &[String],
    covered: Option<&BTreeSet<usize>>,
) -> BTreeSet<usize> {
    let mut blocked: BTreeSet<usize> = review
        .highlights
        .iter()
        .flat_map(|h| h.hidden.iter().copied())
        .collect();
    if let Some(cov) = covered {
        blocked.extend(cov.iter().copied());
    }

    let words = &review.words;
    let joined = words
        .iter()
        .map(|w| w.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let spans = find_number_spans(&joined);
    let mut offset = 0usize;
    let mut next_span = 0usize;
    for (idx, word) in words.iter().enumerate() {
        let end = offset + word.text.len();
        if word.text.contains('@') || is_masked_token(&word.text) {
            blocked.insert(idx);
        }
        if let Some(span) = spans.get(next_span)
            && span.start < end
        {
            blocked.insert(idx);
        }
        while let Some(span) = spans.get(next_span)
            && span.end <= end
        {
            next_span += 1;
        }
        offset = end + 1;
    }

    let hidden_terms: Vec<Vec<String>> = my_words
        .iter()
        .filter(|e| e.hidden)
        .map(|e| folded_runs(&e.text))
        .chain(extra_hidden.iter().map(|t| folded_runs(t)))
        .filter(|runs| !runs.is_empty())
        .collect();

    if !hidden_terms.is_empty() {
        struct Tok {
            text: String,
            word_idx: usize,
            masked: bool,
        }
        let tokens: Vec<Tok> = words
            .iter()
            .enumerate()
            .flat_map(|(word_idx, word)| {
                let masked = is_masked_token(&word.text) || blocked.contains(&word_idx);
                folded_runs(&word.text).into_iter().map(move |text| Tok {
                    text,
                    word_idx,
                    masked,
                })
            })
            .collect();

        for term in &hidden_terms {
            if term.len() > tokens.len() {
                continue;
            }
            for start in 0..=tokens.len() - term.len() {
                let slice = &tokens[start..start + term.len()];
                if term
                    .iter()
                    .zip(slice)
                    .all(|(part, tok)| tok.masked || tok.text == *part)
                {
                    for tok in slice {
                        blocked.insert(tok.word_idx);
                    }
                }
            }
        }
    }

    blocked
}

/// Optional helper mirroring `check-quotes.ts` cover rules when covering is active.
#[cfg(test)]
pub fn covered_word_indices(review: &Review, cover_until_heard: bool) -> BTreeSet<usize> {
    let mut covered = BTreeSet::new();
    if !cover_until_heard {
        return covered;
    }
    let heard = review.heard_ranges();
    let settled = review.settled_ranges();
    for turn in review.turns() {
        if turn.words.is_empty() {
            continue;
        }
        let first = turn.first;
        let last = turn.first + turn.words.len().saturating_sub(1);
        let is_heard = heard.iter().any(|&(a, b)| a <= first && b >= last);
        let is_settled = settled.iter().any(|&(a, b)| a <= first && b >= last);
        if is_heard || is_settled {
            continue;
        }
        for i in first..=last {
            let word = bare_word(&review.words[i].text);
            if word.is_empty() {
                continue;
            }
            let lower = word.to_ascii_lowercase();
            let prev_num = i > first && is_number_word(&bare_word(&review.words[i - 1].text));
            let next_num = i < last && is_number_word(&bare_word(&review.words[i + 1].text));
            let dated = (lower == "may" || lower == "march") && (prev_num || next_num);
            if is_number_word(&word) || is_not_word(&word) || is_month_word(&lower) || dated {
                covered.insert(i);
            }
        }
    }
    covered
}

#[cfg(test)]
fn bare_word(word: &str) -> String {
    word.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'')
        .to_string()
}

#[cfg(test)]
const NUMBER_WORDS: &[&str] = &[
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
    "twenty",
    "thirty",
    "forty",
    "fifty",
    "sixty",
    "seventy",
    "eighty",
    "ninety",
    "hundred",
    "thousand",
    "million",
    "half",
    "isa",
    "dalawa",
    "tatlo",
    "apat",
    "lima",
    "anim",
    "pito",
    "walo",
    "siyam",
    "sampu",
    "dalawampu",
    "tatlumpu",
    "apatnapu",
    "limampu",
    "animnapu",
    "pitumpu",
    "walumpu",
    "siyamnapu",
    "daan",
    "libo",
    "milyon",
    "bente",
    "trenta",
    "kwarenta",
    "singkwenta",
    "sisenta",
    "sitenta",
    "otsenta",
    "nobenta",
    "uno",
    "dos",
    "tres",
    "kwatro",
    "singko",
    "sais",
    "siyete",
    "otso",
    "nuwebe",
    "dies",
    "onse",
    "dose",
    "trese",
    "katorse",
    "kinse",
    "disisais",
    "disisiyete",
    "disiotso",
    "disinuwebe",
    "siyento",
    "mil",
    "milyones",
    "beinte",
    "dalawang",
    "tatlong",
    "limang",
];

#[cfg(test)]
const NOT_WORDS: &[&str] = &[
    "not", "no", "never", "none", "nothing", "without", "cannot", "hindi", "di", "'di", "wala",
    "walang", "huwag", "wag", "ayaw", "ayoko", "ayokong", "dili", "walay",
];

#[cfg(test)]
const MONTH_WORDS: &[&str] = &[
    "january",
    "february",
    "april",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
    "enero",
    "pebrero",
    "marso",
    "abril",
    "mayo",
    "hunyo",
    "hulyo",
    "agosto",
    "setyembre",
    "oktubre",
    "nobyembre",
    "disyembre",
];

#[cfg(test)]
fn is_number_word(word: &str) -> bool {
    word.chars().any(|c| c.is_numeric())
        || word
            .to_ascii_lowercase()
            .split('-')
            .any(|part| NUMBER_WORDS.contains(&part))
}

#[cfg(test)]
fn is_not_word(word: &str) -> bool {
    let normalized = word.to_ascii_lowercase().replace('\u{2019}', "'");
    normalized.ends_with("n't") || NOT_WORDS.contains(&normalized.as_str())
}

#[cfg(test)]
fn is_month_word(lower: &str) -> bool {
    MONTH_WORDS.contains(&lower)
}

pub(super) fn tokenize_field(text: &str) -> Vec<FieldToken> {
    folded_runs(text)
        .into_iter()
        .enumerate()
        .map(|(i, term)| FieldToken {
            term,
            pos: u32::try_from(i).unwrap_or(u32::MAX),
        })
        .collect()
}

pub(super) fn tokenize_transcript(
    words: &[Word],
    blocked: &BTreeSet<usize>,
) -> (Vec<TranscriptToken>, Vec<SnippetWord>) {
    let mut tokens = Vec::new();
    let mut snippet_words = Vec::new();
    let mut pos = 0u32;
    let mut run_id = 0u32;
    let mut in_gap = true;

    for (word_idx, word) in words.iter().enumerate() {
        if blocked.contains(&word_idx) || is_masked_token(&word.text) {
            if !in_gap {
                // WHY: Bump position by 1 so quoted phrases never bridge a redacted gap.
                pos = pos.saturating_add(1);
                run_id = run_id.saturating_add(1);
                in_gap = true;
            }
            continue;
        }
        let runs = folded_runs(&word.text);
        if runs.is_empty() {
            continue;
        }
        in_gap = false;
        let snippet_idx = u32::try_from(snippet_words.len()).unwrap_or(u32::MAX);
        snippet_words.push(SnippetWord {
            text: word.text.clone(),
            word_idx,
            start_ms: word.start_ms,
            run_id,
        });
        for term in runs {
            tokens.push(TranscriptToken {
                term,
                pos,
                run_id,
                snippet_idx,
            });
            pos = pos.saturating_add(1);
        }
    }
    (tokens, snippet_words)
}
