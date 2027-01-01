use super::*;

#[test]
fn undo_puts_a_quote_back_on_its_own_words() {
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
    let cases: [((usize, usize), &[&str]); 4] = [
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
        (
            (2, 3),
            &[
                "And so, my fellow fellow Americans, ask",
                "And so, fellow Americans, ask",
                "And so, Americans, ask",
            ],
        ),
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
    let mut review = jfk();
    review.words.truncate(6);
    let quote = review.add_highlight(2, 3).unwrap();
    review.set_hidden(quote, vec![2]).unwrap();
    edit(&mut review, "And so, our dear Americans, ask");
    edit(&mut review, "And so, our our dear Americans, ask");
    review.undo_fix(0).unwrap();
    assert!(review.fixes.is_empty());
    assert_eq!(review.highlights[quote].hidden, [2]);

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
