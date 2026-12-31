//! My words list, Filipino phonetic matching, prompt building, and auto-hidden titles.

use serde::{Deserialize, Serialize};

use crate::transcript::Word;

pub const MAX_MY_WORDS: usize = 60;
pub const MAX_MY_WORD_LEN: usize = 60;
pub const MAX_PROMPT_TOKENS: usize = 224;
pub const MAX_WORD_MATCHES: usize = 40;
const MAX_MATCH_SPAN_WORDS: usize = 4;

/// How Review handles words that sound like a My words entry.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WordMatchMode {
    Hear,
    #[default]
    Auto,
}

/// A saved entry in My words.
#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "MyWordEntryDto")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MyWordEntry {
    pub text: String,
    #[serde(default)]
    pub hidden: bool,
}

/// A sound-alike candidate found in a transcript.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS), ts(rename = "WordMatchDto"))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WordMatch {
    /// Entry spelling from My words.
    pub entry: String,
    /// First word index in `Review::words`.
    pub first: usize,
    /// Last word index (inclusive) in `Review::words`.
    pub last: usize,
    /// Current transcript text spanning `first..=last`.
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    /// Speaker label or code if present.
    #[serde(default)]
    pub speaker: Option<String>,
    /// Short surrounding words before the match.
    pub before: String,
    /// Short surrounding words after the match.
    pub after: String,
    /// Normalized phonetic edit distance (0.0 is identical sound key).
    pub distance: f32,
    /// False for look-alike/hyphenated words (such as `nag-cash` vs `GCash`)
    /// that may be offered for hearing but must not be changed automatically.
    pub auto_safe: bool,
}

/// A match the student heard and refused so it is not offered again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RejectedWordMatch {
    pub entry: String,
    pub first: usize,
    pub last: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

/// A replacement made automatically from My words so each can be undone.
#[cfg_attr(
    feature = "typescript",
    derive(ts_rs::TS),
    ts(rename = "AppliedWordMatchDto")
)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppliedWordMatch {
    pub id: String,
    pub entry: String,
    pub original_text: String,
    pub first: usize,
    pub last: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    #[serde(default)]
    pub undone: bool,
    /// Made by Talaris on its own, not accepted by the student. Records saved
    /// before this flag read as accepted.
    #[cfg_attr(feature = "typescript", ts(as = "Option<bool>", optional))]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto: bool,
}

const TITLE_PREFIXES: &[&str] = &[
    "ate", "kuya", "prof", "dr", "ma'am", "maam", "sir", "lola", "lolo", "aling", "mang", "mr",
    "ms", "mrs", "tita", "tito",
];

/// Returns true when `entry` begins with a Filipino or honorific title that marks
/// it as a person's name by default.
pub fn starts_with_title(entry: &str) -> bool {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return false;
    }
    let first = trimmed.split_whitespace().next().unwrap_or("");
    let normalized = first.trim_end_matches(['.', ',', ':', ';']).to_lowercase();
    TITLE_PREFIXES.contains(&normalized.as_str())
}

/// Parses pasted text separated by commas, semicolons, or newlines.
/// Trims entries, caps each entry at 60 characters, deduplicates ignoring case
/// (keeping first spelling), caps total entries at 60, and applies default
/// `hidden` state from honorific titles unless overridden by `existing`.
pub fn parse_my_words(raw: &str, existing: &[MyWordEntry]) -> Vec<MyWordEntry> {
    let mut out = Vec::new();
    let mut seen_lower = std::collections::HashSet::new();

    for piece in raw.split([',', ';', '\n', '\r']) {
        let trimmed = piece.split_whitespace().collect::<Vec<_>>().join(" ");
        if trimmed.is_empty() {
            continue;
        }
        let capped: String = trimmed.chars().take(MAX_MY_WORD_LEN).collect();
        let capped = capped.trim().to_string();
        if capped.is_empty() {
            continue;
        }
        let key = capped.to_lowercase();
        if !seen_lower.insert(key.clone()) {
            continue;
        }
        let hidden = existing
            .iter()
            .find(|e| e.text.to_lowercase() == key)
            .map(|e| e.hidden)
            .unwrap_or_else(|| starts_with_title(&capped));
        out.push(MyWordEntry {
            text: capped,
            hidden,
        });
        if out.len() >= MAX_MY_WORDS {
            break;
        }
    }

    out
}

/// Normalizes and validates an explicit list of `MyWordEntry` items.
pub fn normalize_my_words(entries: &[MyWordEntry]) -> Vec<MyWordEntry> {
    let mut out = Vec::new();
    let mut seen_lower = std::collections::HashSet::new();
    for entry in entries {
        let trimmed = entry.text.split_whitespace().collect::<Vec<_>>().join(" ");
        if trimmed.is_empty() {
            continue;
        }
        let capped: String = trimmed.chars().take(MAX_MY_WORD_LEN).collect();
        let capped = capped.trim().to_string();
        if capped.is_empty() {
            continue;
        }
        let key = capped.to_lowercase();
        if !seen_lower.insert(key) {
            continue;
        }
        out.push(MyWordEntry {
            text: capped,
            hidden: entry.hidden,
        });
        if out.len() >= MAX_MY_WORDS {
            break;
        }
    }
    out
}

/// Conservative token estimate for `whisper-cli --prompt` (224-token limit).
/// Uses the larger of whitespace word count (+ punctuation/subword headroom)
/// and `ceil(chars / 3)` so Filipino/Taglish names never overflow the limit.
pub fn estimate_prompt_tokens(text: &str) -> usize {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let char_count = trimmed.chars().count();
    let word_count = trimmed.split_whitespace().count();
    let punct_count = trimmed
        .chars()
        .filter(|c| !c.is_alphanumeric() && !c.is_whitespace())
        .count();
    let by_chars = char_count.div_ceil(3);
    let by_words = word_count + punct_count;
    by_chars.max(by_words)
}

/// Builds the `--prompt` string in the order pasted, staying within
/// `MAX_PROMPT_TOKENS`. Returns `None` if no entries fit or the list is empty.
pub fn build_whisper_prompt(entries: &[MyWordEntry]) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for entry in entries {
        let trimmed = entry.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut candidate = parts.join(", ");
        if !candidate.is_empty() {
            candidate.push_str(", ");
        }
        candidate.push_str(trimmed);
        if estimate_prompt_tokens(&candidate) > MAX_PROMPT_TOKENS {
            break;
        }
        parts.push(trimmed.to_string());
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(", "))
    }
}

/// Canonical spelling comparison key (case-insensitive, alphanumeric + spaces collapsed).
fn exact_key(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Spelling comparison that keeps word breaks, so "Rosa linda" is still a
/// mishearing of "Rosalinda" while case and punctuation are not.
fn spelling_key(s: &str) -> String {
    s.split_whitespace()
        .map(exact_key)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Sound key tuned for Filipino/Taglish spelling differences:
/// - expands `brgy` -> `barangay`
/// - `k`, `c`, `q` -> `k`
/// - `f`, `p`, `ph` -> `p`
/// - `v`, `b` -> `b`
/// - `z`, `s`, `sh` -> `s`
/// - `g` before `e`/`i` or `ji` -> `j`
/// - `ie`, `ey`, `ay` smoothed
/// - collapses doubled letters and strips spaces/punctuation.
pub fn sound_key(raw: &str) -> String {
    let lowered: String = raw
        .to_lowercase()
        .replace('ñ', "n")
        .replace(['á', 'à', 'â'], "a")
        .replace(['é', 'è'], "e")
        .replace(['í', 'ì'], "i")
        .replace(['ó', 'ò'], "o")
        .replace(['ú', 'ù'], "u");

    // Expand common Filipino abbreviations word by word before stripping spaces.
    let expanded = lowered
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|token| match token {
            "brgy" | "bgy" => "barangay",
            "prof" => "propesor",
            "dr" => "doktor",
            "mr" => "mister",
            "mrs" => "misis",
            "ms" => "mis",
            other => other,
        })
        .collect::<String>();

    let chars: Vec<char> = expanded.chars().collect();
    let mut mapped = String::with_capacity(chars.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        let ch = match (c, next) {
            ('p', Some('h')) => {
                i += 1;
                'p'
            }
            ('s', Some('h')) => {
                i += 1;
                's'
            }
            ('c', Some('h')) => {
                i += 1;
                'c'
            }
            ('c', Some('k')) => {
                i += 1;
                'k'
            }
            ('g', Some('e')) | ('g', Some('i')) | ('g', Some('c')) => 'j',
            ('k', _) | ('c', _) | ('q', _) => 'k',
            ('f', _) | ('p', _) => 'p',
            ('v', _) | ('b', _) => 'b',
            ('z', _) | ('s', _) => 's',
            ('x', _) => 's',
            ('y', _) => 'i',
            (other, _) if other.is_alphanumeric() => other,
            _ => {
                i += 1;
                continue;
            }
        };
        if !mapped.ends_with(ch) {
            mapped.push(ch);
        }
        i += 1;
    }
    mapped
}

/// Levenshtein edit distance on Unicode scalar values.
pub fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.is_empty() {
        return b.len();
    }
    if b.is_empty() {
        return a.len();
    }
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr = vec![0usize; b.len() + 1];
    for (i, &ac) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &bc) in b.iter().enumerate() {
            let cost = usize::from(ac != bc);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b.len()]
}

/// False when `span` holds a neighbour of the misheard words. The distance limit
/// cannot tell: a long entry stays within it with a short word added.
///
/// A word after the name has to complete its sound exactly, or bring it closer
/// by more than one sound, or "Dimaculang ang" would take the "ang". A word
/// before it has to bring it closer, or tie by supplying the opening sound, as
/// "ji" does in "ji kash" for "GCash".
fn every_word_belongs(span: &[Word], span_sound: &str, entry_sound: &str) -> bool {
    let distance = edit_distance(span_sound, entry_sound);
    let opening = entry_sound.chars().next();
    (1..span.len()).all(|cut| {
        let without_last = sound_key(&joined_text(&span[..span.len() - cut]));
        let without_first = sound_key(&joined_text(&span[cut..]));
        let leading = edit_distance(&without_first, entry_sound);
        let trailing = edit_distance(&without_last, entry_sound);
        (trailing > distance + 1 || (distance == 0 && trailing > 0))
            && (leading > distance
                || (leading == distance
                    && span_sound.chars().next() == opening
                    && without_first.chars().next() != opening))
    })
}

fn joined_text(words: &[Word]) -> String {
    words
        .iter()
        .map(|w| w.text.as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Whether any of words `first..=last` already sits in a right spelling of the
/// entry. Swapping the entry in for part of one, such as "Liwayway" inside
/// "Ate Liwayway", would write the rest twice.
fn already_spelled(words: &[Word], first: usize, last: usize, entry_spelling: &str) -> bool {
    (first.saturating_sub(MAX_MATCH_SPAN_WORDS - 1)..=last).any(|from| {
        (from.max(first)..(from + MAX_MATCH_SPAN_WORDS).min(words.len()))
            .any(|to| spelling_key(&joined_text(&words[from..=to])) == entry_spelling)
    })
}

fn is_hyphenated_lookalike(span_text: &str, entry_text: &str) -> bool {
    let span_trimmed = span_text.trim();
    if !span_trimmed.contains('-') || entry_text.contains('-') {
        return false;
    }
    // E.g. "nag-cash" vs "GCash": hyphenated prefix makes it a look-alike.
    true
}

fn max_distance_for(key_len: usize) -> usize {
    if key_len <= 3 {
        1
    } else if key_len <= 6 {
        2
    } else {
        (key_len / 3).clamp(2, 5)
    }
}

fn span_overlaps_locked(first: usize, last: usize, locked_ranges: &[(usize, usize)]) -> bool {
    locked_ranges
        .iter()
        .any(|&(lf, ll)| first <= ll && last >= lf)
}

fn is_rejected(
    entry: &str,
    first: usize,
    last: usize,
    start_ms: u64,
    end_ms: u64,
    rejected: &[RejectedWordMatch],
) -> bool {
    let entry_lower = entry.to_lowercase();
    rejected.iter().any(|r| {
        r.entry.to_lowercase() == entry_lower
            && ((first <= r.last && last >= r.first)
                || (start_ms < r.end_ms && end_ms > r.start_ms))
    })
}

/// Finds up to `MAX_WORD_MATCHES` non-overlapping spans of 1..=4 words that sound
/// like a My words entry but are spelled differently.
///
/// Locked quote ranges and previously rejected matches are skipped.
pub fn find_word_matches(
    words: &[Word],
    entries: &[MyWordEntry],
    locked_ranges: &[(usize, usize)],
    rejected: &[RejectedWordMatch],
) -> Vec<WordMatch> {
    if words.is_empty() || entries.is_empty() {
        return Vec::new();
    }

    let prepared: Vec<(&MyWordEntry, String, String, usize)> = entries
        .iter()
        .filter_map(|e| {
            let trimmed = e.text.trim();
            let spelling = spelling_key(trimmed);
            let sk = sound_key(trimmed);
            if exact_key(trimmed).len() < 3 || sk.len() < 3 {
                return None;
            }
            let word_count = trimmed.split_whitespace().count();
            Some((e, spelling, sk, word_count))
        })
        .collect();

    if prepared.is_empty() {
        return Vec::new();
    }

    let mut candidates: Vec<WordMatch> = Vec::new();
    let n = words.len();

    for first in 0..n {
        for span_len in 1..=MAX_MATCH_SPAN_WORDS {
            let last = first + span_len - 1;
            if last >= n {
                break;
            }
            // Do not cross speaker/segment boundaries.
            if words[first..=last].windows(2).any(|w| {
                w[0].speaker != w[1].speaker
                    || (w[0].speaker.is_none() && w[0].segment != w[1].segment)
            }) {
                break;
            }
            if span_overlaps_locked(first, last, locked_ranges) {
                continue;
            }
            let span_text = joined_text(&words[first..=last]);
            let clean_span = span_text.trim_matches(|c: char| !c.is_alphanumeric() && c != '-');
            if clean_span.is_empty() {
                continue;
            }
            let span_exact = exact_key(clean_span);
            let span_sound = sound_key(clean_span);
            if span_exact.len() < 2 || span_sound.len() < 2 {
                continue;
            }

            let start_ms = words[first].start_ms;
            let end_ms = words[last].end_ms;

            for &(entry, ref entry_spelling, ref entry_sound, entry_words) in &prepared {
                // Avoid wild length mismatches.
                let max_words = (entry_words + 2).min(MAX_MATCH_SPAN_WORDS);
                if span_len > max_words {
                    continue;
                }
                if is_rejected(&entry.text, first, last, start_ms, end_ms, rejected) {
                    continue;
                }

                let dist = edit_distance(&span_sound, entry_sound);
                let max_len = span_sound.chars().count().max(entry_sound.chars().count());
                let max_dist = max_distance_for(entry_sound.chars().count());
                if dist > max_dist {
                    continue;
                }
                let norm_dist = dist as f32 / max_len.max(1) as f32;
                if norm_dist > 0.55 {
                    continue;
                }
                if !every_word_belongs(&words[first..=last], &span_sound, entry_sound)
                    || already_spelled(words, first, last, entry_spelling)
                {
                    continue;
                }

                let hyphen_lookalike = is_hyphenated_lookalike(clean_span, &entry.text);
                // Only auto-replace tight sound matches without hyphenated prefix ambiguity.
                let auto_safe = !hyphen_lookalike && norm_dist <= 0.34;

                let before_start = first.saturating_sub(3);
                let after_end = (last + 4).min(n);
                let before = words[before_start..first]
                    .iter()
                    .map(|w| w.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                let after = words[last + 1..after_end]
                    .iter()
                    .map(|w| w.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");

                candidates.push(WordMatch {
                    entry: entry.text.clone(),
                    first,
                    last,
                    text: clean_span.to_string(),
                    start_ms,
                    end_ms,
                    speaker: words[first].speaker.clone(),
                    before,
                    after,
                    distance: norm_dist,
                    auto_safe,
                });
            }
        }
    }

    // Best matches first: lowest normalized distance, then earlier in transcript.
    candidates.sort_by(|a, b| {
        a.distance
            .total_cmp(&b.distance)
            .then_with(|| a.first.cmp(&b.first))
            .then_with(|| b.last.cmp(&a.last))
    });

    // Greedily pick non-overlapping matches up to MAX_WORD_MATCHES.
    let mut selected: Vec<WordMatch> = Vec::new();
    for cand in candidates {
        if selected.len() >= MAX_WORD_MATCHES {
            break;
        }
        if selected
            .iter()
            .any(|s| cand.first <= s.last && cand.last >= s.first)
        {
            continue;
        }
        selected.push(cand);
    }

    // Return in reading order for the student.
    selected.sort_by_key(|a| a.first);
    selected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str, start_ms: u64, end_ms: u64, segment: u32) -> Word {
        Word {
            text: text.to_string(),
            start_ms,
            end_ms,
            segment,
            speaker: Some("P04".to_string()),
            p: Some(0.9),
            speaker_source: None,
            speaker_unsure: false,
        }
    }

    /// Intent: parser trims, splits on commas/newlines, removes repeats ignoring case,
    /// caps at 60 entries and 60 chars each, and auto-marks titles as hidden.
    #[test]
    fn parser_enforces_limits_dedup_and_title_hiding() {
        let long = "A".repeat(75);
        let raw =
            format!("GCash, gcash\nAte Liwayway; Prof. Dimaculangan, {long}, Brgy. San Roque");
        let parsed = parse_my_words(&raw, &[]);
        assert_eq!(parsed.len(), 5);
        assert_eq!(
            parsed[0],
            MyWordEntry {
                text: "GCash".into(),
                hidden: false
            }
        );
        assert_eq!(
            parsed[1],
            MyWordEntry {
                text: "Ate Liwayway".into(),
                hidden: true
            }
        );
        assert_eq!(
            parsed[2],
            MyWordEntry {
                text: "Prof. Dimaculangan".into(),
                hidden: true
            }
        );
        assert_eq!(parsed[3].text.chars().count(), 60);
        assert_eq!(
            parsed[4],
            MyWordEntry {
                text: "Brgy. San Roque".into(),
                hidden: false
            }
        );

        // Existing toggle overrides default title hiding.
        let toggled = vec![MyWordEntry {
            text: "Ate Liwayway".into(),
            hidden: false,
        }];
        let reparsed = parse_my_words("Ate Liwayway", &toggled);
        assert!(!reparsed[0].hidden);

        // Enforce 60 entry maximum.
        let many = (1..=80)
            .map(|i| format!("Term{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let capped = parse_my_words(&many, &[]);
        assert_eq!(capped.len(), 60);
        assert_eq!(capped[0].text, "Term1");
        assert_eq!(capped[59].text, "Term60");
    }

    /// Intent: prompt respects the 224-token budget in the order pasted.
    #[test]
    fn prompt_builder_respects_token_limit() {
        assert_eq!(build_whisper_prompt(&[]), None);
        let entries: Vec<MyWordEntry> = (1..=60)
            .map(|i| MyWordEntry {
                text: format!("Philippine Barangay Sample Term Number {i}"),
                hidden: false,
            })
            .collect();
        let prompt = build_whisper_prompt(&entries).expect("prompt should be non-empty");
        assert!(estimate_prompt_tokens(&prompt) <= MAX_PROMPT_TOKENS);
        assert!(prompt.starts_with("Philippine Barangay Sample Term Number 1"));
        assert!(!prompt.contains("Number 60"));
    }

    /// Intent: finds sound-alikes, skips locked quotes & rejected matches,
    /// and marks look-alikes like `nag-cash` vs `GCash` as not auto-safe.
    #[test]
    fn phonetic_matcher_handles_sounds_lookalikes_locks_and_refusals() {
        let entries = vec![
            MyWordEntry {
                text: "GCash".into(),
                hidden: false,
            },
            MyWordEntry {
                text: "Ate Liwayway".into(),
                hidden: true,
            },
            MyWordEntry {
                text: "Brgy. San Roque".into(),
                hidden: false,
            },
        ];
        let words = vec![
            word("pwede", 0, 200, 0),
            word("ji", 200, 400, 0),
            word("kash", 400, 600, 0),
            word("yung", 600, 800, 0),
            word("bayad", 800, 1000, 0),
            word("nag-cash", 1200, 1500, 1),
            word("ako", 1500, 1700, 1),
            word("si", 2000, 2100, 2),
            word("ate", 2100, 2300, 2),
            word("lie", 2300, 2500, 2),
            word("way", 2500, 2700, 2),
            word("way", 2700, 2900, 2),
        ];

        let matches = find_word_matches(&words, &entries, &[], &[]);
        let gcash = matches
            .iter()
            .find(|m| m.text == "ji kash")
            .expect("should find ji kash");
        assert_eq!(gcash.entry, "GCash");
        assert!(gcash.auto_safe, "ji kash should be auto_safe for GCash");

        let lookalike = matches
            .iter()
            .find(|m| m.text == "nag-cash")
            .expect("should offer nag-cash");
        assert_eq!(lookalike.entry, "GCash");
        assert!(!lookalike.auto_safe, "nag-cash must never be auto-replaced");

        let liway = matches
            .iter()
            .find(|m| m.entry == "Ate Liwayway")
            .expect("should find Ate Liwayway");
        assert!(liway.auto_safe);

        // Locked quote prevents matching.
        let locked = vec![(1, 2)];
        let after_lock = find_word_matches(&words, &entries, &locked, &[]);
        assert!(after_lock.iter().all(|m| m.text != "ji kash"));

        // Rejected match stays refused.
        let rejected = vec![RejectedWordMatch {
            entry: "GCash".into(),
            first: 5,
            last: 5,
            start_ms: 1200,
            end_ms: 1500,
            text: "nag-cash".into(),
        }];
        let after_refuse = find_word_matches(&words, &entries, &[], &rejected);
        assert!(after_refuse.iter().all(|m| m.text != "nag-cash"));
    }

    /// Intent: a match covers only the words that were misheard, never a
    /// neighbour, while a name the engine split into pieces still matches whole.
    #[test]
    fn a_match_never_takes_in_an_unrelated_neighbour() {
        let found = |entry: &str, spoken: &str| {
            let entries = [MyWordEntry {
                text: entry.into(),
                hidden: false,
            }];
            let words: Vec<Word> = spoken
                .split(' ')
                .zip(0u64..)
                .map(|(text, i)| word(text, i * 200, (i + 1) * 200, 0))
                .collect();
            find_word_matches(&words, &entries, &[], &[])
                .into_iter()
                .map(|m| m.text)
                .collect::<Vec<_>>()
        };

        for (entry, spoken) in [
            ("Rosalinda", "Rosalinda my mother"),
            ("Rosalinda", "my Rosalinda said"),
            ("Rosalinda", "Rosalinda a teacher"),
            ("Ate Liwayway", "Ate Liwayway ko"),
        ] {
            assert_eq!(found(entry, spoken), Vec::<String>::new(), "{spoken}");
        }

        for (entry, spoken, heard) in [
            ("Rosalinda", "Rosalinde my mother", "Rosalinde"),
            ("Rosalinda", "Rosalinde a teacher", "Rosalinde"),
            ("Rosalinda", "Rosalin my mother", "Rosalin"),
            ("Rosalinda", "Rosalin at home", "Rosalin"),
            ("Rosalinda", "Rosalin sa kanto", "Rosalin"),
            ("Rosalinda", "Rosalin da po", "Rosalin da"),
            ("Dimaculangan", "Dimaculang ang sabi", "Dimaculang"),
            ("Rosalinda", "Rosa linda my mother", "Rosa linda"),
            ("Rosalinda", "Rosa linda", "Rosa linda"),
            ("GCash", "sa kash tayo", "kash"),
            ("GCash", "pwede ji kash po", "ji kash"),
            ("GCash", "gee cash po", "gee cash"),
            ("Ate Liwayway", "si ate lie way way po", "ate lie way way"),
        ] {
            assert_eq!(found(entry, spoken), [heard], "{spoken}");
        }
    }

    /// Intent: Review keeps original text, preserves timestamps, refuses locked
    /// quotes, keeps refused matches refused after save/reload, leaves look-alikes
    /// unchanged in auto mode, and supports individual Undo.
    #[test]
    fn review_word_match_lifecycle_and_auto_undo() {
        use crate::transcript::{Highlight, Review, Transcript};

        let dir = tempfile::tempdir().unwrap();
        let raw = Transcript {
            words: vec![
                word("pwede", 0, 200, 0),
                word("ji", 200, 450, 0),
                word("kash", 450, 700, 0),
                word("tapos", 700, 900, 0),
                word("nag-cash", 900, 1200, 0),
                word("ako", 1200, 1400, 0),
            ],
        };
        crate::fsutil::write_json(&dir.path().join(crate::transcript::RAW_FILE), &raw).unwrap();

        let entries = vec![MyWordEntry {
            text: "GCash".into(),
            hidden: false,
        }];
        let mut review = Review::load(dir.path()).unwrap();

        // Auto mode changes "ji kash" -> "GCash" and leaves "nag-cash" untouched.
        let applied_count = review.apply_auto_word_matches(&entries).unwrap();
        assert_eq!(applied_count, 1);
        assert_eq!(review.words[1].text, "GCash");
        assert_eq!(review.words[1].start_ms, 200);
        assert_eq!(review.words[1].end_ms, 700);
        assert!(review.words.iter().any(|w| w.text == "nag-cash"));
        assert!(!review.fixes.is_empty(), "original text must stay in fixes");

        // Running auto again is a no-op once marked ran.
        assert_eq!(review.apply_auto_word_matches(&entries).unwrap(), 0);

        // Individual Undo restores "ji kash" and records refusal.
        let match_id = review.applied_word_matches[0].id.clone();
        review.undo_applied_word_match(&match_id).unwrap();
        assert_eq!(review.words[1].text, "ji");
        assert_eq!(review.words[2].text, "kash");
        assert!(review.applied_word_matches[0].undone);

        // Save and reload: refused match stays refused.
        review.save(dir.path()).unwrap();
        let mut reloaded = Review::load(dir.path()).unwrap();
        let remaining = reloaded.word_matches(&entries);
        assert!(remaining.iter().all(|m| m.text != "ji kash"));

        // Refuse "nag-cash" too and confirm it stays refused.
        let look = remaining
            .iter()
            .find(|m| m.text == "nag-cash")
            .unwrap()
            .clone();
        reloaded
            .refuse_word_match(look.first, look.last, &look.entry)
            .unwrap();
        reloaded.save(dir.path()).unwrap();
        let reloaded2 = Review::load(dir.path()).unwrap();
        assert!(reloaded2.word_matches(&entries).is_empty());

        // Locked quote cannot be changed by apply_word_match.
        let mut locked_review = Review::fresh(dir.path()).unwrap();
        locked_review.highlights.push(Highlight {
            id: "q-1".into(),
            first: 1,
            last: 2,
            checked: true,
            ..Default::default()
        });
        assert!(locked_review.apply_word_match(1, 2, "GCash").is_err());
    }

    /// Intent: a resumed transcription job records and keeps the same prompt
    /// even if the engine provides a different prompt on resume.
    #[test]
    fn resumed_job_keeps_original_prompt() {
        use crate::audio::write_wav;
        use crate::engine::{Control, Mode, Segment, TimedWord, TranscriptionEngine};
        use crate::job::{Outcome, transcribe_job};
        use crate::manifest::Manifest;
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct FakeEngine {
            prompt: Option<String>,
            calls: AtomicUsize,
            stop_after: usize,
        }
        impl TranscriptionEngine for FakeEngine {
            fn model(&self) -> String {
                "m1".into()
            }
            fn language(&self) -> String {
                "tl".into()
            }
            fn prompt(&self) -> Option<&str> {
                self.prompt.as_deref()
            }
            fn transcribe(
                &self,
                _wav: &[u8],
                control: &Control,
            ) -> crate::error::Result<Option<Vec<Segment>>> {
                let n = self.calls.fetch_add(1, Ordering::SeqCst);
                if n >= self.stop_after {
                    control.request(crate::engine::Stop::Pause);
                    return Ok(None);
                }
                Ok(Some(vec![Segment {
                    words: vec![TimedWord {
                        text: "GCash".into(),
                        start_ms: 0,
                        end_ms: 300,
                        p: Some(0.95),
                    }],
                }]))
            }
        }

        let dir = tempfile::tempdir().unwrap();
        Manifest::create(dir.path(), "INT-PROMPT").unwrap();
        // ~6 seconds of silence: single chunk test; check prompt recorded.
        let samples = vec![0i16; 16_000 * 6];
        write_wav(&dir.path().join(crate::recording::AUDIO_FILE), &samples).unwrap();

        let first = FakeEngine {
            prompt: Some("GCash, Brgy. San Roque".into()),
            calls: AtomicUsize::new(0),
            stop_after: 0,
        };
        let control = Control::new(Mode::Fast);
        assert!(matches!(
            transcribe_job(dir.path(), &first, &control, |_, _| {}).unwrap(),
            Outcome::Paused
        ));
        let m1 = Manifest::load(dir.path()).unwrap();
        assert_eq!(
            m1.transcription.as_ref().unwrap().prompt.as_deref(),
            Some("GCash, Brgy. San Roque")
        );

        // Resume with a different prompt on the engine: manifest keeps the original prompt.
        let second = FakeEngine {
            prompt: Some("Completely Different Words".into()),
            calls: AtomicUsize::new(0),
            stop_after: 10,
        };
        let control2 = Control::new(Mode::Fast);
        assert!(matches!(
            transcribe_job(dir.path(), &second, &control2, |_, _| {}).unwrap(),
            Outcome::Completed(_)
        ));
        let m2 = Manifest::load(dir.path()).unwrap();
        assert_eq!(
            m2.transcription.as_ref().unwrap().prompt.as_deref(),
            Some("GCash, Brgy. San Roque")
        );
    }
}
