use super::*;

/// Intent: undoing every edit restores the engine's words in their original
/// order, also when two deletions end up at the same place.
#[test]
fn undoing_deletions_that_meet_keeps_the_engine_word_order() {
    let original = jfk().words;

    let mut lines = jfk();
    lines.replace_words(2, 3, "fellow").unwrap();
    lines.replace_words(0, 1, "And").unwrap();
    lines.undo_fix(0).unwrap();
    lines.undo_fix(0).unwrap();
    assert_eq!(lines.words, original);

    let mut added = jfk();
    added.replace_words(0, 3, "And X so, my fellow").unwrap();
    added.replace_words(0, 4, "And X my fellow").unwrap();
    added.replace_words(0, 3, "X my fellow").unwrap();
    while !added.fixes.is_empty() {
        added.undo_fix(0).unwrap();
    }
    assert_eq!(added.words, original);
}

/// Intent: two separate edits in one line return distinct valid indices even
/// when one hunk overlaps an earlier fix that gets removed.
#[test]
fn two_separate_fixes_in_one_line_stay_separate() {
    let mut review = jfk();
    let orig_my = review.words[2].clone();
    review
        .replace_words(0, 4, "First so, my fellow Americans,")
        .unwrap();
    let added = review
        .replace_words(0, 4, "Second so, my dear Americans,")
        .unwrap();
    assert_eq!(added.len(), 2);
    assert_ne!(added[0], added[1]);
    assert_eq!(review.fixes.len(), 2);
    assert_eq!(review.words[0].text, "Second");
    assert_eq!(review.words[2].start_ms, orig_my.start_ms);
    assert_eq!(review.words[2].p, orig_my.p);
    assert_eq!(review.words[3].text, "dear");
    assert_eq!(review.words[4].text, "Americans,");
    review.undo_fix(added[0]).unwrap();
    assert_eq!(review.words[0].text, "And");
    assert_eq!(review.words[3].text, "dear");

    let mut r3 = jfk();
    r3.words.truncate(1);
    let orig_r3 = r3.words.clone();
    r3.replace_words(0, 0, "X Y Z").unwrap();
    let both = r3.replace_words(0, 2, "P Y Q").unwrap();
    assert_eq!(both.len(), 1);
    r3.undo_fix(both[0]).unwrap();
    assert_eq!(r3.words, orig_r3);
}

/// Intent: pressing a word hides it, pressing again shows it even when two
/// quotes held it, and saving the editor's `[name]` keeps the real word.
#[test]
fn a_hidden_word_toggles_and_survives_the_fix_editor() {
    let mut review = jfk();
    let wide = review.add_highlight(0, 4).unwrap();
    assert!(review.toggle_hidden(wide, 9).is_err());
    review.toggle_hidden(wide, 2).unwrap();
    assert_eq!(review.masked_words()[2].text, "[name]");

    review
        .replace_words(0, 4, "And so, [name] fellow Americans,")
        .unwrap();
    assert_eq!(review.words[2].text, "my");
    assert!(review.fixes.is_empty());
    review
        .replace_words(0, 4, "And so, [name] dear Americans,")
        .unwrap();
    assert_eq!(review.words[2].text, "my");
    assert_eq!(review.words[3].text, "dear");
    assert_eq!(review.masked_words()[2].text, "[name]");

    let narrow = review.add_highlight(1, 2).unwrap();
    review.set_hidden(narrow, vec![2]).unwrap();
    review.toggle_hidden(wide, 2).unwrap();
    assert_eq!(review.masked_words()[2].text, "my");
}

/// Intent: hidden word indexes are validated, masked_slice renders [name]
/// without altering stored words, duplicate legacy IDs are repaired, and
/// u64::MAX ID exhaustion returns Err instead of looping forever.
#[test]
fn masking_validates_bounds_and_duplicate_ids_are_repaired() {
    let mut review = jfk();
    let hl = review.add_highlight(0, 3).unwrap();
    assert!(review.set_hidden(hl, vec![999]).is_err());
    review.set_hidden(hl, vec![2]).unwrap();
    let masked = review.masked_slice(0, 3).unwrap();
    assert_eq!(masked[2].text, "[name]");
    assert_eq!(review.words[2].text, "my");

    let mut dup = review.highlights[0].clone();
    dup.id = "q-1".into();
    assert!(review.restore_highlight(1, dup.clone()).is_err());
    review.highlights.push(dup);
    review.ensure_highlight_ids().unwrap();
    assert_ne!(review.highlights[0].id, review.highlights[1].id);

    review.highlights[0].id = format!("q-{}", u64::MAX);
    review.highlights[1].id = String::new();
    assert!(review.ensure_highlight_ids().is_err());
}

/// Intent: inserted and replaced words receive exact independent intervals
/// (weighted replacement, zero-gap fallback, and positive gap), and removing
/// then restoring a highlight round-trips full metadata and masking.
#[test]
fn edit_timing_and_full_quote_metadata_round_trip() {
    let mut review = jfk();
    review.words.truncate(4);
    assert_eq!(
        (review.words[1].start_ms, review.words[1].end_ms),
        (370, 860)
    );
    assert_eq!(review.words[2].start_ms, 860);

    review.replace_words(1, 1, "two words").unwrap();
    assert_eq!(
        (review.words[1].start_ms, review.words[1].end_ms),
        (370, 553)
    );
    assert_eq!(
        (review.words[2].start_ms, review.words[2].end_ms),
        (553, 860)
    );

    review.replace_words(2, 3, "words gap my").unwrap();
    assert_eq!(review.words[3].text, "gap");
    assert_eq!(
        (review.words[3].start_ms, review.words[3].end_ms),
        (760, 860)
    );

    let mut gapped = Review {
        words: vec![
            Word {
                text: "one".into(),
                start_ms: 0,
                end_ms: 200,
                segment: 0,
                speaker: Some("S1".into()),
                p: Some(0.9),
                speaker_source: None,
                speaker_unsure: false,
            },
            Word {
                text: "two".into(),
                start_ms: 500,
                end_ms: 700,
                segment: 0,
                speaker: Some("S1".into()),
                p: Some(0.9),
                speaker_source: None,
                speaker_unsure: false,
            },
        ],
        ..Review::default()
    };
    gapped.replace_words(0, 1, "one mid two").unwrap();
    assert_eq!(gapped.words[1].text, "mid");
    assert_eq!(
        (gapped.words[1].start_ms, gapped.words[1].end_ms),
        (200, 500)
    );

    let hl_idx = review.add_highlight(0, 3).unwrap();
    review.highlights[hl_idx].labels = vec!["Theme".into()];
    review.highlights[hl_idx].note = "keep this note".into();
    review
        .mark_heard(
            review.highlights[hl_idx].first,
            review.highlights[hl_idx].last,
        )
        .unwrap();
    review.set_checked(hl_idx, true).unwrap();
    review.set_hidden(hl_idx, vec![1, 2]).unwrap();
    let saved = review.highlights[hl_idx].clone();
    let masked_before: Vec<String> = review
        .masked_slice(0, 3)
        .unwrap()
        .iter()
        .map(|w| w.text.clone())
        .collect();
    assert_eq!(masked_before[1], "[name]");
    assert_eq!(masked_before[2], "[name]");

    let removed = review.remove_highlight(hl_idx).unwrap();
    assert!(review.highlights.is_empty());
    assert!(removed.heard && removed.checked);
    assert_eq!(removed, saved);
    assert!(review.remove_highlight(hl_idx).is_err());
    review.restore_highlight(hl_idx, removed).unwrap();
    assert_eq!(review.highlights.len(), 1);
    assert_eq!(review.highlights[0], saved);

    let dir = tempfile::tempdir().unwrap();
    review.save(dir.path()).unwrap();
    let reloaded = Review::load(dir.path()).unwrap();
    assert_eq!(reloaded.highlights[0], saved);
    let masked_after_words = reloaded.masked_words();
    let reloaded_turns = turns(&masked_after_words);
    assert_eq!(reloaded_turns.len(), 1);
    assert!(reloaded_turns[0].text().contains("[name]"));
    assert!(!reloaded_turns[0].text().contains(&reloaded.words[1].text));
    assert!(!reloaded_turns[0].text().contains(&reloaded.words[2].text));
    let masked_after: Vec<String> = reloaded
        .masked_slice(0, 3)
        .unwrap()
        .iter()
        .map(|w| w.text.clone())
        .collect();
    assert_eq!(masked_after, masked_before);
}
