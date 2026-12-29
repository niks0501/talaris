use super::*;
use crate::engine::parse_whisper_json;
use crate::manifest::plan_chunks;

fn jfk() -> Review {
    let segments =
        parse_whisper_json(include_bytes!("../../tests/fixtures/jfk.whisper-cli.json")).unwrap();
    let chunk = plan_chunks(11_000)[0];
    Review {
        words: merge_chunks(&[(chunk, segments)]).words,
        highlights: Vec::new(),
        fixes: Vec::new(),
        next_highlight_id: 1,
        last_word: None,
        pending_moments: Vec::new(),
        ..Review::default()
    }
}

fn shown(review: &Review) -> Vec<(Option<&str>, String)> {
    review
        .turns()
        .iter()
        .map(|t| (t.speaker, t.text()))
        .collect()
}

/// Intent: undoing combined edits restores a quote to its original word
/// boundaries.
#[test]
fn undo_puts_a_quote_back_on_its_own_words() {
    // A deletion beside the quote and a repeat in its place become one fix.
    let mut review = jfk();
    review.words.truncate(6);
    let quote = review.add_highlight(2, 2).unwrap();
    review
        .replace_words(0, 5, "And so, my Americans, ask")
        .unwrap();
    review
        .replace_words(0, 4, "And so, my my Americans, ask")
        .unwrap();
    review.undo_fix(0).unwrap();
    let restored = &review.highlights[quote];
    assert_eq!((restored.first, restored.last), (2, 2));

    // Two fixes, the older undone first: the newer one saw the quote widened.
    let mut review = jfk();
    review.words.truncate(6);
    let quote = review.add_highlight(2, 3).unwrap();
    review
        .replace_words(0, 5, "And so, my dear friends, ask")
        .unwrap();
    review
        .replace_words(0, 5, "And so, dear friends, ask")
        .unwrap();
    review.undo_fix(0).unwrap();
    review.undo_fix(0).unwrap();
    let restored = &review.highlights[quote];
    assert_eq!((restored.first, restored.last), (2, 3));
}

/// Intent: undoing every edit keeps each quote that was there before them.
#[test]
fn undo_keeps_a_quote_left_on_added_words() {
    // In each, an added word joins the quote and the quote's own words are
    // then deleted, so for a while it stands on the added word alone.
    let cases: [((usize, usize), &[&str]); 4] = [
        // The addition is undone first, after or before the quoted word.
        (
            (2, 2),
            &[
                "And so, about my fellow Americans, ask",
                "And so, about fellow Americans, ask",
            ],
        ),
        (
            (2, 2),
            &[
                "And so, my about fellow Americans, ask",
                "And so, about fellow Americans, ask",
            ],
        ),
        // The added word is deleted too, while the first deletion stands.
        (
            (2, 3),
            &[
                "And so, my fellow fellow Americans, ask",
                "And so, fellow Americans, ask",
                "And so, Americans, ask",
            ],
        ),
        // The added word is deleted by an edit that absorbs that deletion.
        (
            (1, 2),
            &[
                "And about so, my fellow Americans, ask",
                "And about fellow Americans, ask",
                "And fellow Americans, ask",
            ],
        ),
    ];
    for ((first, last), lines) in cases {
        let mut review = jfk();
        review.words.truncate(6);
        let words = review.words.clone();
        let quote = review.add_highlight(first, last).unwrap();
        review.set_hidden(quote, vec![first]).unwrap();
        review.highlights[quote].labels = vec!["Greeting".into()];
        review.highlights[quote].note = "Opening words".into();
        let original = review.highlights.clone();
        for line in lines {
            review
                .replace_words(0, review.words.len() - 1, line)
                .unwrap();
        }
        while !review.fixes.is_empty() {
            review.undo_fix(0).unwrap();
        }
        assert_eq!(review.words, words, "{lines:?}");
        assert_eq!(review.highlights, original, "{lines:?}");
    }
}

/// Intent: Undo restores the hidden words a quote had, without unmasking
/// anything the person hid afterwards.
#[test]
fn undo_hides_what_the_quote_hid_and_what_was_hidden_since() {
    let edit = |review: &mut Review, text: &str| {
        let last = review.words.len() - 1;
        review.replace_words(0, last, text).unwrap();
    };
    // "my" is hidden, then rewritten together with its neighbour.
    let mut review = jfk();
    review.words.truncate(6);
    let quote = review.add_highlight(2, 3).unwrap();
    review.set_hidden(quote, vec![2]).unwrap();
    edit(&mut review, "And so, our dear Americans, ask");
    edit(&mut review, "And so, our our dear Americans, ask");
    review.undo_fix(0).unwrap();
    assert!(review.fixes.is_empty());
    assert_eq!(review.highlights[quote].hidden, [2]);

    // The word a deletion is anchored on was never typed over itself.
    let mut review = jfk();
    review.words.truncate(6);
    let quote = review.add_highlight(0, 4).unwrap();
    review.set_hidden(quote, vec![3]).unwrap();
    edit(&mut review, "And so, fellow Americans, ask");
    edit(&mut review, "And well so, fellow Americans, ask");
    edit(&mut review, "And well then dear Americans, ask");
    while !review.fixes.is_empty() {
        review.undo_fix(0).unwrap();
    }
    assert_eq!(review.highlights[quote].hidden, [3]);

    // Hidden between two deletions, then taken out by the second.
    let mut review = jfk();
    review.words.truncate(6);
    let quote = review.add_highlight(1, 4).unwrap();
    edit(&mut review, "And so, my Americans, ask");
    review.toggle_hidden(quote, 3).unwrap();
    edit(&mut review, "And so, ask");
    while !review.fixes.is_empty() {
        review.undo_fix(0).unwrap();
    }
    assert!(review.highlights[quote].hidden.contains(&4));

    // Hidden only after the rewrite, so which of the old words it names is
    // unknown and both stay hidden.
    let mut review = jfk();
    review.words.truncate(6);
    let quote = review.add_highlight(2, 3).unwrap();
    edit(&mut review, "And so, our dear Americans, ask");
    review.toggle_hidden(quote, 3).unwrap();
    edit(&mut review, "And so, our our dear Americans, ask");
    review.undo_fix(0).unwrap();
    assert!(review.fixes.is_empty());
    assert_eq!(review.highlights[quote].hidden, [2, 3]);
}

#[test]
fn words_move_across_a_speaker_boundary_both_ways() {
    let mut review = jfk();
    review.assign_speaker(0, 4, Some("1")).unwrap();
    review.assign_speaker(5, 21, Some("2")).unwrap();

    review.move_to_next(0, 1).unwrap();
    assert_eq!(
        shown(&review)[..1],
        [(Some("1"), "And so, my fellow".to_string())]
    );
    assert!(shown(&review)[1].1.starts_with("Americans, ask not"));

    review.move_to_previous(0, 3).unwrap();
    assert_eq!(shown(&review)[0].1, "And so, my fellow Americans, ask not");
    assert_eq!(join(&review.words), join(&jfk().words));
}

#[test]
fn only_two_labelled_turns_have_a_speaker_boundary() {
    let mut review = jfk();
    assert_eq!(review.boundary_ms(0), None);
    review.assign_speaker(0, 4, Some("1")).unwrap();
    assert_eq!(review.boundary_ms(0), None);
    review.assign_speaker(5, 21, Some("2")).unwrap();
    assert!(review.boundary_ms(0).is_some());
}

#[test]
fn an_impossible_move_changes_nothing() {
    let mut review = jfk();
    assert!(review.move_to_next(0, 1).is_err());
    review.assign_speaker(0, 4, Some("1")).unwrap();
    review.assign_speaker(5, 21, Some("2")).unwrap();
    let before = review.clone();
    assert!(review.move_to_next(0, 6).is_err());
    assert!(review.move_to_previous(0, 0).is_err());
    assert_eq!(review, before);
}

#[test]
fn a_word_timed_differently_by_each_chunk_appears_once() {
    let merged = |first: &[(u64, u64)], second: &[(u64, u64)]| {
        let heard = |offset: u64, times: &[(u64, u64)]| {
            let words = times
                .iter()
                .map(|&(start_ms, end_ms)| crate::engine::TimedWord {
                    text: "no".into(),
                    start_ms: start_ms - offset,
                    end_ms: end_ms - offset,
                    p: None,
                });
            vec![Segment {
                words: words.collect(),
            }]
        };
        let chunks = plan_chunks(400_000);
        let pair = [
            (chunks[0], heard(0, first)),
            (chunks[1], heard(298_000, second)),
        ];
        join(&merge_chunks(&pair).words)
    };
    let (late, early) = ((299_010, 299_080), (298_920, 298_990));
    assert_eq!(merged(&[(298_900, 299_200)], &[(298_800, 299_100)]), "no");
    assert_eq!(merged(&[late], &[early]), "no");
    assert_eq!(merged(&[early], &[late]), "no");

    let twice = [(298_850, 298_950), (299_050, 299_150)];
    let jittered = [(298_890, 298_990), (299_090, 299_190)];
    assert_eq!(merged(&twice, &jittered), "no no");
    assert_eq!(merged(&twice, &jittered[1..]), "no no");

    let early = [(298_850, 298_950), (299_050, 299_150)];
    let late = [(299_020, 299_120), (299_220, 299_320)];
    assert_eq!(merged(&early, &late), "no no");
    assert_eq!(merged(&late, &early), "no no");
}

#[test]
fn words_heard_by_both_chunks_appear_once() {
    let said = |offset: u64, words: &[(&str, u64)]| {
        vec![Segment {
            words: words
                .iter()
                .map(|(text, at)| crate::engine::TimedWord {
                    text: (*text).into(),
                    start_ms: at - offset,
                    end_ms: at - offset + 300,
                    p: None,
                })
                .collect(),
        }]
    };
    let chunks = plan_chunks(400_000);
    let first = said(0, &[("ask", 298_100), ("not", 298_800), ("what", 299_400)]);
    let second = said(
        298_000,
        &[
            ("ask", 298_150),
            ("not", 298_900),
            ("what", 299_350),
            ("you", 300_200),
        ],
    );
    let merged = merge_chunks(&[(chunks[0], first), (chunks[1], second)]);
    assert_eq!(join(&merged.words), "ask not what you");
}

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
    review.set_heard(hl).unwrap();
    review.set_checked(hl, true).unwrap();
    review.set_heard(hl).unwrap();

    // Prepend to speaker 2's line (starting at index 2); adjacent speaker-1 quote stays locked.
    let s1_hl = review.add_highlight(0, 1).unwrap();
    review.set_heard(s1_hl).unwrap();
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

    // Edit A -> B then B -> C: Undo must restore original A.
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

    // Replace B -> X then delete X: Undo must restore B (never drop it).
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
    review.set_heard(anchor_hl).unwrap();
    review.set_checked(anchor_hl, true).unwrap();
    let victim_hl = review.add_highlight(1, 1).unwrap();
    review.highlights[victim_hl].labels.push("Cost".into());
    review.set_note(victim_hl, "keep me").unwrap();
    review.set_hidden(victim_hl, vec![1]).unwrap();
    review.set_last_word(Some(4)).unwrap();

    // Deleting the only word of victim_hl keeps it in removed_highlights
    // rather than attaching its labels/note to anchor word "And".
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

    // Multi-edit mask restoration: delete hidden word 2 ("my"), prepend "Well",
    // then undo the deletion: "my" returns at index 3 and stays masked while "so," stays unmasked.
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

/// Intent: deleting the last word after replacing it (A B -> A X -> A),
/// replacing B with X Y Z then deleting Z (A B C -> A X Y Z C -> A X Y C -> Undo),
/// and deleting B then replacing A -> X all restore the full original Word list.
#[test]
fn composed_delete_at_end_and_partial_multiword_restore_original() {
    let mut review = jfk();
    review.words.truncate(2);
    let orig_ab = review.words.clone();
    review.replace_words(0, 1, "And X").unwrap();
    let del = review.replace_words(0, 1, "And").unwrap();
    review.undo_fix(del[0]).unwrap();
    assert_eq!(review.words, orig_ab);

    let mut r2 = jfk();
    r2.words.truncate(3);
    let orig_words2 = r2.words.clone();
    r2.replace_words(0, 2, "And X Y Z my").unwrap();
    let del2 = r2.replace_words(0, 4, "And X Y my").unwrap();
    review_assert_text(&r2, &["And", "X", "Y", "my"]);
    r2.undo_fix(del2[0]).unwrap();
    assert_eq!(r2.words, orig_words2);

    // Delete B then replace A -> X: Undo must restore full A B C without losing A.
    let mut r3 = jfk();
    r3.words.truncate(3);
    let orig_words3 = r3.words.clone();
    r3.replace_words(0, 2, "And my").unwrap();
    let rep = r3.replace_words(0, 1, "X my").unwrap();
    review_assert_text(&r3, &["X", "my"]);
    r3.undo_fix(rep[0]).unwrap();
    assert_eq!(r3.words, orig_words3);

    // Deleting B from A B C, hiding C, then undoing deletion keeps C masked.
    let mut r4 = jfk();
    r4.words.truncate(3);
    let q4 = r4.add_highlight(0, 2).unwrap();
    let d4 = r4.replace_words(0, 2, "And my").unwrap();
    r4.set_hidden(q4, vec![1]).unwrap();
    r4.undo_fix(d4[0]).unwrap();
    assert_eq!(r4.masked_words()[2].text, "[name]");

    // Inserting X, labeling only X, then undoing insertion drops the quote
    // instead of clamping it onto neighbor A.
    let mut r5 = jfk();
    r5.words.truncate(2);
    let ins5 = r5.replace_words(0, 1, "And X so,").unwrap();
    r5.add_highlight(1, 1).unwrap();
    r5.undo_fix(ins5[0]).unwrap();
    assert!(r5.highlights.is_empty());

    // Bad saved fix ranges return Err instead of panicking or overflowing.
    let mut bad = jfk();
    bad.fixes.push(Fix {
        first: 0,
        last: usize::MAX,
        was: Vec::new(),
        mode: FixMode::Replace,
        saved_highlights: Vec::new(),
        removed_highlights: Vec::new(),
        removed_pending: Vec::new(),
        saved_pending: Vec::new(),
        picked: false,
    });
    assert!(bad.replace_words(0, 1, "And now").is_err());
    let dir = tempfile::tempdir().unwrap();
    let raw = r#"{"words":[{"text":"hello","start_ms":100,"end_ms":400,"segment":0}]}"#;
    std::fs::write(dir.path().join(RAW_FILE), raw).unwrap();
    bad.save(dir.path()).unwrap();
    assert!(Review::load(dir.path()).is_err());

    // Canceled insertion (insert X, label X, delete X via replace_words)
    // must not leave an orphan quote attached to B.
    let mut r6 = jfk();
    r6.words.truncate(2);
    r6.replace_words(0, 1, "And X so,").unwrap();
    r6.add_highlight(1, 1).unwrap();
    r6.replace_words(0, 2, "And so,").unwrap();
    assert!(r6.highlights.is_empty());
    assert!(r6.fixes.is_empty());

    // Insert X into A B C, quote/hide B, delete B, undo insertion BEFORE deletion:
    // deletion must rebase from disappearing anchor X onto DeleteAt so Undo restores B.
    let mut r7 = jfk();
    r7.words.truncate(3);
    let orig_r7 = r7.words.clone();
    let ins7 = r7.replace_words(0, 2, "And X so, my").unwrap();
    let q7 = r7.add_highlight(2, 2).unwrap();
    r7.set_hidden(q7, vec![2]).unwrap();
    let del7 = r7.replace_words(0, 3, "And X my").unwrap();
    assert_eq!(del7, vec![1]);
    r7.undo_fix(ins7[0]).unwrap();
    // After removing fix 0, the rebased deletion fix is now at index 0.
    r7.undo_fix(0).unwrap();
    assert_eq!(r7.words, orig_r7);
    assert_eq!(r7.masked_words()[1].text, "[name]");
    assert_eq!(r7.masked_words()[2].text, "my");

    // Quote A B C, hide B, replace B -> X Y Z, delete Z, undo composed fix:
    // words return to A B C with only B masked (never spilling onto C).
    let mut r8 = jfk();
    r8.words.truncate(3);
    let orig_r8 = r8.words.clone();
    let q8 = r8.add_highlight(0, 2).unwrap();
    r8.set_hidden(q8, vec![1]).unwrap();
    r8.replace_words(0, 2, "And X Y Z my").unwrap();
    let d8 = r8.replace_words(0, 4, "And X Y my").unwrap();
    r8.undo_fix(d8[0]).unwrap();
    assert_eq!(r8.words, orig_r8);
    assert_eq!((r8.highlights[q8].first, r8.highlights[q8].last), (0, 2));
    assert_eq!(r8.masked_words()[1].text, "[name]");
    assert_eq!(r8.masked_words()[2].text, "my");

    // Replace A -> X Y before B C, quote/hide B, delete B, undo X Y replacement
    // then undo deletion: anchor Y was replaced, so B must return at index 1 masked.
    let mut r9 = jfk();
    r9.words.truncate(3);
    let orig_r9 = r9.words.clone();
    let rep9 = r9.replace_words(0, 2, "X Y so, my").unwrap();
    let q9 = r9.add_highlight(2, 2).unwrap();
    r9.set_hidden(q9, vec![2]).unwrap();
    let del9 = r9.replace_words(0, 3, "X Y my").unwrap();
    r9.undo_fix(rep9[0]).unwrap();
    assert_eq!(del9, vec![1]);
    r9.undo_fix(0).unwrap();
    assert_eq!(r9.words, orig_r9);
    assert_eq!(r9.masked_words()[1].text, "[name]");
    assert_eq!(r9.masked_words()[2].text, "my");

    // Quote A B C, hide B, replace B -> X, delete X, undo: B stays masked.
    let mut r10 = jfk();
    r10.words.truncate(3);
    let orig_r10 = r10.words.clone();
    let q10 = r10.add_highlight(0, 2).unwrap();
    r10.set_hidden(q10, vec![1]).unwrap();
    r10.replace_words(0, 2, "And X my").unwrap();
    let d10 = r10.replace_words(0, 2, "And my").unwrap();
    r10.undo_fix(d10[0]).unwrap();
    assert_eq!(r10.words, orig_r10);
    assert_eq!(
        (r10.highlights[q10].first, r10.highlights[q10].last),
        (0, 2)
    );
    assert_eq!(r10.masked_words()[1].text, "[name]");
    assert_eq!(r10.masked_words()[2].text, "my");

    // Quote and hide B C in A B C D, replace B C -> X, delete X, undo:
    // removed quote must map back to 1..=2 with both B and C masked.
    let mut r11 = jfk();
    r11.words.truncate(4);
    let orig_r11 = r11.words.clone();
    let q11 = r11.add_highlight(1, 2).unwrap();
    r11.set_hidden(q11, vec![1, 2]).unwrap();
    r11.replace_words(0, 3, "And X fellow").unwrap();
    let d11 = r11.replace_words(0, 2, "And fellow").unwrap();
    r11.undo_fix(d11[0]).unwrap();
    assert_eq!(r11.words, orig_r11);
    assert_eq!((r11.highlights[0].first, r11.highlights[0].last), (1, 2));
    assert_eq!(r11.masked_words()[1].text, "[name]");
    assert_eq!(r11.masked_words()[2].text, "[name]");

    // Neighboring quote preservation: quote/label/hide C alone in A B C D,
    // replace B -> X, delete X C together, undo: quote stays on C alone (2..=2).
    let mut r12 = jfk();
    r12.words.truncate(4);
    let orig_r12 = r12.words.clone();
    let q12 = r12.add_highlight(2, 2).unwrap();
    r12.highlights[q12].labels.push("Privacy".into());
    r12.set_hidden(q12, vec![2]).unwrap();
    r12.replace_words(0, 3, "And X my fellow").unwrap();
    let d12 = r12.replace_words(0, 3, "And fellow").unwrap();
    r12.undo_fix(d12[0]).unwrap();
    assert_eq!(r12.words, orig_r12);
    assert_eq!((r12.highlights[0].first, r12.highlights[0].last), (2, 2));
    assert_eq!(r12.highlights[0].labels, vec!["Privacy"]);
    assert_eq!(r12.masked_words()[1].text, "so,");
    assert_eq!(r12.masked_words()[2].text, "[name]");

    // Expand B -> X Y in A B C D, quote/hide C, delete C, then delete X Y and undo:
    // carried removed quote must rebase from index 3 back to C at index 2 (not D at 3).
    let mut r13 = jfk();
    r13.words.truncate(4);
    let orig_r13 = r13.words.clone();
    r13.replace_words(0, 3, "And X Y my fellow").unwrap();
    let q13 = r13.add_highlight(3, 3).unwrap();
    r13.set_hidden(q13, vec![3]).unwrap();
    r13.replace_words(0, 4, "And X Y fellow").unwrap();
    let d13 = r13.replace_words(0, 3, "And fellow").unwrap();
    r13.undo_fix(d13[0]).unwrap();
    assert_eq!(r13.words, orig_r13);
    assert_eq!((r13.highlights[0].first, r13.highlights[0].last), (2, 2));
    assert_eq!(r13.masked_words()[2].text, "[name]");
    assert_eq!(r13.masked_words()[3].text, "fellow");

    // Insert X into A B C, label X alone, delete X B together, undo:
    // zero-original component drops X's quote rather than attaching it to B.
    let mut r14 = jfk();
    r14.words.truncate(3);
    let orig_r14 = r14.words.clone();
    r14.replace_words(0, 2, "And X so, my").unwrap();
    r14.add_highlight(1, 1).unwrap();
    let d14 = r14.replace_words(0, 3, "And my").unwrap();
    r14.undo_fix(d14[0]).unwrap();
    assert_eq!(r14.words, orig_r14);
    assert!(r14.highlights.is_empty());

    // Delete A from A B C, prepend X to B C, undo: restores full A B C.
    let mut r15 = jfk();
    r15.words.truncate(3);
    let orig_r15 = r15.words.clone();
    r15.replace_words(0, 2, "so, my").unwrap();
    let prep15 = r15.replace_words(0, 1, "X so, my").unwrap();
    r15.undo_fix(prep15[0]).unwrap();
    assert_eq!(r15.words, orig_r15);

    // Quote/hide B in A B C D, delete B then C separately, delete A, undo:
    // restores A B C D in original order with B masked and C unmasked.
    let mut r16 = jfk();
    r16.words.truncate(4);
    let orig_r16 = r16.words.clone();
    let q16 = r16.add_highlight(1, 1).unwrap();
    r16.set_hidden(q16, vec![1]).unwrap();
    r16.replace_words(0, 3, "And my fellow").unwrap();
    r16.replace_words(0, 2, "And fellow").unwrap();
    let d16 = r16.replace_words(0, 1, "fellow").unwrap();
    r16.undo_fix(d16[0]).unwrap();
    assert_eq!(r16.words, orig_r16);
    assert_eq!((r16.highlights[0].first, r16.highlights[0].last), (1, 1));
    assert_eq!(r16.masked_words()[1].text, "[name]");
    assert_eq!(r16.masked_words()[2].text, "my");
}

/// Intent: undoing same-slot deletions individually in either order and
/// composing a tied-start replacement with a deletion restore exact original
/// words and masks.
#[test]
fn individual_undo_and_tied_start_restore_exact_order() {
    // r16 undo C then B: B's mask must stay on B (index 1), not shift to C (index 2).
    let mut r16_cb = jfk();
    r16_cb.words.truncate(4);
    let orig = r16_cb.words.clone();
    let q = r16_cb.add_highlight(1, 1).unwrap();
    r16_cb.set_hidden(q, vec![1]).unwrap();
    let del_b = r16_cb.replace_words(0, 3, "And my fellow").unwrap();
    let del_c = r16_cb.replace_words(0, 2, "And fellow").unwrap();
    r16_cb.undo_fix(del_c[0]).unwrap();
    r16_cb.undo_fix(del_b[0]).unwrap();
    assert_eq!(r16_cb.words, orig);
    assert_eq!(
        (r16_cb.highlights[0].first, r16_cb.highlights[0].last),
        (1, 1)
    );
    assert_eq!(r16_cb.masked_words()[1].text, "[name]");
    assert_eq!(r16_cb.masked_words()[2].text, "my");

    // r16 undo B then C: C must shift past restored B so order is A B C D.
    let mut r16_bc = jfk();
    r16_bc.words.truncate(4);
    let orig_bc = r16_bc.words.clone();
    let q_bc = r16_bc.add_highlight(1, 1).unwrap();
    r16_bc.set_hidden(q_bc, vec![1]).unwrap();
    let del_b2 = r16_bc.replace_words(0, 3, "And my fellow").unwrap();
    let _del_c2 = r16_bc.replace_words(0, 2, "And fellow").unwrap();
    r16_bc.undo_fix(del_b2[0]).unwrap();
    r16_bc.undo_fix(0).unwrap();
    assert_eq!(r16_bc.words, orig_bc);
    assert_eq!(
        (r16_bc.highlights[0].first, r16_bc.highlights[0].last),
        (1, 1)
    );
    assert_eq!(r16_bc.masked_words()[1].text, "[name]");
    assert_eq!(r16_bc.masked_words()[2].text, "my");

    // r17: change C -> X in A B C D, delete B, delete A X together, undo:
    // non-empty replacement (X -> C) must restore before zero-width insertion (B).
    let mut r17 = jfk();
    r17.words.truncate(4);
    let orig_r17 = r17.words.clone();
    r17.replace_words(0, 3, "And so, X fellow").unwrap();
    r17.replace_words(0, 3, "And X fellow").unwrap();
    let del_ax = r17.replace_words(0, 2, "fellow").unwrap();
    r17.undo_fix(del_ax[0]).unwrap();
    assert_eq!(r17.words, orig_r17);
}

/// Intent: offsets inside a multi-word removed run stay intact when a later
/// word is deleted and undone, and a removed quote at a zero-width slot is
/// not erased by an adjacent canceled insertion sharing the same index.
#[test]
fn multiword_removed_run_and_adjacent_insertion_preserve_mask() {
    // r18: quote/hide C in A B C D E, delete B C together, delete D, undo D then B C.
    let mut r18 = jfk();
    r18.words.truncate(5);
    let orig_r18 = r18.words.clone();
    let q18 = r18.add_highlight(2, 2).unwrap();
    r18.set_hidden(q18, vec![2]).unwrap();
    let del_bc = r18.replace_words(0, 4, "And fellow Americans,").unwrap();
    let del_d = r18.replace_words(0, 2, "And Americans,").unwrap();
    r18.undo_fix(del_d[0]).unwrap();
    r18.undo_fix(del_bc[0]).unwrap();
    assert_eq!(r18.words, orig_r18);
    assert_eq!((r18.highlights[0].first, r18.highlights[0].last), (2, 2));
    assert_eq!(r18.masked_words()[1].text, "so,");
    assert_eq!(r18.masked_words()[2].text, "[name]");

    // r19: insert X after B in A B C, quote/hide B alone, delete B,
    // then delete A X together and undo.
    let mut r19 = jfk();
    r19.words.truncate(3);
    let orig_r19 = r19.words.clone();
    r19.replace_words(0, 2, "And so, X my").unwrap();
    let q19 = r19.add_highlight(1, 1).unwrap();
    r19.set_hidden(q19, vec![1]).unwrap();
    r19.replace_words(0, 3, "And X my").unwrap();
    let del_ax = r19.replace_words(0, 2, "my").unwrap();
    r19.undo_fix(del_ax[0]).unwrap();
    assert_eq!(r19.words, orig_r19);
    assert_eq!(r19.highlights.len(), 1);
    assert_eq!((r19.highlights[0].first, r19.highlights[0].last), (1, 1));
    assert_eq!(r19.masked_words()[1].text, "[name]");
}

/// Intent: when a quote spans a deleted word and surviving words that are
/// later replaced with fewer words, undoing just the deletion maps the
/// surviving end and hidden mask through the replacement so the quote stays
/// in bounds and masked.
#[test]
fn surviving_quote_end_maps_through_replacement_on_undo() {
    // r20: quote B C D in A B C D, hide D, delete B, replace C D with X, undo B.
    let mut r20 = jfk();
    r20.words.truncate(4);
    let q20 = r20.add_highlight(1, 3).unwrap();
    r20.set_hidden(q20, vec![3]).unwrap();
    let del_b = r20.replace_words(0, 3, "And my fellow").unwrap();
    r20.replace_words(0, 2, "And X").unwrap();
    r20.undo_fix(del_b[0]).unwrap();
    assert_eq!(
        r20.words
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>(),
        vec!["And", "so,", "X"]
    );
    assert_eq!((r20.highlights[0].first, r20.highlights[0].last), (1, 2));
    assert_eq!(r20.masked_words()[2].text, "[name]");
}

/// Intent: deleting a word before a deleted end-of-line quote keeps the
/// restored quote and its mask aligned with the restored final word.
#[test]
fn deleted_end_quote_survives_preceding_deletion() {
    // r21: quote/hide D alone in A B C D, delete D, delete A, undo D.
    let mut r21 = jfk();
    r21.words.truncate(4);
    let q21 = r21.add_highlight(3, 3).unwrap();
    r21.set_hidden(q21, vec![3]).unwrap();
    let del_d = r21.replace_words(0, 3, "And so, my").unwrap();
    r21.replace_words(0, 2, "so, my").unwrap();
    r21.undo_fix(del_d[0]).unwrap();
    assert_eq!(
        r21.words
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>(),
        vec!["so,", "my", "fellow"]
    );
    assert_eq!((r21.highlights[0].first, r21.highlights[0].last), (2, 2));
    assert_eq!(r21.masked_words()[1].text, "my");
    assert_eq!(r21.masked_words()[2].text, "[name]");
}

/// Intent: when a replacement absorbs a deletion and holds more restored
/// words than live words, deleting a following word keeps the hidden word
/// offset intact when undoing the replacement.
#[test]
fn replacement_absorbing_deletion_keeps_mask_on_later_edit() {
    // r22: quote/hide D alone in A B C D E, delete D, replace C with X,
    // delete E, undo only X.
    let mut r22 = jfk();
    r22.words.truncate(5);
    let q22 = r22.add_highlight(3, 3).unwrap();
    r22.set_hidden(q22, vec![3]).unwrap();
    r22.replace_words(0, 4, "And so, my Americans,").unwrap();
    let rep_x = r22.replace_words(0, 3, "And so, X Americans,").unwrap();
    r22.replace_words(0, 3, "And so, X").unwrap();
    r22.undo_fix(rep_x[0]).unwrap();
    assert_eq!(
        r22.words
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>(),
        vec!["And", "so,", "my", "fellow"]
    );
    assert_eq!((r22.highlights[0].first, r22.highlights[0].last), (3, 3));
    assert_eq!(r22.masked_words()[2].text, "my");
    assert_eq!(r22.masked_words()[3].text, "[name]");

    // r23: same setup through deleting E, then delete X and undo the combined fix:
    // E's zero-width sibling at the replacement's live end must translate to 4 so D stays masked.
    let mut r23 = jfk();
    r23.words.truncate(5);
    let orig_r23 = r23.words.clone();
    let q23 = r23.add_highlight(3, 3).unwrap();
    r23.set_hidden(q23, vec![3]).unwrap();
    r23.replace_words(0, 4, "And so, my Americans,").unwrap();
    r23.replace_words(0, 3, "And so, X Americans,").unwrap();
    r23.replace_words(0, 3, "And so, X").unwrap();
    let del_x = r23.replace_words(0, 2, "And so,").unwrap();
    r23.undo_fix(del_x[0]).unwrap();
    assert_eq!(r23.words, orig_r23);
    assert_eq!((r23.highlights[0].first, r23.highlights[0].last), (3, 3));
    assert_eq!(r23.masked_words()[3].text, "[name]");
    assert_eq!(r23.masked_words()[4].text, "Americans,");
}

/// Intent: when the newer of two tied zero-width deletions holds a hidden
/// quote, undoing a combined deletion keeps the older word unmasked and the
/// newer word masked.
#[test]
fn newer_tied_deletion_keeps_mask_on_combined_undo() {
    // r24: quote/hide C alone in A B C D, delete B, delete C, delete A, undo.
    let mut r24 = jfk();
    r24.words.truncate(4);
    let orig_r24 = r24.words.clone();
    let q24 = r24.add_highlight(2, 2).unwrap();
    r24.set_hidden(q24, vec![2]).unwrap();
    r24.replace_words(0, 3, "And my fellow").unwrap();
    r24.replace_words(0, 2, "And fellow").unwrap();
    let d24 = r24.replace_words(0, 1, "fellow").unwrap();
    r24.undo_fix(d24[0]).unwrap();
    assert_eq!(r24.words, orig_r24);
    assert_eq!((r24.highlights[0].first, r24.highlights[0].last), (2, 2));
    assert_eq!(r24.masked_words()[1].text, "so,");
    assert_eq!(r24.masked_words()[2].text, "[name]");
}

/// Intent: when a quote spanning B C with B hidden is split across separate
/// deletions of B and C, undoing B then C, C then B, or a combined A deletion
/// all restore the full B C quote with B masked and C unmasked.
#[test]
fn partial_quote_fragments_reconcile_in_every_undo_order() {
    // Order 1: undo B then C.
    let mut bc = jfk();
    bc.words.truncate(4);
    let orig = bc.words.clone();
    let q = bc.add_highlight(1, 2).unwrap();
    bc.set_hidden(q, vec![1]).unwrap();
    let del_b = bc.replace_words(0, 3, "And my fellow").unwrap();
    let _del_c = bc.replace_words(0, 2, "And fellow").unwrap();
    bc.undo_fix(del_b[0]).unwrap();
    assert_eq!(bc.masked_words()[1].text, "[name]");
    bc.undo_fix(0).unwrap();
    assert_eq!(bc.words, orig);
    assert_eq!((bc.highlights[0].first, bc.highlights[0].last), (1, 2));
    assert_eq!(bc.masked_words()[1].text, "[name]");
    assert_eq!(bc.masked_words()[2].text, "my");

    // Order 2: undo C then B.
    let mut cb = jfk();
    cb.words.truncate(4);
    let q2 = cb.add_highlight(1, 2).unwrap();
    cb.set_hidden(q2, vec![1]).unwrap();
    let del_b2 = cb.replace_words(0, 3, "And my fellow").unwrap();
    let del_c2 = cb.replace_words(0, 2, "And fellow").unwrap();
    cb.undo_fix(del_c2[0]).unwrap();
    cb.undo_fix(del_b2[0]).unwrap();
    assert_eq!(cb.words, orig);
    assert_eq!((cb.highlights[0].first, cb.highlights[0].last), (1, 2));
    assert_eq!(cb.masked_words()[1].text, "[name]");
    assert_eq!(cb.masked_words()[2].text, "my");

    // Order 3: delete A and undo combined fix.
    let mut comb = jfk();
    comb.words.truncate(4);
    let q3 = comb.add_highlight(1, 2).unwrap();
    comb.set_hidden(q3, vec![1]).unwrap();
    comb.replace_words(0, 3, "And my fellow").unwrap();
    comb.replace_words(0, 2, "And fellow").unwrap();
    let del_a = comb.replace_words(0, 1, "fellow").unwrap();
    comb.undo_fix(del_a[0]).unwrap();
    assert_eq!(comb.words, orig);
    assert_eq!((comb.highlights[0].first, comb.highlights[0].last), (1, 2));
    assert_eq!(comb.masked_words()[1].text, "[name]");
    assert_eq!(comb.masked_words()[2].text, "my");

    // r26: sync shifts a surviving fragment's playback time to C's start,
    // so reconciliation matches adjacent fragments within the same turn.
    let mut pend = jfk();
    pend.words.truncate(4);
    pend.pending_moments.push(PendingMoment {
        first: 1,
        last: 2,
        time_ms: pend.words[1].start_ms,
        source: MomentKind::Unclear,
        score: Some(0.2),
    });
    let pdel_b = pend.replace_words(0, 3, "And my fellow").unwrap();
    crate::marks::sync_pending_moments(&mut pend, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
    let _pdel_c = pend.replace_words(0, 2, "And fellow").unwrap();
    pend.undo_fix(pdel_b[0]).unwrap();
    pend.undo_fix(0).unwrap();
    crate::marks::sync_pending_moments(&mut pend, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
    assert_eq!(pend.pending_moments.len(), 1);
    assert_eq!(
        (pend.pending_moments[0].first, pend.pending_moments[0].last),
        (1, 2)
    );
    let qb = pend.add_highlight(1, 1).unwrap();
    pend.set_heard(qb).unwrap();
    pend.set_checked(qb, true).unwrap();
    let pmoments = crate::marks::key_moments(&pend, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
    assert!(matches!(
        crate::marks::resume_point(&pend, &pmoments, None),
        Some(crate::marks::ResumeTarget::KeyMoment(m)) if m.first_word == 1 && m.last_word == 2
    ));

    // r27: older snapshots must translate a surviving mask past a later
    // tied deletion so D stays hidden instead of spilling onto C.
    let mut r27 = jfk();
    r27.words.truncate(4);
    let orig_r27 = r27.words.clone();
    let q27 = r27.add_highlight(1, 3).unwrap();
    r27.set_hidden(q27, vec![3]).unwrap();
    r27.replace_words(0, 3, "And my fellow").unwrap();
    r27.replace_words(0, 2, "And fellow").unwrap();
    let d27 = r27.replace_words(0, 1, "fellow").unwrap();
    r27.undo_fix(d27[0]).unwrap();
    assert_eq!(r27.words, orig_r27);
    assert_eq!((r27.highlights[0].first, r27.highlights[0].last), (1, 3));
    assert_eq!(r27.masked_words()[1].text, "so,");
    assert_eq!(r27.masked_words()[2].text, "my");
    assert_eq!(r27.masked_words()[3].text, "[name]");
}

/// Intent: undoing an inserted `[inaudible]` marker discards its pending
/// moment instead of clamping it onto a clear neighbor word.
#[test]
fn cancelled_insertion_discards_pending_moment_and_falls_back() {
    let mut review = jfk();
    review.words.truncate(2);
    review.last_word = Some(1);
    for w in &mut review.words {
        w.p = Some(0.95);
    }
    let ins = review.replace_words(0, 1, "And [inaudible] so,").unwrap();
    assert_eq!(ins.len(), 1);
    crate::marks::sync_pending_moments(&mut review, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
    assert_eq!(review.pending_moments.len(), 1);
    review.undo_fix(ins[0]).unwrap();
    crate::marks::sync_pending_moments(&mut review, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
    assert!(review.pending_moments.is_empty());
    let moments = crate::marks::key_moments(&review, &[], crate::marks::DEFAULT_UNCLEAR_THRESHOLD);
    assert_eq!(
        crate::marks::resume_point(&review, &moments, None),
        Some(crate::marks::ResumeTarget::LastRead(1))
    );
}

fn review_assert_text(review: &Review, expected: &[&str]) {
    let actual: Vec<&str> = review.words.iter().map(|w| w.text.as_str()).collect();
    assert_eq!(actual, expected);
}

/// Intent: undoing every edit restores the engine's words in their original
/// order, also when two deletions end up at the same place.
#[test]
fn undoing_deletions_that_meet_keeps_the_engine_word_order() {
    let original = jfk().words;

    // The first word of one line, then the last word of the line before it.
    let mut lines = jfk();
    lines.replace_words(2, 3, "fellow").unwrap();
    lines.replace_words(0, 1, "And").unwrap();
    lines.undo_fix(0).unwrap();
    lines.undo_fix(0).unwrap();
    assert_eq!(lines.words, original);

    // An added word keeps two deletions apart until its own Undo.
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

    // Expanding A -> X Y Z then editing both ends P Y Q returns one unique fix index,
    // and undoing it restores A.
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

    // Exhausted numeric ID returns Err instead of hanging.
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
    review.set_heard(hl_idx).unwrap();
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
