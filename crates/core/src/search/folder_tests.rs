use std::collections::BTreeMap;

use super::*;
use crate::transcript::Word;

fn word(text: &str, idx: usize) -> Word {
    Word {
        text: text.to_string(),
        start_ms: u64::try_from(idx).unwrap_or(0) * 400,
        end_ms: u64::try_from(idx).unwrap_or(0) * 400 + 350,
        segment: 0,
        speaker: Some("S1".into()),
        p: Some(0.95),
        speaker_source: None,
        speaker_unsure: false,
    }
}

/// Intent: folder names index at 2.5x weight, rename cleanly without disturbing
/// shared title or transcript postings, and clear when removed from the map.
#[test]
fn sync_folder_names_weights_renames_and_clears_folder_tokens() {
    let mut index = SearchIndex::new();
    let review = Review {
        words: vec![word("field", 0), word("notes", 1)],
        ..Review::default()
    };

    index.upsert(build_search_doc(SearchDocInput {
        job_id: "job-title",
        interview_id: "INT-01",
        display_name: Some("Clinic intake"),
        folder_id: None,
        folder_name: None,
        duration_ms: 1000,
        review: None,
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));
    index.upsert(build_search_doc(SearchDocInput {
        job_id: "job-folder",
        interview_id: "INT-02",
        display_name: Some("Recording 02"),
        folder_id: Some("fld-1"),
        folder_name: None,
        duration_ms: 1000,
        review: Some(&review),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));
    index.upsert(build_search_doc(SearchDocInput {
        job_id: "job-transcript",
        interview_id: "INT-03",
        display_name: Some("Recording 03"),
        folder_id: Some("fld-2"),
        folder_name: None,
        duration_ms: 1000,
        review: Some(&Review {
            words: vec![word("clinic", 0), word("review", 1)],
            ..Review::default()
        }),
        my_words: &[],
        extra_hidden: &[],
        covered: None,
    }));

    let mut folders = BTreeMap::new();
    folders.insert("fld-1".to_string(), "Clinic interviews".to_string());
    folders.insert("fld-2".to_string(), "Biology 101".to_string());
    index.sync_folder_names(&folders);

    let ranked = index.search("clinic", None, 10);
    assert_eq!(ranked.total, 3);
    assert_eq!(ranked.hits[0].job_id, "job-title");
    assert_eq!(ranked.hits[0].matched_field, MatchField::Title);
    assert_eq!(ranked.hits[1].job_id, "job-folder");
    assert_eq!(ranked.hits[1].matched_field, MatchField::Folder);
    assert_eq!(ranked.hits[1].folder_id.as_deref(), Some("fld-1"));
    assert_eq!(
        ranked.hits[1].folder_name.as_deref(),
        Some("Clinic interviews")
    );
    assert_eq!(ranked.hits[2].job_id, "job-transcript");
    assert_eq!(ranked.hits[2].matched_field, MatchField::Transcript);

    let scoped = index.search("clinic", Some("fld-1"), 10);
    assert_eq!(scoped.total, 1);
    assert_eq!(scoped.hits[0].job_id, "job-folder");

    folders.insert("fld-1".to_string(), "Dental visits".to_string());
    index.sync_folder_names(&folders);
    assert_eq!(index.search("interviews", None, 10).total, 0);
    let renamed = index.search("dental", None, 10);
    assert_eq!(renamed.total, 1);
    assert_eq!(renamed.hits[0].job_id, "job-folder");
    assert_eq!(
        renamed.hits[0].folder_name.as_deref(),
        Some("Dental visits")
    );
    assert_eq!(renamed.hits[0].matched_field, MatchField::Folder);

    let shared = index.search("field", Some("fld-1"), 10);
    assert_eq!(shared.total, 1);
    assert_eq!(shared.hits[0].job_id, "job-folder");

    folders.remove("fld-1");
    index.sync_folder_names(&folders);
    assert_eq!(index.search("dental", None, 10).total, 0);
    let kept = index.search("field", Some("fld-1"), 10);
    assert_eq!(kept.total, 1);
    assert_eq!(kept.hits[0].folder_name, None);

    index.remove("job-folder");
    assert_eq!(index.search("field", Some("fld-1"), 10).total, 0);
}
