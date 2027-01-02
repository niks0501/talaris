use super::*;
use crate::transcript::{Highlight, Word};
use proptest::prelude::*;

fn word(text: &str, start_ms: u64, end_ms: u64) -> Word {
    Word {
        text: text.to_string(),
        start_ms,
        end_ms,
        segment: 0,
        speaker: Some("P01".to_string()),
        p: Some(0.95),
        speaker_source: None,
        speaker_unsure: false,
    }
}

fn review_from(texts: &[&str]) -> Review {
    Review {
        words: texts
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let ms = u64::try_from(i).unwrap_or(0) * 400;
                word(t, ms, ms + 350)
            })
            .collect(),
        ..Review::default()
    }
}

#[test]
fn bm25_weights_rank_title_above_folder_above_transcript() {
    let mut idx = SearchIndex::new();
    idx.upsert(build_search_doc(SearchDocInput {
        job_id: "t",
        interview_id: "INT-1",
        display_name: Some("Clinic intake"),
        folder_id: None,
        folder_name: Some("General"),
        duration_ms: 1000,
        review: Some(&review_from(&["alpha", "beta", "gamma"])),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));
    idx.upsert(build_search_doc(SearchDocInput {
        job_id: "f",
        interview_id: "INT-2",
        display_name: Some("Recording two"),
        folder_id: Some("fld-1"),
        folder_name: Some("Clinic notes"),
        duration_ms: 1000,
        review: Some(&review_from(&["alpha", "beta", "gamma"])),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));
    idx.upsert(build_search_doc(SearchDocInput {
        job_id: "x",
        interview_id: "INT-3",
        display_name: Some("Recording three"),
        folder_id: None,
        folder_name: Some("General"),
        duration_ms: 1000,
        review: Some(&review_from(&["alpha", "clinic", "gamma"])),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));

    let res = idx.search("clinic", None, 10);
    let ids: Vec<&str> = res.hits.iter().map(|h| h.job_id.as_str()).collect();
    assert_eq!(ids, vec!["t", "f", "x"]);
    assert_eq!(res.hits[0].matched_field, MatchField::Title);
    assert_eq!(res.hits[1].matched_field, MatchField::Folder);
    assert_eq!(res.hits[2].matched_field, MatchField::Transcript);
    assert!(res.hits[0].score > res.hits[1].score);
    assert!(res.hits[1].score > res.hits[2].score);
    assert_eq!(res.hits[2].first_word, Some(1));
    assert_eq!(res.hits[2].start_ms, Some(400));
}

#[test]
fn unicode_diacritic_folding_and_prefix_and_phrase_matching() {
    let mut idx = SearchIndex::new();
    idx.upsert(build_search_doc(SearchDocInput {
        job_id: "j1",
        interview_id: "INT-1",
        display_name: Some("Cafe\u{0301} Ni\u{00f1}o notes"),
        folder_id: Some("fld-bio"),
        folder_name: Some("Biolog\u{00ed}a 101"),
        duration_ms: 5000,
        review: Some(&review_from(&[
            "We",
            "met",
            "Jos\u{00e9}",
            "for",
            "quarterly",
            "budget",
            "planning.",
        ])),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));

    assert_eq!(idx.search("cafe", None, 10).total, 1);
    assert_eq!(idx.search("nino", None, 10).total, 1);
    assert_eq!(idx.search("biologia", None, 10).total, 1);
    assert_eq!(idx.search("jose", None, 10).total, 1);
    assert_eq!(idx.search("quart", None, 10).total, 1);
    assert_eq!(idx.search("\"budget planning\"", None, 10).total, 1);
    assert_eq!(idx.search("\"planning budget\"", None, 10).total, 0);
    assert_eq!(idx.search("jose", Some("fld-other"), 10).total, 0);
    assert_eq!(idx.search("jose", Some("fld-bio"), 10).total, 1);
}

#[test]
fn redaction_excludes_hidden_email_phone_covered_and_breaks_phrases() {
    let mut review = review_from(&[
        "Meet",
        "Maria",
        "Santos",
        "at",
        "the",
        "library",
        "contact",
        "alice@example.org",
        "call",
        "0917",
        "1234567",
        "now",
        "secretword",
        "done",
        "not",
        "twenty",
        "ready",
    ]);
    review.highlights.push(Highlight {
        id: "q-1".into(),
        first: 11,
        last: 13,
        hidden: vec![12],
        ..Highlight::default()
    });
    let my_words = vec![MyWordEntry {
        text: "Maria Santos".into(),
        hidden: true,
    }];
    let covered = covered_word_indices(&review, true);
    assert!(covered.contains(&14));
    assert!(covered.contains(&15));

    let mut idx = SearchIndex::new();
    idx.upsert(build_search_doc(SearchDocInput {
        job_id: "j1",
        interview_id: "INT-1",
        display_name: Some("Recording 01"),
        folder_id: None,
        folder_name: None,
        duration_ms: 8000,
        review: Some(&review),
        my_words: &my_words,
        extra_hidden: &[],
        covered: Some(&covered),
    }));

    for forbidden in [
        "maria",
        "santos",
        "alice",
        "example.org",
        "0917",
        "1234567",
        "secretword",
        "not",
        "twenty",
        "\"meet at\"",
        "\"contact call\"",
        "\"now done\"",
        "\"done ready\"",
    ] {
        assert_eq!(
            idx.search(forbidden, None, 10).total,
            0,
            "leaked: {forbidden}"
        );
    }

    let hit = idx.search("\"at the library\"", None, 10);
    assert_eq!(hit.total, 1);
    let snippet = hit.hits[0].snippet.as_deref().unwrap_or("");
    assert!(snippet.contains("at the library"));
    assert!(!snippet.contains("Maria"));
    assert!(!snippet.contains("Santos"));
    assert!(!snippet.contains("alice@example.org"));
    assert!(!snippet.contains("0917"));
    assert!(!snippet.contains("secretword"));
    assert_eq!(hit.hits[0].first_word, Some(3));
    assert_eq!(hit.hits[0].start_ms, Some(1200));
}

#[test]
fn incremental_upsert_and_remove_keep_counts_accurate() {
    let mut idx = SearchIndex::new();
    let make = |id: &str, words: &[&str]| {
        build_search_doc(SearchDocInput {
            job_id: id,
            interview_id: "INT-1",
            display_name: Some("Alpha"),
            folder_id: None,
            folder_name: None,
            duration_ms: 1000,
            review: Some(&review_from(words)),
            my_words: &[],
            extra_hidden: &[],
            covered: None,
        })
    };
    idx.upsert(make("j1", &["mango", "harvest"]));
    idx.upsert(make("j2", &["banana", "harvest"]));
    assert_eq!(idx.len(), 2);
    assert_eq!(idx.search("mango", None, 10).total, 1);

    idx.upsert(make("j1", &["citrus", "harvest"]));
    assert_eq!(idx.len(), 2);
    assert_eq!(idx.search("mango", None, 10).total, 0);
    assert_eq!(idx.search("citrus", None, 10).total, 1);

    idx.remove("j1");
    assert_eq!(idx.len(), 1);
    assert_eq!(idx.search("citrus", None, 10).total, 0);
    assert_eq!(idx.search("harvest", None, 10).total, 1);
}

#[test]
fn snippet_is_bounded_around_twelve_words() {
    let words: Vec<String> = (0..40)
        .map(|i| {
            if i == 20 {
                "lantern".to_string()
            } else {
                format!("word{i}")
            }
        })
        .collect();
    let refs: Vec<&str> = words.iter().map(String::as_str).collect();
    let mut idx = SearchIndex::new();
    idx.upsert(build_search_doc(SearchDocInput {
        job_id: "j1",
        interview_id: "INT-1",
        display_name: Some("Long"),
        folder_id: None,
        folder_name: None,
        duration_ms: 16_000,
        review: Some(&review_from(&refs)),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));
    let res = idx.search("lantern", None, 10);
    assert_eq!(res.total, 1);
    let snippet = res.hits[0].snippet.as_deref().unwrap_or("");
    assert!(snippet.contains("lantern"));
    assert!(snippet.split_whitespace().count() <= SNIPPET_WORDS);
    assert_eq!(res.hits[0].first_word, Some(20));
    assert_eq!(res.hits[0].start_ms, Some(8000));
}

#[test]
fn empty_and_punctuation_queries_return_no_hits() {
    let mut idx = SearchIndex::new();
    idx.upsert(build_search_doc(SearchDocInput {
        job_id: "j1",
        interview_id: "INT-1",
        display_name: Some("Recording 01"),
        folder_id: None,
        folder_name: None,
        duration_ms: 1000,
        review: Some(&review_from(&["hello", "world"])),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));
    for q in ["", "   ", "?!...", "\"\""] {
        assert_eq!(idx.search(q, None, 10).total, 0, "query: {q:?}");
    }
}

proptest! {
    #[test]
    fn hidden_single_word_never_appears_in_search_results(
        secret in "[a-zA-Z]{5,12}",
        before in "[a-zA-Z]{3,8}",
        after in "[a-zA-Z]{3,8}",
    ) {
        prop_assume!(secret.to_lowercase() != before.to_lowercase());
        prop_assume!(secret.to_lowercase() != after.to_lowercase());
        let review = review_from(&[before.as_str(), secret.as_str(), after.as_str()]);
        let my_words = vec![MyWordEntry { text: secret.clone(), hidden: true }];
        let mut idx = SearchIndex::new();
        idx.upsert(build_search_doc(SearchDocInput {
            job_id: "j1",
            interview_id: "INT-1",
            display_name: Some("Safe"),
            folder_id: None,
            folder_name: None,
            duration_ms: 1200,
            review: Some(&review),
            my_words: &my_words,
            extra_hidden: &[],
            covered: None,
        }));
        prop_assert_eq!(idx.search(&secret, None, 10).total, 0);
        let bridged = format!("\"{before} {after}\"");
        prop_assert_eq!(idx.search(&bridged, None, 10).total, 0);
    }
}
