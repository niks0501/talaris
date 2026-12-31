//! Labels, offline suggestions and cross-interview themes.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::export::checked_passage;
use crate::manifest::Manifest;
use crate::transcript::{Review, plain};

pub const DEFAULT_SUGGESTION_LIMIT: usize = 2;

const STOP_WORDS: [&str; 22] = [
    "the", "and", "for", "that", "this", "with", "from", "have", "has", "had", "was", "were",
    "are", "but", "not", "you", "your", "they", "their", "our", "ang", "mga",
];

/// Trims, collapses whitespace runs, and strips outer non-alphanumeric symbols.
pub fn clean_label(raw: &str) -> String {
    let trimmed = raw.trim_matches(|c: char| !c.is_alphanumeric());
    trimmed.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Comparison key with case, spaces, and symbols removed.
pub fn label_key(raw: &str) -> String {
    plain(raw)
}

/// Unifies `raw` against `existing` labels, keeping the first spelling seen.
/// Returns `(canonical_label, joined_existing)`.
pub fn unify_label(existing: &[String], raw: &str) -> Result<(String, bool)> {
    let cleaned = clean_label(raw);
    let key = label_key(&cleaned);
    if key.is_empty() {
        return Err(Error::Invalid("a label cannot be empty".into()));
    }
    if let Some(found) = existing.iter().find(|label| label_key(label) == key) {
        return Ok((found.clone(), true));
    }
    Ok((cleaned, false))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InterviewData {
    pub manifest: Manifest,
    pub review: Review,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeQuote {
    pub interview_id: String,
    pub highlight_index: usize,
    pub highlight_id: String,
    pub speaker_code: String,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub note: String,
    pub checked: bool,
    pub heard: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeRow {
    pub key: String,
    pub name: String,
    pub people_count: usize,
    pub quote_count: usize,
    pub quotes: Vec<ThemeQuote>,
}

fn content_words(text: &str) -> BTreeSet<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .map(str::to_lowercase)
        .filter(|w| w.len() >= 3 && !STOP_WORDS.contains(&w.as_str()))
        .collect()
}

/// Builds the theme table from locked, labelled, code-attributed quotes across
/// every interview not listed in `excluded_ids`. Hidden names stay masked as
/// `[name]`. Ranked by people, then quotes, then name.
pub fn build_themes(interviews: &[InterviewData], excluded_ids: &[String]) -> Vec<ThemeRow> {
    let excluded: BTreeSet<&str> = excluded_ids.iter().map(String::as_str).collect();
    let mut rows: BTreeMap<String, (String, BTreeSet<String>, Vec<ThemeQuote>)> = BTreeMap::new();

    for interview in interviews {
        if excluded.contains(interview.manifest.interview_id.as_str()) {
            continue;
        }
        for (hl_idx, hl) in interview.review.highlights.iter().enumerate() {
            if !hl.checked || hl.labels.is_empty() {
                continue;
            }
            let Ok((text, code, _)) = checked_passage(&interview.review, &interview.manifest, hl)
            else {
                continue;
            };
            let Ok(words) = interview.review.highlighted(hl) else {
                continue;
            };
            let quote = ThemeQuote {
                interview_id: interview.manifest.interview_id.clone(),
                highlight_index: hl_idx,
                highlight_id: hl.id.clone(),
                speaker_code: code.clone(),
                text,
                start_ms: words.first().map_or(0, |w| w.start_ms),
                end_ms: words.last().map_or(0, |w| w.end_ms),
                note: hl.note.clone(),
                checked: hl.checked,
                heard: hl.heard,
            };
            let mut seen_on_quote = BTreeSet::new();
            for label in &hl.labels {
                let key = label_key(label);
                if key.is_empty() || !seen_on_quote.insert(key.clone()) {
                    continue;
                }
                let entry = rows
                    .entry(key)
                    .or_insert_with(|| (clean_label(label), BTreeSet::new(), Vec::new()));
                entry.1.insert(code.clone());
                entry.2.push(quote.clone());
            }
        }
    }

    let mut result: Vec<ThemeRow> = rows
        .into_iter()
        .map(|(key, (name, people, quotes))| ThemeRow {
            key,
            name,
            people_count: people.len(),
            quote_count: quotes.len(),
            quotes,
        })
        .collect();

    result.sort_by(|a, b| {
        b.people_count
            .cmp(&a.people_count)
            .then_with(|| b.quote_count.cmp(&a.quote_count))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    result
}

/// Suggests up to `limit` labels offline from labels already used on locked,
/// code-attributed quotes across non-excluded interviews. Masked words stay
/// masked and never leak into word matching.
pub fn suggest_labels(
    quote_text: &str,
    interviews: &[InterviewData],
    excluded_ids: &[String],
    existing_on_quote: &[String],
    limit: usize,
) -> Vec<String> {
    let target_words = content_words(quote_text);
    let already: BTreeSet<String> = existing_on_quote
        .iter()
        .map(|l| label_key(l))
        .filter(|k| !k.is_empty())
        .collect();
    let excluded: BTreeSet<&str> = excluded_ids.iter().map(String::as_str).collect();

    struct Candidate {
        name: String,
        people: BTreeSet<String>,
        quotes: usize,
        words: BTreeSet<String>,
    }

    let mut candidates: BTreeMap<String, Candidate> = BTreeMap::new();
    for interview in interviews {
        if excluded.contains(interview.manifest.interview_id.as_str()) {
            continue;
        }
        for hl in &interview.review.highlights {
            if !hl.checked || hl.labels.is_empty() {
                continue;
            }
            let Ok((text, code, _)) = checked_passage(&interview.review, &interview.manifest, hl)
            else {
                continue;
            };
            let hl_words = content_words(&text);
            for label in &hl.labels {
                let key = label_key(label);
                if key.is_empty() || already.contains(&key) {
                    continue;
                }
                let entry = candidates.entry(key).or_insert_with(|| Candidate {
                    name: clean_label(label),
                    people: BTreeSet::new(),
                    quotes: 0,
                    words: BTreeSet::new(),
                });
                entry.people.insert(code.clone());
                entry.quotes += 1;
                entry.words.extend(hl_words.iter().cloned());
            }
        }
    }

    let mut scored: Vec<(usize, usize, usize, String)> = candidates
        .into_values()
        .map(|c| {
            let shared = target_words.intersection(&c.words).count();
            (shared, c.people.len(), c.quotes, c.name)
        })
        .collect();

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.3.to_lowercase().cmp(&b.3.to_lowercase()))
    });
    scored.into_iter().take(limit).map(|x| x.3).collect()
}

/// Undo token keyed by stable highlight ID (never a mutable list index).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelEditUndo {
    pub highlight_id: String,
    pub old_labels: Vec<String>,
}

/// Moves one quote's label from `from` to `to` without touching words, times,
/// note, heard, or lock. Existing target spellings are resolved canonically
/// against `known_labels` (first spelling wins).
pub fn move_quote(
    review: &mut Review,
    highlight_index: usize,
    from: Option<&str>,
    to: Option<&str>,
    known_labels: &[String],
) -> Result<LabelEditUndo> {
    review.ensure_highlight_ids()?;
    let hl = review
        .highlights
        .get_mut(highlight_index)
        .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
    let highlight_id = hl.id.clone();
    let old_labels = hl.labels.clone();

    match (from, to) {
        (None, None) => {
            return Err(Error::Invalid("nothing to change on that quote".into()));
        }
        (None, Some(to_raw)) => {
            let (canonical, _) = unify_label(known_labels, to_raw)?;
            let to_key = label_key(&canonical);
            if !hl.labels.iter().any(|l| label_key(l) == to_key) {
                hl.labels.push(canonical);
            }
        }
        (Some(from_raw), None) => {
            let from_key = label_key(from_raw);
            hl.labels.retain(|l| label_key(l) != from_key);
        }
        (Some(from_raw), Some(to_raw)) => {
            let (canonical, _) = unify_label(known_labels, to_raw)?;
            let from_key = label_key(from_raw);
            let to_key = label_key(&canonical);
            if from_key == to_key {
                return Ok(LabelEditUndo {
                    highlight_id,
                    old_labels,
                });
            }
            let already_has_to = hl.labels.iter().any(|l| label_key(l) == to_key);
            if already_has_to {
                hl.labels.retain(|l| label_key(l) != from_key);
            } else {
                let mut replaced = false;
                for label in &mut hl.labels {
                    if label_key(label) == from_key {
                        *label = canonical.clone();
                        replaced = true;
                        break;
                    }
                }
                if replaced {
                    let mut seen = BTreeSet::new();
                    hl.labels.retain(|l| seen.insert(label_key(l)));
                }
            }
        }
    }

    Ok(LabelEditUndo {
        highlight_id,
        old_labels,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeUndoEntry {
    pub interview_id: String,
    pub highlight_id: String,
    pub old_labels: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ThemeUndo {
    pub entries: Vec<ThemeUndoEntry>,
}

/// Renames theme `old_name` to `new_name` across included interviews only.
/// Allows explicit spelling changes on the existing theme.
pub fn rename_theme(
    interviews: &mut [InterviewData],
    excluded_ids: &[String],
    old_name: &str,
    new_name: &str,
) -> Result<ThemeUndo> {
    let excluded: BTreeSet<&str> = excluded_ids.iter().map(String::as_str).collect();
    replace_theme_label(interviews, &excluded, old_name, new_name)
}

fn replace_theme_label(
    interviews: &mut [InterviewData],
    excluded: &BTreeSet<&str>,
    from: &str,
    to: &str,
) -> Result<ThemeUndo> {
    let from_key = label_key(from);
    let cleaned_to = clean_label(to);
    let to_key = label_key(&cleaned_to);
    if from_key.is_empty() || to_key.is_empty() {
        return Err(Error::Invalid("a theme name cannot be empty".into()));
    }

    let mut entries = Vec::new();
    for interview in interviews.iter_mut() {
        if excluded.contains(interview.manifest.interview_id.as_str()) {
            continue;
        }
        interview.review.ensure_highlight_ids()?;
        for hl in &mut interview.review.highlights {
            if !hl.labels.iter().any(|l| label_key(l) == from_key) {
                continue;
            }
            let old_labels = hl.labels.clone();
            let already_has_to =
                from_key != to_key && hl.labels.iter().any(|l| label_key(l) == to_key);
            if already_has_to {
                hl.labels.retain(|l| label_key(l) != from_key);
            } else {
                let mut seen = BTreeSet::new();
                let mut updated = Vec::with_capacity(hl.labels.len());
                for label in &hl.labels {
                    let next = if label_key(label) == from_key {
                        cleaned_to.clone()
                    } else {
                        label.clone()
                    };
                    if seen.insert(label_key(&next)) {
                        updated.push(next);
                    }
                }
                hl.labels = updated;
            }
            if hl.labels != old_labels {
                entries.push(ThemeUndoEntry {
                    interview_id: interview.manifest.interview_id.clone(),
                    highlight_id: hl.id.clone(),
                    old_labels,
                });
            }
        }
    }
    Ok(ThemeUndo { entries })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcript::{Highlight, Word};

    fn sample_interview(
        id: &str,
        speaker: &str,
        code: &str,
        words: &[&str],
        labels: &[&str],
        checked: bool,
    ) -> InterviewData {
        let mut participant_codes = BTreeMap::new();
        participant_codes.insert(speaker.to_string(), code.to_string());
        let word_vec: Vec<Word> = words
            .iter()
            .enumerate()
            .map(|(i, text)| Word {
                text: (*text).to_string(),
                start_ms: (i as u64) * 500,
                end_ms: (i as u64) * 500 + 400,
                segment: 0,
                speaker: Some(speaker.to_string()),
                p: Some(0.95),
                speaker_source: None,
                speaker_unsure: false,
            })
            .collect();
        let last = word_vec.len() - 1;
        InterviewData {
            manifest: Manifest {
                interview_id: id.to_string(),
                display_name: None,
                participant_codes,
                last_export_format: None,
                transcription: None,
            },
            review: Review {
                words: word_vec,
                highlights: vec![Highlight {
                    id: "q-1".into(),
                    first: 0,
                    last,
                    checked,
                    labels: labels.iter().map(|s| (*s).to_string()).collect(),
                    note: "important".into(),
                    heard: checked,
                    hidden: Vec::new(),
                }],
                fixes: Vec::new(),
                next_highlight_id: 2,
                last_word: None,
                ..Review::default()
            },
        }
    }

    /// Intent: labels unify ignoring case, spaces, and symbols, keeping first spelling.
    #[test]
    fn label_unify_keeps_first_spelling() {
        let existing = vec!["Offline need".to_string()];
        assert_eq!(
            unify_label(&existing, "offline-NEED!").unwrap(),
            ("Offline need".to_string(), true)
        );
        assert_eq!(
            unify_label(&existing, "  Time   lost!! ").unwrap(),
            ("Time lost".to_string(), false)
        );
        assert!(unify_label(&existing, " --- ").is_err());
    }

    /// Intent: moving one quote covers used theme (canonical spelling), new theme,
    /// duplicate target, adding and removing the last label, and returns the
    /// quote's ID and earlier labels for Undo.
    #[test]
    fn move_quote_handles_all_cases_and_returns_the_old_labels() {
        let mut data = sample_interview(
            "INT-1",
            "1",
            "P01",
            &["bus", "fare", "cost"],
            &["Cost", "Time lost"],
            true,
        );
        let words_before = data.review.words.clone();
        let known = vec!["Cost".into(), "Time lost".into(), "Safety First".into()];

        // Move to a theme used on another quote with different casing/symbols.
        let u1 = move_quote(
            &mut data.review,
            0,
            Some("Cost"),
            Some("safety-first!"),
            &known,
        )
        .unwrap();
        assert_eq!(
            data.review.highlights[0].labels,
            vec!["Safety First", "Time lost"]
        );
        assert!(data.review.highlights[0].checked);
        assert_eq!(data.review.words, words_before);
        assert_eq!(u1.highlight_id, "q-1");
        assert_eq!(u1.old_labels, vec!["Cost", "Time lost"]);

        // Move to a theme the quote already has: only removes `from`.
        let u2 = move_quote(
            &mut data.review,
            0,
            Some("Safety First"),
            Some("time-lost!"),
            &known,
        )
        .unwrap();
        assert_eq!(data.review.highlights[0].labels, vec!["Time lost"]);
        assert_eq!(u2.old_labels, vec!["Safety First", "Time lost"]);

        // Add another theme (from = None) and remove down to empty.
        move_quote(&mut data.review, 0, None, Some("Commute"), &known).unwrap();
        move_quote(&mut data.review, 0, Some("Commute"), None, &known).unwrap();
        move_quote(&mut data.review, 0, Some("Time lost"), None, &known).unwrap();
        assert!(data.review.highlights[0].labels.is_empty());
        assert!(data.review.highlights[0].checked);
    }

    /// Intent: themes break people-count ties by quote count, then alphabetically
    /// by theme name.
    #[test]
    fn themes_break_ties_by_quotes_then_name() {
        let mut a = sample_interview("INT-1", "1", "P01", &["one", "two"], &["Zebra"], true);
        a.review.highlights.push(Highlight {
            id: "q-2".into(),
            first: 0,
            last: 0,
            checked: true,
            labels: vec!["Zebra".into()],
            note: String::new(),
            heard: true,
            hidden: Vec::new(),
        });
        let b = sample_interview("INT-2", "1", "P02", &["three"], &["Beta"], true);
        let c = sample_interview("INT-3", "1", "P03", &["four"], &["Alpha"], true);
        let rows = build_themes(&[a, b, c], &[]);
        let names: Vec<&str> = rows.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, vec!["Zebra", "Alpha", "Beta"]);
    }

    /// Intent: themes mask hidden names, skip unattributed quotes, rank by people
    /// then quotes then name (including ties), and exclude left-out interviews from
    /// both reads and mutations.
    #[test]
    fn themes_mask_rank_ties_exclude_mutations_and_suggest() {
        let mut interviews = vec![
            sample_interview(
                "INT-1",
                "1",
                "P01",
                &["fare", "Maria", "bus"],
                &["Alpha"],
                true,
            ),
            sample_interview(
                "INT-2",
                "1",
                "P02",
                &["fare", "price", "bus"],
                &["Beta"],
                true,
            ),
            sample_interview(
                "INT-3",
                "1",
                "P03",
                &["wait", "queue", "hour"],
                &["Beta"],
                true,
            ),
            sample_interview(
                "INT-4",
                "1",
                "P04",
                &["wait", "slow", "line"],
                &["Beta"],
                true,
            ),
            sample_interview("INT-5", "1", "P05", &["fare", "late"], &["Unlocked"], false),
        ];
        // Mask "Maria" in INT-1.
        interviews[0].review.set_hidden(0, vec![1]).unwrap();
        // Add an unattributed quote (no participant code).
        let mut uncoded =
            sample_interview("INT-6", "1", "P06", &["secret", "word"], &["Uncoded"], true);
        uncoded.manifest.participant_codes.clear();
        interviews.push(uncoded);

        let excluded = vec!["INT-4".to_string()];
        let rows = build_themes(&interviews, &excluded);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "Beta");
        assert_eq!(rows[0].people_count, 2);
        assert_eq!(rows[1].name, "Alpha");
        assert_eq!(rows[1].people_count, 1);
        assert!(rows[1].quotes[0].text.contains("[name]"));
        assert!(!rows[1].quotes[0].text.contains("Maria"));

        // Offline suggestions exclude masked names and excluded/unlocked quotes.
        // Both Alpha and Beta share "bus" and "fare" once Maria is masked, so Beta
        // ranks first by people count (2 vs 1).
        let suggestions = suggest_labels(
            "Maria bus fare",
            &interviews,
            &excluded,
            &[],
            DEFAULT_SUGGESTION_LIMIT,
        );
        assert_eq!(suggestions, vec!["Beta", "Alpha"]);

        // Export masking hides "Maria" in rendered output without changing stored words.
        let rendered = crate::export::render(
            crate::export::ExportFormat::Txt,
            &interviews[0].review,
            &interviews[0].manifest,
        )
        .unwrap();
        let txt = String::from_utf8(rendered).unwrap();
        assert!(txt.contains("[name]"));
        assert!(!txt.contains("Maria"));

        // Renaming onto an existing theme combines them and respects excluded_ids.
        rename_theme(&mut interviews, &excluded, "Beta", "Alpha").unwrap();
        assert_eq!(interviews[3].review.highlights[0].labels, vec!["Beta"]);
        assert_eq!(build_themes(&interviews, &excluded).len(), 1);
        assert_eq!(build_themes(&interviews, &excluded)[0].name, "Alpha");
    }
}
