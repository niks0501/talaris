use super::*;

/// Intent: legacy transcripts load with defaults and stable IDs, malformed
/// JSON errors, and Review::fresh ignores old edits without touching raw.
#[test]
fn old_transcript_loads_and_fresh_ignores_old_review() {
    let dir = tempfile::tempdir().unwrap();
    let raw = r#"{"words":[{"text":"hello","start_ms":100,"end_ms":400,"segment":0}]}"#;
    let old = r#"{"words":[{"text":"edited","start_ms":100,"end_ms":400,"segment":0,"speaker":"1"}],"highlights":[{"first":0,"last":0,"checked":true}]}"#;
    std::fs::write(dir.path().join(RAW_FILE), raw).unwrap();
    std::fs::write(dir.path().join(REVIEWED_FILE), old).unwrap();

    let review = Review::load(dir.path()).unwrap();
    assert_eq!(review.words[0].p, None);
    assert_eq!(review.highlights[0].id, "q-1");
    assert!(review.highlights[0].checked);
    assert!(!review.highlights[0].heard);

    let fresh = Review::fresh(dir.path()).unwrap();
    assert_eq!(fresh.words[0].text, "hello");
    assert!(fresh.highlights.is_empty());
    assert!(fresh.fixes.is_empty());

    review.save(dir.path()).unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.path().join(RAW_FILE)).unwrap(),
        raw
    );

    std::fs::write(dir.path().join(REVIEWED_FILE), "{bad json").unwrap();
    assert!(Review::load(dir.path()).is_err());
}

/// Intent: editing A -> B -> C composes against engine word A so one Undo
/// restores A, and prepending to speaker 2 keeps speaker 2 attribution.
#[test]
fn editing_twice_keeps_engine_origin_and_prepends_inherit_line_speaker() {
    let mut review = jfk();
    review.assign_speaker(0, 1, Some("1")).unwrap();
    review.assign_speaker(2, 5, Some("2")).unwrap();
    let orig_my = review.words[2].clone();
    let hl = review.add_highlight(2, 4).unwrap();
    review
        .mark_heard(review.highlights[hl].first, review.highlights[hl].last)
        .unwrap();
    review.set_checked(hl, true).unwrap();
    review
        .mark_heard(review.highlights[hl].first, review.highlights[hl].last)
        .unwrap();

    let s1_hl = review.add_highlight(0, 1).unwrap();
    review
        .mark_heard(
            review.highlights[s1_hl].first,
            review.highlights[s1_hl].last,
        )
        .unwrap();
    review.set_checked(s1_hl, true).unwrap();
    let ins = review
        .replace_words(2, 5, "Well my fellow Americans, ask")
        .unwrap();
    assert_eq!(review.words[2].speaker.as_deref(), Some("2"));
    assert!(!review.highlights[hl].checked);
    assert!(!review.highlights[hl].heard);
    assert_eq!(review.highlights[hl].first, 2);
    assert!(review.highlights[s1_hl].checked);
    assert_eq!(
        (
            review.highlights[s1_hl].first,
            review.highlights[s1_hl].last
        ),
        (0, 1)
    );
    review.undo_fix(ins[0]).unwrap();
    assert_eq!(review.words[2].text, orig_my.text);

    assert!(review.replace_words(2, 4, "   ").is_err());
    review
        .replace_words(2, 4, "your fellow Americans,")
        .unwrap();
    let f2 = review.replace_words(2, 4, "our fellow Americans,").unwrap();
    assert_eq!(review.fixes.len(), 1);
    assert_eq!(review.fixes[0].was[0].text, "my");
    review.undo_fix(f2[0]).unwrap();
    assert_eq!(review.words[2].text, "my");
    assert_eq!(review.words[2].start_ms, orig_my.start_ms);

    review.replace_words(2, 4, "our fellow Americans,").unwrap();
    let del_x = review.replace_words(2, 4, "fellow Americans,").unwrap();
    assert_eq!(review.words[2].text, "fellow");
    review.undo_fix(del_x[0]).unwrap();
    assert_eq!(review.words[2].text, "my");
    assert_eq!(review.words[2].start_ms, orig_my.start_ms);
}

/// Intent: deleting a quoted word retains quote metadata without masking its
/// neighbor, and undoing restores exact bounds and hidden index without
/// expanding an unrelated anchor quote.
#[test]
fn deletion_and_undo_preserve_anchor_and_quote_state() {
    let mut review = jfk();
    let anchor_hl = review.add_highlight(0, 0).unwrap();
    review
        .mark_heard(
            review.highlights[anchor_hl].first,
            review.highlights[anchor_hl].last,
        )
        .unwrap();
    review.set_checked(anchor_hl, true).unwrap();
    let victim_hl = review.add_highlight(1, 1).unwrap();
    review.highlights[victim_hl].labels.push("Cost".into());
    review.set_note(victim_hl, "keep me").unwrap();
    review.set_hidden(victim_hl, vec![1]).unwrap();
    review.set_last_word(Some(4)).unwrap();

    let del = review.replace_words(0, 3, "And my fellow").unwrap();
    assert_eq!(review.highlights.len(), 1);
    assert_eq!(review.highlights[0].id, "q-1");
    assert_eq!(review.fixes[del[0]].removed_highlights[0].1.id, "q-2");
    assert_eq!(review.masked_words()[1].text, "my");
    assert_eq!(review.last_word, Some(3));

    review.undo_fix(del[0]).unwrap();
    assert_eq!(review.highlights.len(), 2);
    assert_eq!(
        (
            review.highlights[anchor_hl].first,
            review.highlights[anchor_hl].last
        ),
        (0, 0)
    );
    assert!(review.highlights[anchor_hl].checked);
    assert_eq!(review.words[1].text, "so,");
    assert_eq!(review.highlights[victim_hl].labels, vec!["Cost"]);
    assert_eq!(review.highlights[victim_hl].note, "keep me");
    assert_eq!(review.highlights[victim_hl].hidden, vec![1]);
    assert_eq!(review.masked_words()[1].text, "[name]");
    assert_eq!(review.masked_words()[2].text, "my");
    assert_eq!(review.last_word, Some(4));

    let mut r2 = jfk();
    let h2 = r2.add_highlight(0, 4).unwrap();
    r2.set_hidden(h2, vec![2]).unwrap();
    let d2 = r2.replace_words(0, 4, "And so, fellow Americans,").unwrap();
    r2.replace_words(0, 3, "Well And so, fellow").unwrap();
    r2.undo_fix(d2[0]).unwrap();
    assert_eq!(r2.words[3].text, "my");
    assert_eq!(r2.masked_words()[3].text, "[name]");
    assert_eq!(r2.masked_words()[2].text, "so,");
}
