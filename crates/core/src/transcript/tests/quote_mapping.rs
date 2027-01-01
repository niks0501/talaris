use super::*;

/// Intent: undoing same-slot deletions individually in either order and
/// composing a tied-start replacement with a deletion restore exact original
/// words and masks.
#[test]
fn individual_undo_and_tied_start_restore_exact_order() {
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
