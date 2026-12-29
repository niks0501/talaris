use super::*;

impl Review {
    /// Replaces words in `first..=last` with `text`, changing only the runs that
    /// differ so unchanged words keep their time, speaker, segment and `p`.
    /// Overlapping edits compose against the engine's original `was` words so
    /// one `undo_fix` restores the engine text.
    pub fn replace_words(&mut self, first: usize, last: usize, text: &str) -> Result<Vec<usize>> {
        self.check_range(first, last)?;
        self.validate_fixes()?;
        let new_texts: Vec<&str> = text.split_whitespace().collect();
        if new_texts.is_empty() {
            return Err(Error::Invalid("a line cannot be empty".into()));
        }
        let old_words = self.words[first..=last].to_vec();
        // The editor shows a hidden name as `[name]`; left alone, it must match
        // its word, not overwrite it.
        let hunks = if new_texts.contains(&MASKED_NAME) {
            diff_hunks(&self.masked_slice(first, last)?, &new_texts)
        } else {
            diff_hunks(&old_words, &new_texts)
        };
        if hunks.is_empty() {
            return Ok(Vec::new());
        }
        self.record_quoted();
        // The word on each side too: a deletion's anchor can join a later fix.
        let len = self.words.len();
        self.record_shown(
            hunks.iter().flat_map(|h| {
                (first + h.old_start).saturating_sub(1)..len.min(first + h.old_end + 1)
            }),
        );

        let mut line_last = last;
        let mut added = Vec::with_capacity(hunks.len());
        // Apply right-to-left so earlier word indices stay valid for later iterations.
        for hunk in hunks.into_iter().rev() {
            let abs_old_start = first + hunk.old_start;
            let abs_old_end = first + hunk.old_end;
            let old_len = hunk.old_end - hunk.old_start;
            let new_slice = &new_texts[hunk.new_start..hunk.new_end];
            let new_len = new_slice.len();

            // Check whether this edit overlaps any existing fixes. If so, fold
            // them together using their original engine `was` words.
            let overlapping: Vec<usize> = self
                .fixes
                .iter()
                .enumerate()
                .filter(|(_, fx)| fix_overlaps(fx, abs_old_start, abs_old_end))
                .map(|(idx, _)| idx)
                .collect();

            if new_len == 0 {
                let mut fix_pos = if hunk.old_start > 0 {
                    abs_old_start - 1
                } else {
                    abs_old_start
                };
                let mut carried_saved = Vec::new();
                let mut carried_removed = Vec::new();
                let mut carried_pending = Vec::new();
                let mut carried_saved_pending = Vec::new();
                let mut composed_span_end = abs_old_end;
                let mut components: Vec<(usize, usize, usize)> = Vec::new();
                let (combined_was, mode, fix_last_pos) = if !overlapping.is_empty() {
                    let composed = self.compose_overlapping_fixes(
                        &overlapping,
                        abs_old_start,
                        abs_old_end,
                        &mut added,
                        &mut carried_saved,
                        &mut carried_removed,
                        &mut carried_pending,
                        &mut carried_saved_pending,
                    );
                    composed_span_end = composed.max_end;
                    components = composed.components;
                    let remaining_len = composed
                        .max_end
                        .saturating_sub(composed.min_first)
                        .saturating_sub(old_len);
                    fix_pos = composed.min_first;
                    if remaining_len > 0 {
                        // A multi-word replacement was partially deleted; keep Replace
                        // covering ALL surviving words so Undo restores the full original.
                        (
                            composed.orig_was,
                            FixMode::Replace,
                            fix_pos + remaining_len - 1,
                        )
                    } else {
                        (composed.orig_was, FixMode::DeleteAt, fix_pos)
                    }
                } else if hunk.old_start > 0 {
                    let mut was = vec![self.words[abs_old_start - 1].clone()];
                    was.extend(self.words[abs_old_start..abs_old_end].iter().cloned());
                    (was, FixMode::DeleteAfterAnchor, fix_pos)
                } else {
                    let mut was = self.words[abs_old_start..abs_old_end].to_vec();
                    was.push(self.words[abs_old_end].clone());
                    (was, FixMode::DeleteBeforeAnchor, fix_pos)
                };

                // Record partial-overlap quotes for exact mask/bounds restoration.
                // When composing over existing fixes, map through each actual
                // component splice so unchanged neighboring quotes keep their bounds.
                if overlapping.is_empty() {
                    for hl in &self.highlights {
                        let whole_deleted = hl.first >= abs_old_start && hl.last < abs_old_end;
                        let partial_overlap =
                            !whole_deleted && hl.first < abs_old_end && hl.last >= abs_old_start;
                        if partial_overlap {
                            carried_saved.push(SavedHighlightSpan {
                                id: hl.id.clone(),
                                first: hl.first,
                                last: hl.last,
                                hidden: hl.hidden.clone(),
                            });
                        }
                    }
                } else if !combined_was.is_empty() {
                    let span_start = fix_pos;
                    let span_end = composed_span_end;
                    for hl in &self.highlights {
                        let touches = hl.first < span_end && hl.last >= span_start;
                        if touches
                            && let Some((mf, ml, mh)) = map_span_through_components(
                                hl.first,
                                hl.last,
                                &hl.hidden,
                                &components,
                            )
                        {
                            // An older snapshot lacks what was hidden since it was taken.
                            if let Some(saved) = carried_saved.iter_mut().find(|s| s.id == hl.id) {
                                saved.hidden.extend(mh);
                                saved.hidden.sort_unstable();
                                saved.hidden.dedup();
                            } else {
                                carried_saved.push(SavedHighlightSpan {
                                    id: hl.id.clone(),
                                    first: mf,
                                    last: ml,
                                    hidden: mh,
                                });
                            }
                        }
                    }
                }

                // Move wholly-deleted quotes out of active highlights so they never
                // attach to an unrelated neighbor word, mapping through each actual
                // component splice and dropping quotes with zero surviving words.
                let mut kept_highlights = Vec::with_capacity(self.highlights.len());
                for (hl_idx, mut hl) in self.highlights.drain(..).enumerate() {
                    if hl.first >= abs_old_start && hl.last < abs_old_end {
                        if !overlapping.is_empty() {
                            if let Some((mf, ml, mh)) = map_span_through_components(
                                hl.first,
                                hl.last,
                                &hl.hidden,
                                &components,
                            ) {
                                hl.first = mf;
                                hl.last = ml;
                                hl.hidden = mh;
                            } else {
                                // Only added words were left to it. Its own
                                // words may be held by a deletion folded into
                                // this one, or by one still standing.
                                match carried_saved.iter().find(|s| s.id == hl.id) {
                                    Some(saved) => carried_removed.push((hl_idx, held(hl, saved))),
                                    None => hold_with_deletion(&mut self.fixes, hl_idx, hl),
                                }
                                continue;
                            }
                        }
                        hl.checked = false;
                        hl.heard = false;
                        carried_removed.push((hl_idx, hl));
                    } else {
                        kept_highlights.push(hl);
                    }
                }
                self.highlights = kept_highlights;

                // Move wholly-deleted pending unclear moments out, and snapshot
                // partially-shrunk ones mapped through each component splice.
                let mut kept_pending = Vec::with_capacity(self.pending_moments.len());
                for pm in self.pending_moments.drain(..) {
                    if !overlapping.is_empty() && pm.first < composed_span_end && pm.last >= fix_pos
                    {
                        if let Some((mf, ml, _)) =
                            map_span_through_components(pm.first, pm.last, &[], &components)
                        {
                            let mapped = PendingMoment {
                                first: mf,
                                last: ml,
                                time_ms: pm.time_ms,
                                source: pm.source,
                                score: pm.score,
                            };
                            if pm.first >= abs_old_start && pm.last < abs_old_end {
                                carried_pending.push(mapped);
                            } else {
                                carried_saved_pending.push(mapped);
                                kept_pending.push(pm);
                            }
                        }
                    } else if pm.first >= abs_old_start && pm.last < abs_old_end {
                        carried_pending.push(pm);
                    } else {
                        if pm.first < abs_old_end && pm.last >= abs_old_start {
                            carried_saved_pending.push(pm.clone());
                        }
                        kept_pending.push(pm);
                    }
                }
                self.pending_moments = kept_pending;

                let deletions_after = self
                    .fixes
                    .iter()
                    .filter(|fx| deletion_slot(fx) == Some(abs_old_end))
                    .count();
                self.words.drain(abs_old_start..abs_old_end);
                self.shift_after_splice(abs_old_start, old_len, 0, first, line_last, None);
                line_last = line_last.saturating_sub(old_len);

                // A canceled insertion leaves zero original words: drop the fix
                // and any quote/moment that belonged solely to the inserted words,
                // while keeping any displaced same-turn pending moment it saved.
                if mode == FixMode::DeleteAt && combined_was.is_empty() {
                    for saved in &carried_saved_pending {
                        merge_pending_fragment(&mut self.pending_moments, saved, &self.words);
                    }
                    continue;
                }

                let first_pos = if mode == FixMode::DeleteAt {
                    fix_pos.min(self.words.len())
                } else {
                    fix_pos.min(self.words.len().saturating_sub(1))
                };
                let last_pos = if mode == FixMode::DeleteAt {
                    first_pos
                } else {
                    fix_last_pos
                        .max(first_pos)
                        .min(self.words.len().saturating_sub(1))
                };
                let fix = Fix {
                    first: first_pos,
                    last: last_pos,
                    was: combined_was,
                    mode,
                    saved_highlights: carried_saved,
                    removed_highlights: carried_removed,
                    removed_pending: carried_pending,
                    saved_pending: carried_saved_pending,
                    picked: false,
                };
                // Deletions that stood after these words stay after this one.
                let at = deletions_after
                    .checked_sub(1)
                    .and_then(|nth| {
                        self.fixes
                            .iter()
                            .enumerate()
                            .rev()
                            .filter(|(_, fx)| deletion_slot(fx) == Some(abs_old_start))
                            .nth(nth)
                    })
                    .map_or(self.fixes.len(), |(index, _)| index);
                self.fixes.insert(at, fix);
                for index in added.iter_mut().filter(|index| **index >= at) {
                    *index += 1;
                }
                added.push(at);
            } else {
                let (span_start, span_end, speaker, segment) = if old_len > 0 {
                    let first_old = &self.words[abs_old_start];
                    let last_old = &self.words[abs_old_end - 1];
                    (
                        first_old.start_ms,
                        last_old.end_ms.max(first_old.start_ms),
                        first_old.speaker.clone(),
                        first_old.segment,
                    )
                } else {
                    insertion_span(&self.words, abs_old_start, first, line_last)
                };
                let replacement = spread_words(new_slice, span_start, span_end, speaker, segment);

                let mut carried_saved = Vec::new();
                let mut carried_removed = Vec::new();
                let mut carried_pending = Vec::new();
                let mut carried_saved_pending = Vec::new();
                let (fix_first, fix_last, was) = if !overlapping.is_empty() {
                    let composed = self.compose_overlapping_fixes(
                        &overlapping,
                        abs_old_start,
                        abs_old_end,
                        &mut added,
                        &mut carried_saved,
                        &mut carried_removed,
                        &mut carried_pending,
                        &mut carried_saved_pending,
                    );
                    let delta = new_len as isize - old_len as isize;
                    let shifted_end = (composed.max_end as isize + delta).max(0) as usize;
                    (
                        composed.min_first,
                        shifted_end.saturating_sub(1).max(composed.min_first),
                        composed.orig_was,
                    )
                } else {
                    let was = if old_len > 0 {
                        self.words[abs_old_start..abs_old_end].to_vec()
                    } else {
                        Vec::new()
                    };
                    (abs_old_start, abs_old_start + new_len - 1, was)
                };

                // Snapshot genuine overlapping or displaced same-turn pending
                // moments in pre-edit coordinates so Undo restores exact bounds
                // and original confidence without keeping temporary markers.
                let introduces_marker =
                    new_slice.iter().any(|w| crate::marks::is_inaudible_word(w));
                if introduces_marker || old_len > 0 {
                    let anchor = introduces_marker
                        .then(|| insertion_anchor(&self.words, abs_old_start, first, line_last))
                        .flatten();
                    for pm in &self.pending_moments {
                        let overlaps_edit = pm.first < abs_old_end && pm.last >= abs_old_start;
                        let same_turn_marker = anchor.is_some_and(|a| {
                            same_turn(&self.words, a, pm.first)
                                || same_turn(&self.words, a, pm.last)
                        });
                        if !(overlaps_edit || same_turn_marker) || pm.source != MomentKind::Unclear
                        {
                            continue;
                        }
                        let is_current_temp = !overlapping.is_empty()
                            && is_temp_marker_span(
                                pm,
                                abs_old_start,
                                abs_old_end.saturating_sub(1),
                                &was,
                                &self.words,
                            );
                        let is_sibling_temp = self
                            .fixes
                            .iter()
                            .any(|fx| is_temp_marker_moment(pm, fx, &self.words));
                        let composed_end = fix_first + was.len();
                        let already_saved = carried_saved_pending.iter().any(|e| {
                            e.source == pm.source
                                && ((e.first == pm.first && e.last == pm.last)
                                    || (!overlapping.is_empty()
                                        && e.first < composed_end
                                        && e.last >= fix_first))
                        });
                        if !is_current_temp && !is_sibling_temp && !already_saved {
                            carried_saved_pending.push(pm.clone());
                        }
                    }
                }

                self.words.splice(abs_old_start..abs_old_end, replacement);
                self.shift_after_splice(abs_old_start, old_len, new_len, first, line_last, None);
                line_last =
                    (line_last as isize + new_len as isize - old_len as isize).max(0) as usize;
                let fix = Fix {
                    first: fix_first,
                    last: fix_last.max(fix_first),
                    was,
                    mode: FixMode::Replace,
                    saved_highlights: carried_saved,
                    removed_highlights: carried_removed,
                    removed_pending: carried_pending,
                    saved_pending: carried_saved_pending,
                    picked: false,
                };
                self.fixes.push(fix);
                added.push(self.fixes.len() - 1);
            }
        }
        added.sort_unstable();
        added.dedup();
        added.sort_by_key(|&i| self.fixes[i].first);
        Ok(added)
    }

    /// Single composition path for overlapping fixes: derives splice ranges
    /// once (tagged by fix index for identity), reconstructs original words and
    /// bounds from those exact splices, removes the old fixes, and rebases any
    /// carried snapshots through sibling splices only.
    #[expect(
        clippy::too_many_arguments,
        reason = "A splice must carry quote and pending-moment snapshots together"
    )]
    fn compose_overlapping_fixes(
        &mut self,
        overlapping: &[usize],
        abs_old_start: usize,
        abs_old_end: usize,
        added: &mut Vec<usize>,
        carried_saved: &mut Vec<SavedHighlightSpan>,
        carried_removed: &mut Vec<(usize, Highlight)>,
        carried_pending: &mut Vec<PendingMoment>,
        carried_saved_pending: &mut Vec<PendingMoment>,
    ) -> ComposedFixes {
        // Order descending by start, then non-empty ranges before zero-width
        // insertions at a tied start, then descending by fix index so equal-slot
        // deletions restore in their exact original order.
        let mut tagged: Vec<(usize, usize, usize, &[Word])> = overlapping
            .iter()
            .map(|&i| {
                let (s, e, w) = fix_splice(&self.fixes[i]);
                (i, s, e, w)
            })
            .collect();
        tagged.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| (a.1 == a.2).cmp(&(b.1 == b.2)))
                .then_with(|| b.0.cmp(&a.0))
        });

        let (orig_was, min_first, max_end) =
            reconstruct_from_tagged_splices(&self.words, &tagged, abs_old_start, abs_old_end);
        let components: Vec<(usize, usize, usize)> = tagged
            .iter()
            .map(|(_, s, e, w)| (*s, *e, w.len()))
            .collect();
        let tagged_meta: Vec<(usize, usize, usize, usize)> = tagged
            .iter()
            .map(|(i, s, e, w)| (*i, *s, *e, w.len()))
            .collect();
        drop(tagged);

        let mut remove_indices: Vec<usize> = overlapping.to_vec();
        remove_indices.sort_by(|a, b| b.cmp(a));
        for idx in remove_indices {
            let old_fx = self.fixes.remove(idx);
            let has_snapshots = !old_fx.saved_highlights.is_empty()
                || !old_fx.removed_highlights.is_empty()
                || !old_fx.removed_pending.is_empty()
                || !old_fx.saved_pending.is_empty();
            if has_snapshots {
                let own_meta = tagged_meta.iter().find(|(i, _, _, _)| *i == idx).copied();
                let others: Vec<(usize, usize, usize)> = tagged_meta
                    .iter()
                    .filter(|(i, _, _, _)| *i != idx)
                    .map(|(i, s, e, l)| match own_meta {
                        // A fix's snapshots use restored coordinates, so sibling edits
                        // (including zero-width siblings at a nonempty replacement's end)
                        // translate by restored minus live width, except when the snapshot
                        // belongs to the newer of two tied zero-width deletions.
                        Some((_, os, oe, ol)) => {
                            let same_slot_newer = os == oe && *s == *e && *s == os && idx > *i;
                            let (ns, ne) =
                                translate_snapshot_interval(os, oe, ol, *s, *e, same_slot_newer);
                            (ns, ne, *l)
                        }
                        None => (*s, *e, *l),
                    })
                    .collect();
                carry_rebased_snapshots(
                    old_fx,
                    &others,
                    carried_saved,
                    carried_removed,
                    carried_pending,
                    carried_saved_pending,
                );
            }
            remove_added_index(added, idx);
        }

        ComposedFixes {
            orig_was,
            min_first,
            max_end,
            components,
        }
    }

    /// Puts the engine's original words back for `self.fixes[fix_index]`, and
    /// unlocks any quote that overlaps the restored range. Validates before
    /// removing the fix so a stale/invalid fix leaves state unchanged.
    pub fn undo_fix(&mut self, fix_index: usize) -> Result<Fix> {
        self.validate_fixes()?;
        let fix = self
            .fixes
            .get(fix_index)
            .ok_or_else(|| Error::Invalid("no such fix".into()))?
            .clone();
        self.fixes.remove(fix_index);

        match fix.mode {
            FixMode::DeleteAt => {
                let insert_at = fix.first;
                let new_len = fix.was.len();
                self.words.splice(insert_at..insert_at, fix.was.clone());
                self.shift_after_splice(
                    insert_at,
                    0,
                    new_len,
                    insert_at,
                    insert_at,
                    Some((fix_index, true)),
                );
            }
            FixMode::DeleteAfterAnchor => {
                let insert_at = fix.first + 1;
                let restored: Vec<Word> = fix.was.iter().skip(1).cloned().collect();
                let new_len = restored.len();
                self.words.splice(insert_at..insert_at, restored);
                // Restoring a deletion must not expand an unrelated anchor quote.
                self.shift_after_splice(
                    insert_at,
                    0,
                    new_len,
                    insert_at,
                    insert_at,
                    Some((fix_index, true)),
                );
            }
            FixMode::DeleteBeforeAnchor => {
                let insert_at = fix.first;
                let restored: Vec<Word> = fix
                    .was
                    .iter()
                    .take(fix.was.len().saturating_sub(1))
                    .cloned()
                    .collect();
                let new_len = restored.len();
                self.words.splice(insert_at..insert_at, restored);
                self.shift_after_splice(
                    insert_at,
                    0,
                    new_len,
                    insert_at,
                    insert_at,
                    Some((fix_index, true)),
                );
            }
            FixMode::Replace => {
                let old_len = fix.last - fix.first + 1;
                let new_len = fix.was.len();
                if new_len == 0 {
                    // Undoing an insertion removes any quote covering only those
                    // words rather than clamping it onto an unrelated neighbor.
                    self.drop_quotes_within(fix.first, fix.last);
                }
                let restored_end = fix.first + new_len;
                let has_saved_in_restored = fix
                    .saved_pending
                    .iter()
                    .any(|sp| sp.first < restored_end && sp.last >= fix.first);
                self.pending_moments.retain(|pm| {
                    if has_saved_in_restored && pm.first <= fix.last && pm.last >= fix.first {
                        return false;
                    }
                    !is_temp_marker_moment(pm, &fix, &self.words)
                });
                self.words.splice(fix.first..=fix.last, fix.was.clone());
                self.shift_after_splice(
                    fix.first,
                    old_len,
                    new_len,
                    fix.first,
                    fix.last,
                    Some((fix_index, false)),
                );
            }
        }
        for (at, hl) in &fix.removed_highlights {
            if let Some((_, existing)) = self.highlight_by_id_mut(&hl.id) {
                merge_highlight_fragment(existing, hl.first, hl.last, &hl.hidden);
            } else {
                let pos = (*at).min(self.highlights.len());
                self.highlights.insert(pos, hl.clone());
            }
        }
        for saved in &fix.saved_highlights {
            if let Some((_, hl)) = self.highlight_by_id_mut(&saved.id) {
                merge_highlight_fragment(hl, saved.first, saved.last, &saved.hidden);
            } else {
                // Quote is still held as a removed fragment in another remaining fix;
                // immediately activate this restored fragment with the held quote's
                // metadata so its hidden words stay masked between individual Undos.
                let held = self.fixes.iter().find_map(|other| {
                    other
                        .removed_highlights
                        .iter()
                        .find(|(_, hl)| hl.id == saved.id)
                });
                if let Some((at, rem)) = held {
                    let max_idx = self.words.len().saturating_sub(1);
                    let first = saved.first.min(max_idx);
                    let last = saved.last.min(max_idx).max(first);
                    let hidden: Vec<usize> = saved
                        .hidden
                        .iter()
                        .copied()
                        .filter(|&h| h < self.words.len())
                        .collect();
                    let active = Highlight {
                        id: rem.id.clone(),
                        first,
                        last,
                        checked: false,
                        heard: false,
                        labels: rem.labels.clone(),
                        note: rem.note.clone(),
                        hidden,
                    };
                    let pos = (*at).min(self.highlights.len());
                    self.highlights.insert(pos, active);
                }
            }
        }
        for pm in &fix.removed_pending {
            merge_pending_fragment(&mut self.pending_moments, pm, &self.words);
        }
        for saved in &fix.saved_pending {
            merge_pending_fragment(&mut self.pending_moments, saved, &self.words);
        }
        self.restore_quoted();
        self.drop_spread_hidden();
        Ok(fix)
    }
}

struct ComposedFixes {
    orig_was: Vec<Word>,
    min_first: usize,
    max_end: usize,
    components: Vec<(usize, usize, usize)>,
}

struct Hunk {
    old_start: usize,
    old_end: usize,
    new_start: usize,
    new_end: usize,
}

/// Computes maximal differing hunks between `old` and `new` by trimming equal
/// ends first and running linear-space LCS on the middle slice so an edit in
/// an 8,000-word turn stays fast and small in memory.
fn diff_hunks(old: &[Word], new: &[&str]) -> Vec<Hunk> {
    let mut prefix = 0;
    while prefix < old.len() && prefix < new.len() && old[prefix].text == new[prefix] {
        prefix += 1;
    }
    let mut old_end = old.len();
    let mut new_end = new.len();
    while old_end > prefix && new_end > prefix && old[old_end - 1].text == new[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
    }
    if prefix == old_end && prefix == new_end {
        return Vec::new();
    }

    let old_mid: Vec<&str> = old[prefix..old_end]
        .iter()
        .map(|w| w.text.as_str())
        .collect();
    let new_mid = &new[prefix..new_end];
    let mut matches = Vec::new();
    hirschberg_lcs(&old_mid, new_mid, prefix, prefix, &mut matches);

    let mut hunks = Vec::new();
    let (mut prev_old, mut prev_new) = (prefix, prefix);
    for (mo, mn) in matches {
        if prev_old < mo || prev_new < mn {
            hunks.push(Hunk {
                old_start: prev_old,
                old_end: mo,
                new_start: prev_new,
                new_end: mn,
            });
        }
        prev_old = mo + 1;
        prev_new = mn + 1;
    }
    if prev_old < old_end || prev_new < new_end {
        hunks.push(Hunk {
            old_start: prev_old,
            old_end,
            new_start: prev_new,
            new_end,
        });
    }
    hunks
}

/// Linear-space Hirschberg LCS returning matched `(old_idx, new_idx)` pairs.
pub(crate) fn hirschberg_lcs(
    a: &[&str],
    b: &[&str],
    a_off: usize,
    b_off: usize,
    out: &mut Vec<(usize, usize)>,
) {
    let m = a.len();
    let n = b.len();
    if m == 0 || n == 0 {
        return;
    }
    if m == 1 {
        if let Some(j) = b.iter().position(|&x| x == a[0]) {
            out.push((a_off, b_off + j));
        }
        return;
    }
    if n == 1 {
        if let Some(i) = a.iter().position(|&x| x == b[0]) {
            out.push((a_off + i, b_off));
        }
        return;
    }
    let mid = m / 2;
    let l1 = lcs_len_row(&a[..mid], b, false);
    let l2 = lcs_len_row(&a[mid..], b, true);
    let mut split = 0;
    let mut best = 0;
    for j in 0..=n {
        let score = l1[j] + l2[n - j];
        if score >= best {
            best = score;
            split = j;
        }
    }
    hirschberg_lcs(&a[..mid], &b[..split], a_off, b_off, out);
    hirschberg_lcs(&a[mid..], &b[split..], a_off + mid, b_off + split, out);
}

fn lcs_len_row(a: &[&str], b: &[&str], reverse: bool) -> Vec<usize> {
    let n = b.len();
    let mut prev = vec![0usize; n + 1];
    let mut curr = vec![0usize; n + 1];
    for ai in 0..a.len() {
        let aw = if reverse { a[a.len() - 1 - ai] } else { a[ai] };
        curr[0] = 0;
        for bj in 0..n {
            let bw = if reverse { b[n - 1 - bj] } else { b[bj] };
            curr[bj + 1] = if aw == bw {
                prev[bj] + 1
            } else {
                prev[bj + 1].max(curr[bj])
            };
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev
}

/// Index of the word whose speaker and segment inserted words inherit,
/// preferring the edited line (`line_first..=line_last`) over an adjacent speaker.
fn insertion_anchor(
    words: &[Word],
    at: usize,
    line_first: usize,
    line_last: usize,
) -> Option<usize> {
    let prev = at.checked_sub(1).filter(|&i| i < words.len());
    let next = (at < words.len()).then_some(at);
    if at <= line_first {
        (line_first < words.len())
            .then_some(line_first)
            .or(next)
            .or(prev)
    } else {
        let idx = (at - 1).min(line_last);
        (idx < words.len()).then_some(idx).or(prev).or(next)
    }
}

/// Time span, speaker, and segment for inserted words.
fn insertion_span(
    words: &[Word],
    at: usize,
    line_first: usize,
    line_last: usize,
) -> (u64, u64, Option<String>, u32) {
    let prev = at.checked_sub(1).and_then(|i| words.get(i));
    let next = words.get(at);
    let attr = insertion_anchor(words, at, line_first, line_last).and_then(|i| words.get(i));
    let (speaker, segment) = attr
        .map(|w| (w.speaker.clone(), w.segment))
        .unwrap_or((None, 0));
    let (start, end) = match (prev, next) {
        (Some(p), Some(n)) if n.start_ms > p.end_ms => (p.end_ms, n.start_ms),
        (Some(p), _) => (p.end_ms.saturating_sub(100).max(p.start_ms), p.end_ms),
        (None, Some(n)) => (n.start_ms, n.start_ms.saturating_add(100).min(n.end_ms)),
        (None, None) => (0, 0),
    };
    (start, end, speaker, segment)
}

fn spread_words(
    texts: &[&str],
    start_ms: u64,
    end_ms: u64,
    speaker: Option<String>,
    segment: u32,
) -> Vec<Word> {
    let spans = spread(
        texts,
        Offsets {
            from: start_ms,
            to: end_ms,
        },
    );
    texts
        .iter()
        .zip(spans)
        .map(|(text, span)| Word {
            text: (*text).to_string(),
            start_ms: span.from,
            end_ms: span.to.max(span.from),
            segment,
            speaker: speaker.clone(),
            p: None,
            speaker_source: None,
            speaker_unsure: false,
        })
        .collect()
}
