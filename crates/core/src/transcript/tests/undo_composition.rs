use super::*;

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

    let mut r3 = jfk();
    r3.words.truncate(3);
    let orig_words3 = r3.words.clone();
    r3.replace_words(0, 2, "And my").unwrap();
    let rep = r3.replace_words(0, 1, "X my").unwrap();
    review_assert_text(&r3, &["X", "my"]);
    r3.undo_fix(rep[0]).unwrap();
    assert_eq!(r3.words, orig_words3);

    let mut r4 = jfk();
    r4.words.truncate(3);
    let q4 = r4.add_highlight(0, 2).unwrap();
    let d4 = r4.replace_words(0, 2, "And my").unwrap();
    r4.set_hidden(q4, vec![1]).unwrap();
    r4.undo_fix(d4[0]).unwrap();
    assert_eq!(r4.masked_words()[2].text, "[name]");

    let mut r5 = jfk();
    r5.words.truncate(2);
    let ins5 = r5.replace_words(0, 1, "And X so,").unwrap();
    r5.add_highlight(1, 1).unwrap();
    r5.undo_fix(ins5[0]).unwrap();
    assert!(r5.highlights.is_empty());

    let mut bad = jfk();
    bad.fixes.push(Fix {
        first: 0,
        last: usize::MAX,
        was: Vec::new(),
        mode: FixMode::Replace,
        saved_highlights: Vec::new(),
        removed_highlights: Vec::new(),
        picked: false,
    });
    assert!(bad.replace_words(0, 1, "And now").is_err());
    let dir = tempfile::tempdir().unwrap();
    let raw = r#"{"words":[{"text":"hello","start_ms":100,"end_ms":400,"segment":0}]}"#;
    std::fs::write(dir.path().join(RAW_FILE), raw).unwrap();
    bad.save(dir.path()).unwrap();
    assert!(Review::load(dir.path()).is_err());

    let mut r6 = jfk();
    r6.words.truncate(2);
    r6.replace_words(0, 1, "And X so,").unwrap();
    r6.add_highlight(1, 1).unwrap();
    r6.replace_words(0, 2, "And so,").unwrap();
    assert!(r6.highlights.is_empty());
    assert!(r6.fixes.is_empty());

    let mut r7 = jfk();
    r7.words.truncate(3);
    let orig_r7 = r7.words.clone();
    let ins7 = r7.replace_words(0, 2, "And X so, my").unwrap();
    let q7 = r7.add_highlight(2, 2).unwrap();
    r7.set_hidden(q7, vec![2]).unwrap();
    let del7 = r7.replace_words(0, 3, "And X my").unwrap();
    assert_eq!(del7, vec![1]);
    r7.undo_fix(ins7[0]).unwrap();
    r7.undo_fix(0).unwrap();
    assert_eq!(r7.words, orig_r7);
    assert_eq!(r7.masked_words()[1].text, "[name]");
    assert_eq!(r7.masked_words()[2].text, "my");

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

    let mut r14 = jfk();
    r14.words.truncate(3);
    let orig_r14 = r14.words.clone();
    r14.replace_words(0, 2, "And X so, my").unwrap();
    r14.add_highlight(1, 1).unwrap();
    let d14 = r14.replace_words(0, 3, "And my").unwrap();
    r14.undo_fix(d14[0]).unwrap();
    assert_eq!(r14.words, orig_r14);
    assert!(r14.highlights.is_empty());

    let mut r15 = jfk();
    r15.words.truncate(3);
    let orig_r15 = r15.words.clone();
    r15.replace_words(0, 2, "so, my").unwrap();
    let prep15 = r15.replace_words(0, 1, "X so, my").unwrap();
    r15.undo_fix(prep15[0]).unwrap();
    assert_eq!(r15.words, orig_r15);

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
