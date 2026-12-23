//! Labels, offline suggestions, cross-interview themes, and folder import.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{Error, IoContext, Result};
use crate::manifest::{MANIFEST_FILE, Manifest};
use crate::transcript::{Review, join};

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
    raw.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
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
    pub interview_id: String,
    pub participant_codes: BTreeMap<String, String>,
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

fn speaker_code_for(interview: &InterviewData, first_word: usize) -> String {
    let speaker = interview
        .review
        .words
        .get(first_word)
        .and_then(|w| w.speaker.as_deref());
    if let Some(label) = speaker {
        if let Some(code) = interview.participant_codes.get(label) {
            return code.clone();
        }
        return label.to_string();
    }
    interview.interview_id.clone()
}

fn content_words(text: &str) -> BTreeSet<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .map(str::to_lowercase)
        .filter(|w| w.len() >= 3 && !STOP_WORDS.contains(&w.as_str()))
        .collect()
}

/// Builds the theme table from locked, labelled quotes across every interview
/// not listed in `excluded_ids`. Ranked by people, then quotes, then name.
pub fn build_themes(interviews: &[InterviewData], excluded_ids: &[String]) -> Vec<ThemeRow> {
    let excluded: BTreeSet<&str> = excluded_ids.iter().map(String::as_str).collect();
    let mut rows: BTreeMap<String, (String, BTreeSet<String>, Vec<ThemeQuote>)> = BTreeMap::new();

    for interview in interviews {
        if excluded.contains(interview.interview_id.as_str()) {
            continue;
        }
        for (hl_idx, hl) in interview.review.highlights.iter().enumerate() {
            if !hl.checked || hl.labels.is_empty() {
                continue;
            }
            let Ok(words) = interview.review.highlighted(hl) else {
                continue;
            };
            let code = speaker_code_for(interview, hl.first);
            let quote = ThemeQuote {
                interview_id: interview.interview_id.clone(),
                highlight_index: hl_idx,
                highlight_id: hl.id.clone(),
                speaker_code: code.clone(),
                text: join(words),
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

/// Suggests up to `limit` labels offline from labels already used across
/// non-excluded interviews, ranked by shared words with quotes under each label,
/// then by number of people, then quote count, then name.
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
        if excluded.contains(interview.interview_id.as_str()) {
            continue;
        }
        for hl in &interview.review.highlights {
            if hl.labels.is_empty() {
                continue;
            }
            let Ok(words) = interview.review.highlighted(hl) else {
                continue;
            };
            let hl_words = content_words(&join(words));
            let code = speaker_code_for(interview, hl.first);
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

/// Undo token for a single-quote label move, addition, or removal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelEditUndo {
    pub highlight_index: usize,
    pub old_labels: Vec<String>,
}

/// Moves one quote's label from `from` to `to` without touching words, times,
/// note, heard, or lock. Setting `from = None` adds `to`; setting `to = None`
/// removes `from`. If the quote already has `to`, only `from` is removed.
pub fn move_quote(
    review: &mut Review,
    highlight_index: usize,
    from: Option<&str>,
    to: Option<&str>,
) -> Result<LabelEditUndo> {
    let hl = review
        .highlights
        .get_mut(highlight_index)
        .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
    let old_labels = hl.labels.clone();

    match (from, to) {
        (None, None) => {
            return Err(Error::Invalid("nothing to change on that quote".into()));
        }
        (None, Some(to_raw)) => {
            let cleaned = clean_label(to_raw);
            let to_key = label_key(&cleaned);
            if to_key.is_empty() {
                return Err(Error::Invalid("a label cannot be empty".into()));
            }
            if !hl.labels.iter().any(|l| label_key(l) == to_key) {
                hl.labels.push(cleaned);
            }
        }
        (Some(from_raw), None) => {
            let from_key = label_key(from_raw);
            hl.labels.retain(|l| label_key(l) != from_key);
        }
        (Some(from_raw), Some(to_raw)) => {
            let cleaned = clean_label(to_raw);
            let from_key = label_key(from_raw);
            let to_key = label_key(&cleaned);
            if to_key.is_empty() {
                return Err(Error::Invalid("a label cannot be empty".into()));
            }
            if from_key == to_key {
                return Ok(LabelEditUndo {
                    highlight_index,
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
                        *label = cleaned.clone();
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
        highlight_index,
        old_labels,
    })
}

pub fn undo_label_edit(review: &mut Review, undo: LabelEditUndo) -> Result<()> {
    let hl = review
        .highlights
        .get_mut(undo.highlight_index)
        .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
    hl.labels = undo.old_labels;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeUndoEntry {
    pub interview_id: String,
    pub highlight_index: usize,
    pub old_labels: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ThemeUndo {
    pub entries: Vec<ThemeUndoEntry>,
}

/// Combines theme `from` into theme `into` across every interview without
/// touching words, times, note, heard, or lock.
pub fn combine_themes(
    interviews: &mut [InterviewData],
    from: &str,
    into: &str,
) -> Result<ThemeUndo> {
    replace_theme_label(interviews, from, into)
}

/// Renames theme `old_name` to `new_name` across every interview without
/// touching words, times, note, heard, or lock.
pub fn rename_theme(
    interviews: &mut [InterviewData],
    old_name: &str,
    new_name: &str,
) -> Result<ThemeUndo> {
    replace_theme_label(interviews, old_name, new_name)
}

fn replace_theme_label(
    interviews: &mut [InterviewData],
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
        for (hl_idx, hl) in interview.review.highlights.iter_mut().enumerate() {
            if !hl.labels.iter().any(|l| label_key(l) == from_key) {
                continue;
            }
            let old_labels = hl.labels.clone();
            let already_has_to = from_key != to_key
                && hl.labels.iter().any(|l| label_key(l) == to_key);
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
                    interview_id: interview.interview_id.clone(),
                    highlight_index: hl_idx,
                    old_labels,
                });
            }
        }
    }
    Ok(ThemeUndo { entries })
}

pub fn undo_theme_change(interviews: &mut [InterviewData], undo: ThemeUndo) {
    for entry in undo.entries {
        if let Some(interview) = interviews
            .iter_mut()
            .find(|i| i.interview_id == entry.interview_id)
            && let Some(hl) = interview.review.highlights.get_mut(entry.highlight_index)
        {
            hl.labels = entry.old_labels;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Clash {
    InterviewId(String),
    ParticipantCode {
        code: String,
        existing_interview_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportOutcome {
    Imported {
        dest_dir: PathBuf,
        interview_id: String,
    },
    ClashDetected {
        clashes: Vec<Clash>,
    },
}

/// Checks a portable interview folder for ID or participant code clashes
/// against already-present manifests.
pub fn check_import_clashes(src_dir: &Path, existing: &[Manifest]) -> Result<Vec<Clash>> {
    let manifest = Manifest::load(src_dir)?;
    let mut clashes = Vec::new();
    if existing
        .iter()
        .any(|m| m.interview_id.eq_ignore_ascii_case(&manifest.interview_id))
    {
        clashes.push(Clash::InterviewId(manifest.interview_id.clone()));
    }
    for code in manifest.participant_codes.values() {
        for other in existing {
            if other
                .participant_codes
                .values()
                .any(|c| c.eq_ignore_ascii_case(code))
            {
                clashes.push(Clash::ParticipantCode {
                    code: code.clone(),
                    existing_interview_id: other.interview_id.clone(),
                });
                break;
            }
        }
    }
    Ok(clashes)
}

/// Brings in a groupmate's portable interview folder. When `allow_clashes` is
/// false, any interview ID or participant code clash returns `ClashDetected`
/// without writing anything.
pub fn import_interview_folder(
    src_dir: &Path,
    jobs_root: &Path,
    existing: &[Manifest],
    allow_clashes: bool,
) -> Result<ImportOutcome> {
    if !src_dir.is_dir() || !src_dir.join(MANIFEST_FILE).is_file() {
        return Err(Error::Invalid(
            "that folder is not a valid interview folder".into(),
        ));
    }
    let manifest = Manifest::load(src_dir)?;
    let clashes = check_import_clashes(src_dir, existing)?;
    if !clashes.is_empty() && !allow_clashes {
        return Ok(ImportOutcome::ClashDetected { clashes });
    }
    let dest_dir = jobs_root.join(&manifest.interview_id);
    if dest_dir.exists() {
        return Ok(ImportOutcome::ClashDetected {
            clashes: vec![Clash::InterviewId(manifest.interview_id)],
        });
    }
    copy_dir_no_links(src_dir, &dest_dir)?;
    Ok(ImportOutcome::Imported {
        dest_dir,
        interview_id: manifest.interview_id,
    })
}

fn is_link_or_reparse(path: &Path) -> Result<bool> {
    let meta = fs::symlink_metadata(path).at(path)?;
    if meta.file_type().is_symlink() {
        return Ok(true);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Ok(true);
        }
    }
    Ok(false)
}

fn copy_dir_no_links(src: &Path, dst: &Path) -> Result<()> {
    if is_link_or_reparse(src)? {
        return Err(Error::Invalid(format!(
            "refused to import linked entry: {}",
            src.display()
        )));
    }
    fs::create_dir_all(dst).at(dst)?;
    for entry in fs::read_dir(src).at(src)? {
        let entry = entry.at(src)?;
        let name = entry.file_name();
        if name.to_string_lossy().ends_with(".lock") {
            continue;
        }
        let from = entry.path();
        if is_link_or_reparse(&from)? {
            return Err(Error::Invalid(format!(
                "refused to import linked entry: {}",
                from.display()
            )));
        }
        let to = dst.join(name);
        if from.is_dir() {
            copy_dir_no_links(&from, &to)?;
        } else if from.is_file() {
            fs::copy(&from, &to).at(&to)?;
        }
    }
    Ok(())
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
            })
            .collect();
        let last = word_vec.len() - 1;
        InterviewData {
            interview_id: id.to_string(),
            participant_codes,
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

    /// Intent: moving one quote covers used theme, new theme, duplicate target,
    /// adding, removing the last label, and undo without changing lock or text.
    #[test]
    fn move_quote_handles_all_cases_and_undo_keeps_lock() {
        let mut data = sample_interview(
            "INT-1",
            "1",
            "P01",
            &["bus", "fare", "cost"],
            &["Cost", "Time lost"],
            true,
        );
        let words_before = data.review.words.clone();

        // Move to a new theme.
        let u1 = move_quote(&mut data.review, 0, Some("Cost"), Some("Commute")).unwrap();
        assert_eq!(data.review.highlights[0].labels, vec!["Commute", "Time lost"]);
        assert!(data.review.highlights[0].checked);
        assert!(data.review.highlights[0].heard);
        assert_eq!(data.review.highlights[0].note, "important");
        assert_eq!(data.review.words, words_before);

        // Move to a theme the quote already has: only removes `from`.
        let u2 = move_quote(&mut data.review, 0, Some("Commute"), Some("time-lost!")).unwrap();
        assert_eq!(data.review.highlights[0].labels, vec!["Time lost"]);

        // Add another theme (from = None).
        let _u3 = move_quote(&mut data.review, 0, None, Some("Safety")).unwrap();
        assert_eq!(data.review.highlights[0].labels, vec!["Time lost", "Safety"]);

        // Remove out of last remaining theme after removing Safety.
        move_quote(&mut data.review, 0, Some("Safety"), None).unwrap();
        move_quote(&mut data.review, 0, Some("Time lost"), None).unwrap();
        assert!(data.review.highlights[0].labels.is_empty());
        assert!(data.review.highlights[0].checked);

        // Undo restores exact prior labels.
        undo_label_edit(&mut data.review, u2).unwrap();
        assert_eq!(data.review.highlights[0].labels, vec!["Commute", "Time lost"]);
        undo_label_edit(&mut data.review, u1).unwrap();
        assert_eq!(data.review.highlights[0].labels, vec!["Cost", "Time lost"]);
    }

    /// Intent: themes rank by people then quotes then name, exclude left-out
    /// interviews, support offline suggestions, and undo combine and rename.
    #[test]
    fn themes_rank_exclude_suggest_combine_rename_and_undo() {
        let mut interviews = vec![
            sample_interview(
                "INT-1",
                "1",
                "P01",
                &["fare", "price", "bus"],
                &["Cost"],
                true,
            ),
            sample_interview(
                "INT-2",
                "1",
                "P02",
                &["fare", "money", "bus"],
                &["cost!"],
                true,
            ),
            sample_interview(
                "INT-3",
                "1",
                "P03",
                &["wait", "queue", "hour"],
                &["Time lost"],
                true,
            ),
            sample_interview(
                "INT-4",
                "1",
                "P04",
                &["wait", "slow", "line"],
                &["Excluded"],
                true,
            ),
            sample_interview(
                "INT-5",
                "1",
                "P05",
                &["fare", "late"],
                &["Unlocked"],
                false,
            ),
        ];

        let excluded = vec!["INT-4".to_string()];
        let rows = build_themes(&interviews, &excluded);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "Cost");
        assert_eq!(rows[0].people_count, 2);
        assert_eq!(rows[1].name, "Time lost");
        assert_eq!(rows[1].people_count, 1);

        let suggestions = suggest_labels(
            "high bus fare",
            &interviews,
            &excluded,
            &[],
            DEFAULT_SUGGESTION_LIMIT,
        );
        assert_eq!(suggestions[0], "Cost");
        assert_eq!(suggestions.len(), 2);

        // Combine and undo.
        let undo_combine = combine_themes(&mut interviews, "Time lost", "Cost").unwrap();
        let combined = build_themes(&interviews, &excluded);
        assert_eq!(combined.len(), 1);
        assert_eq!(combined[0].people_count, 3);
        undo_theme_change(&mut interviews, undo_combine);
        assert_eq!(build_themes(&interviews, &excluded).len(), 2);

        // Rename and undo.
        let undo_rename = rename_theme(&mut interviews, "Cost", "Travel cost").unwrap();
        assert_eq!(build_themes(&interviews, &excluded)[0].name, "Travel cost");
        undo_theme_change(&mut interviews, undo_rename);
        assert_eq!(build_themes(&interviews, &excluded)[0].name, "Cost");
    }

    /// Intent: importing a groupmate's interview folder skips locks, detects ID
    /// and participant code clashes without writing, and rejects invalid folders.
    #[test]
    fn import_interview_folder_detects_clashes_and_copies_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src_job");
        let root = tmp.path().join("jobs");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&root).unwrap();

        let mut incoming = Manifest::create(&src, "INT-9").unwrap();
        incoming.participant_codes.insert("1".into(), "P09".into());
        incoming.save(&src).unwrap();
        fs::write(src.join("marks.json"), r#"{"marks":[]}"#).unwrap();
        fs::write(src.join("marks.lock"), "").unwrap();

        // Missing manifest rejected.
        let bad = tmp.path().join("bad");
        fs::create_dir_all(&bad).unwrap();
        assert!(import_interview_folder(&bad, &root, &[], false).is_err());

        // Code clash detected without writing.
        let mut other = Manifest {
            interview_id: "INT-1".into(),
            display_name: None,
            participant_codes: BTreeMap::new(),
            last_export_format: None,
            transcription: None,
        };
        other.participant_codes.insert("1".into(), "p09".into());
        let clash = import_interview_folder(&src, &root, &[other], false).unwrap();
        assert!(matches!(clash, ImportOutcome::ClashDetected { .. }));
        assert!(!root.join("INT-9").exists());

        // Clean import copies files and skips .lock files.
        let ok = import_interview_folder(&src, &root, &[], false).unwrap();
        assert!(matches!(ok, ImportOutcome::Imported { .. }));
        assert!(root.join("INT-9").join(MANIFEST_FILE).is_file());
        assert!(root.join("INT-9").join("marks.json").is_file());
        assert!(!root.join("INT-9").join("marks.lock").exists());
    }
}
