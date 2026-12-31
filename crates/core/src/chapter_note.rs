//! What the Chapter 3 methods note may say: counts of the student's own work.

use std::collections::BTreeSet;

use serde::Serialize;

use crate::theme_export::{WordsMode, build_theme_export_table};
use crate::themes::InterviewData;
use crate::transcript::{Fix, FixMode, Review, join};

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct NoteCounts {
    /// Every interview with a transcript, quoted or not.
    pub transcribed: usize,
    /// Quotes the saved theme table holds.
    pub quotes: usize,
    /// Interviews those quotes come from.
    pub interviews: usize,
    /// Those quotes whose wording the student changed.
    pub corrected: usize,
    /// Words inside those quotes left as `[unclear]`.
    pub unclear: usize,
    pub unlocked: usize,
    /// Locked, but kept out of the table: no label, two speakers or no code.
    pub outside_table: usize,
    /// Interviews whose text an AI app read.
    pub ai_interviews: usize,
    pub ai_claude: bool,
    pub ai_chatgpt: bool,
    pub ai_antigravity: bool,
    /// An AI reached by copy and paste.
    pub ai_other: bool,
}

/// Counts over the quotes `build_theme_export_table` saves, so the note and a
/// Word file saved from the same reviews cannot disagree.
pub fn chapter_note_counts(interviews: &[InterviewData], excluded_ids: &[String]) -> NoteCounts {
    let table = build_theme_export_table(interviews, excluded_ids, WordsMode::Spoken);
    let saved: BTreeSet<(&str, usize)> = table
        .rows
        .iter()
        .flat_map(|row| &row.quotes)
        .map(|q| (q.interview_id.as_str(), q.highlight_index))
        .collect();

    let mut counts = NoteCounts {
        quotes: table.quote_count,
        interviews: table.interview_count,
        ..NoteCounts::default()
    };
    for data in interviews {
        let id = data.manifest.interview_id.as_str();
        if excluded_ids.iter().any(|excluded| excluded == id) {
            continue;
        }
        counts.transcribed += 1;
        let review = &data.review;
        let replaced = replaced_by_talaris(review);
        let mut unclear = BTreeSet::new();
        for (index, highlight) in review.highlights.iter().enumerate() {
            if !highlight.checked {
                counts.unlocked += 1;
                continue;
            }
            if !saved.contains(&(id, index)) {
                counts.outside_table += 1;
                continue;
            }
            unclear.extend((highlight.first..=highlight.last).filter(|&i| is_unclear(review, i)));
            if was_corrected(review, &replaced, highlight.first, highlight.last) {
                counts.corrected += 1;
            }
        }
        counts.unclear += unclear.len();
    }
    counts
}

fn is_unclear(review: &Review, index: usize) -> bool {
    review
        .words
        .get(index)
        .is_some_and(|w| w.text.contains("[unclear]"))
}

/// Words that still read as Talaris's own My words replacement left them.
/// Found by time, because a later edit elsewhere moves word indexes.
pub fn replaced_by_talaris(review: &Review) -> BTreeSet<usize> {
    let mut replaced = BTreeSet::new();
    for found in review
        .applied_word_matches
        .iter()
        .filter(|m| m.auto && !m.undone)
    {
        let inside: Vec<usize> = (0..review.words.len())
            .filter(|&i| {
                review.words[i].start_ms >= found.start_ms && review.words[i].end_ms <= found.end_ms
            })
            .collect();
        let text = inside
            .iter()
            .map(|&i| review.words[i].text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        if text == found.entry {
            replaced.extend(inside);
        }
    }
    replaced
}

/// True when `fix` holds nothing but Talaris's own My words swap. A later edit
/// folds the student's words into the same fix, so the engine words it keeps
/// must all come from that one swap.
pub fn fix_is_talaris_swap(review: &Review, replaced: &BTreeSet<usize>, fix: &Fix) -> bool {
    if fix.mode != FixMode::Replace || !(fix.first..=fix.last).all(|i| replaced.contains(&i)) {
        return false;
    }
    let was = format!(" {} ", join(&fix.was));
    let (start, end) = (
        review.words[fix.first].start_ms,
        review.words[fix.last].end_ms,
    );
    review.applied_word_matches.iter().any(|m| {
        m.auto
            && !m.undone
            && m.start_ms <= start
            && end <= m.end_ms
            && format!(" {} ", m.original_text).contains(&was)
    })
}

/// True when the student's own edit changed the wording of `first..=last`.
/// Writing `[unclear]` is counted on its own, not as a correction.
fn was_corrected(review: &Review, replaced: &BTreeSet<usize>, first: usize, last: usize) -> bool {
    review.fixes.iter().any(|fix| match fix.mode {
        // A removed word counts only when it sat between two words of the quote.
        FixMode::DeleteAt => fix.first > first && fix.first <= last,
        FixMode::DeleteAfterAnchor => fix.first >= first && fix.first < last,
        FixMode::DeleteBeforeAnchor => fix.first > first && fix.first <= last,
        FixMode::Replace => {
            review
                .words
                .get(fix.first..=fix.last)
                .is_some_and(|now| join(now) != join(&fix.was))
                && (fix.first.max(first)..=fix.last.min(last))
                    .any(|i| !replaced.contains(&i) && !is_unclear(review, i))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checking::Passage;
    use crate::manifest::Manifest;
    use crate::my_words::MyWordEntry;
    use crate::theme_export::render_theme_docx;
    use crate::transcript::{Highlight, Word};
    use std::io::{Cursor, Read};

    fn interview(id: &str, sentence: &str) -> InterviewData {
        let words = sentence
            .split_whitespace()
            .enumerate()
            .map(|(i, text)| Word {
                text: text.to_string(),
                start_ms: i as u64 * 400,
                end_ms: i as u64 * 400 + 350,
                segment: 0,
                speaker: Some("2".into()),
                p: Some(0.93),
                speaker_source: None,
                speaker_unsure: false,
            })
            .collect();
        InterviewData {
            manifest: Manifest {
                interview_id: id.into(),
                display_name: Some(format!("Liwayway {id}")),
                participant_codes: [("2".to_string(), "P03".to_string())].into(),
                last_export_format: None,
                transcription: None,
            },
            review: Review {
                words,
                ..Review::default()
            },
        }
    }

    fn quote(data: &mut InterviewData, first: usize, last: usize, checked: bool, label: &str) {
        let n = data.review.highlights.len();
        data.review.highlights.push(Highlight {
            id: format!("q-{n}"),
            first,
            last,
            checked,
            labels: (!label.is_empty())
                .then(|| label.to_string())
                .into_iter()
                .collect(),
            ..Highlight::default()
        });
    }

    fn heard_all(review: &Review) -> Vec<Passage> {
        vec![Passage {
            start_ms: review.words[6].start_ms,
            end_ms: review.words[7].end_ms,
            text: join(&review.words[6..=7]),
        }]
    }

    fn word_xml(interviews: &[InterviewData]) -> String {
        let table = build_theme_export_table(interviews, &[], WordsMode::Spoken);
        let bytes = render_theme_docx(&table, None).unwrap();
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut xml = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut xml)
            .unwrap();
        xml
    }

    /// Intent: TALA-60, a line names Talaris only while its fix holds nothing
    /// the student did.
    #[test]
    fn a_fix_is_talaris_swap_only_while_the_student_added_nothing() {
        let lines = |review: &Review| {
            let replaced = replaced_by_talaris(review);
            review
                .fixes
                .iter()
                .map(|fx| fix_is_talaris_swap(review, &replaced, fx))
                .collect::<Vec<_>>()
        };
        let entry = |text: &str| MyWordEntry {
            text: text.into(),
            hidden: false,
        };
        let mut swapped = interview("INT-1", "sa ji kash ji kash na lang").review;
        swapped.apply_auto_word_matches(&[entry("GCash")]).unwrap();
        assert_eq!(lines(&swapped), [true, true], "neighbouring swaps");

        let mut typed_over = swapped.clone();
        typed_over.replace_words(1, 1, "Maya").unwrap();
        assert_eq!(lines(&typed_over).iter().filter(|&&own| own).count(), 1);

        let mut deleted = interview("INT-2", "sa ji kash lang").review;
        deleted.apply_auto_word_matches(&[entry("GCash")]).unwrap();
        deleted.replace_words(1, 2, "GCash").unwrap();
        assert_eq!(lines(&deleted), [true, false], "a removed neighbour");

        let mut widened = interview("INT-3", "sa ji kash kami").review;
        widened.apply_auto_word_matches(&[entry("GCash")]).unwrap();
        widened.replace_words(1, 2, "doon kaming").unwrap();
        widened.replace_words(1, 1, "GCash").unwrap();
        assert!(
            !lines(&widened).contains(&true),
            "a fix holding typed words"
        );

        let mut accepted = interview("INT-4", "sa ji kash").review;
        accepted.apply_word_match(1, 2, "GCash").unwrap();
        assert_eq!(lines(&accepted), [false], "the student accepted it");
    }

    /// Intent: TALA-50, the note counts locked quotes, their interviews and the
    /// quotes whose words changed, matching the Word file saved at the same
    /// moment; unlocked quotes are named, not counted.
    #[test]
    fn counts_the_quotes_the_word_file_holds_and_names_the_rest() {
        let mut first = interview("INT-1", "Hati-hati kaming tatlo sa gastos ng thesis namin");
        first.review.replace_words(3, 4, "sa bayarin").unwrap();
        quote(&mut first, 0, 4, true, "Money");
        quote(&mut first, 5, 6, true, "Money");
        quote(&mut first, 6, 7, false, "Money");

        let mut second = interview(
            "INT-2",
            "Nangutang si Ate sa kapitbahay noong graduation season",
        );
        second.review.heard = heard_all(&second.review);
        second.review.mark_unclear(6, 7, &[7]).unwrap();
        quote(&mut second, 0, 2, true, "Family");
        quote(&mut second, 6, 7, true, "Family");
        quote(&mut second, 3, 4, true, "");
        quote(&mut second, 5, 5, false, "");

        let third = interview("INT-3", "Hindi ko sinabi sa kanila");
        let all = [first, second, third];

        assert_eq!(
            chapter_note_counts(&all, &[]),
            NoteCounts {
                transcribed: 3,
                quotes: 4,
                interviews: 2,
                corrected: 1,
                unclear: 1,
                unlocked: 2,
                outside_table: 1,
                ai_interviews: 0,
                ai_claude: false,
                ai_chatgpt: false,
                ai_antigravity: false,
                ai_other: false,
            }
        );
        let xml = word_xml(&all);
        for saved in [
            "Hati-hati kaming tatlo sa bayarin",
            "ng thesis",
            "Nangutang si Ate",
            "graduation [unclear]",
        ] {
            assert!(xml.contains(saved), "the Word file lacks {saved}");
        }
        assert!(
            !xml.contains("sa kapitbahay"),
            "an unlabelled quote was saved"
        );
    }

    /// Intent: TALA-50, the note says "the researcher corrected", so Talaris's
    /// own My words replacements are not the researcher's corrections.
    #[test]
    fn a_replacement_talaris_made_is_not_the_students_correction() {
        let mut data = interview("INT-1", "nagbayad kami sa ji kash kay Ate Liwayway");
        let applied = data
            .review
            .apply_auto_word_matches(&[MyWordEntry {
                text: "GCash".into(),
                hidden: false,
            }])
            .unwrap();
        assert_eq!(applied, 1);
        assert_eq!(join(&data.review.words[3..=3]), "GCash");
        quote(&mut data, 0, 6, true, "Money");
        assert_eq!(chapter_note_counts(&[data.clone()], &[]).corrected, 0);

        let mut accepted = interview("INT-1", "nagbayad kami sa ji kash kay Ate Liwayway");
        accepted.review.apply_word_match(3, 4, "GCash").unwrap();
        quote(&mut accepted, 0, 6, true, "Money");
        assert_eq!(chapter_note_counts(&[accepted], &[]).corrected, 1);

        data.review.replace_words(0, 0, "Nagbayad").unwrap();
        data.review.highlights[0].checked = true;
        assert_eq!(chapter_note_counts(&[data], &[]).corrected, 1);
    }

    /// Intent: TALA-50, "whose words changed": a removed word counts, and a fix
    /// outside the quote or one put back does not.
    #[test]
    fn only_a_change_inside_the_quote_counts() {
        let mut data = interview(
            "INT-1",
            "Kung may may scholarship lang sana hindi ako titigil",
        );
        data.review.replace_words(1, 2, "may").unwrap();
        quote(&mut data, 0, 3, true, "Money");
        quote(&mut data, 4, 7, true, "Money");
        assert_eq!(chapter_note_counts(&[data.clone()], &[]).corrected, 1);

        data.review.undo_fix(0).unwrap();
        for highlight in &mut data.review.highlights {
            highlight.checked = true;
        }
        assert_eq!(chapter_note_counts(&[data], &[]).corrected, 0);
    }
}
