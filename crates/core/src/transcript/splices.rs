use super::*;

impl Review {
    pub(super) fn drop_quotes_within(&mut self, first: usize, last: usize) {
        for (at, hl) in std::mem::take(&mut self.highlights).into_iter().enumerate() {
            if hl.first < first || hl.last > last {
                self.highlights.push(hl);
                continue;
            }
            hold_with_deletion(&mut self.fixes, at, hl);
        }
    }

    /// Each fix as the live words `start..end` and the engine words `from..to`
    /// they stand for, in order.
    fn engine_runs(&self) -> Vec<(usize, usize, usize, usize)> {
        let mut splices: Vec<_> = self.fixes.iter().map(fix_splice).collect();
        splices.sort_by_key(|&(start, end, _)| (start, end));
        let (mut live, mut engine) = (0, 0);
        splices
            .into_iter()
            .map(|(start, end, was)| {
                let from = engine + start.saturating_sub(live);
                (live, engine) = (end, from + was.len());
                (start, end, from, engine)
            })
            .collect()
    }

    /// Notes which of the live words in and beside an edit are shown. A
    /// word already under a fix is skipped: its mask may be the edit's own.
    pub(super) fn record_shown(&mut self, rewritten: impl Iterator<Item = usize>) {
        let runs = self.engine_runs();
        for i in rewritten {
            if let (false, words) = engine_words(&runs, i) {
                if self.is_hidden(i) {
                    self.shown.remove(&words.start);
                } else {
                    self.shown.insert(words.start);
                }
            }
        }
    }

    /// Keeps hidden what a person hides now. Which engine word a rewritten one
    /// stands for is unknown, so all of its fix's stay hidden.
    pub(super) fn forget_shown(&mut self, hidden: &[usize]) {
        let runs = self.engine_runs();
        for &i in hidden {
            for word in engine_words(&runs, i).1 {
                self.shown.remove(&word);
            }
        }
    }

    /// Shows again the restored words that only an edit's mask had covered.
    pub(super) fn drop_spread_hidden(&mut self) {
        let runs = self.engine_runs();
        for hl in &mut self.highlights {
            hl.hidden.retain(|&i| {
                let (fixed, words) = engine_words(&runs, i);
                fixed || !self.shown.contains(&words.start)
            });
        }
    }

    /// Notes the engine's words under each quote not yet noted, while the fixes
    /// still say where those are.
    pub(super) fn record_quoted(&mut self) {
        let runs = self.engine_runs();
        for hl in &self.highlights {
            if hl.id.is_empty() || self.quoted.contains_key(&hl.id) {
                continue;
            }
            // A deletion just before the quote is outside it, and so is one just
            // after, hence the two different comparisons.
            let first = match runs.iter().rfind(|r| r.1 <= hl.first || r.0 <= hl.first) {
                Some(&(_, end, _, to)) if end <= hl.first => to + hl.first - end,
                Some(&(_, _, from, _)) => from,
                None => hl.first,
            };
            let after = hl.last + 1;
            let after = match runs.iter().rfind(|r| r.0 < after) {
                Some(&(_, end, _, to)) if end <= after => to + after - end,
                Some(&(_, _, _, to)) => to,
                None => after,
            };
            if first < after {
                self.quoted.insert(hl.id.clone(), (first, after - 1));
            }
        }
    }

    /// Puts each quote back on its own engine words once no fix left touches
    /// them. While one does, the fix's words stay with the quote as they are.
    pub(super) fn restore_quoted(&mut self) {
        let runs = self.engine_runs();
        for hl in &mut self.highlights {
            let Some(&(first, last)) = self.quoted.get(&hl.id) else {
                continue;
            };
            let touched = runs.iter().any(|&(_, _, from, to)| {
                if from == to {
                    // Added words, which may have joined the quote at an edge.
                    first <= from && from <= last + 1
                } else {
                    from <= last && first < to
                }
            });
            if touched {
                continue;
            }
            let before = runs.iter().rfind(|r| r.3 <= first);
            let live = before.map_or(first, |&(_, end, _, to)| end + first - to);
            let bounds = (live, live + last - first);
            if bounds.1 < self.words.len() && bounds != (hl.first, hl.last) {
                (hl.first, hl.last) = bounds;
                hl.checked = false;
                hl.heard = false;
            }
        }
    }

    /// Deletions that share a slot restore their words in list order, so the
    /// ones about to meet because `start..end` is going are put in text order.
    fn order_meeting_deletions(&mut self, start: usize, end: usize) {
        let (places, mut meeting): (Vec<usize>, Vec<Fix>) = self
            .fixes
            .iter()
            .enumerate()
            .filter(|(_, fx)| deletion_slot(fx).is_some_and(|at| (start..=end).contains(&at)))
            .map(|(index, fx)| (index, fx.clone()))
            .unzip();
        meeting.sort_by_key(deletion_slot);
        for (place, fix) in places.into_iter().zip(meeting) {
            self.fixes[place] = fix;
        }
    }

    pub(super) fn shift_after_splice(
        &mut self,
        start: usize,
        old_len: usize,
        new_len: usize,
        line_first: usize,
        line_last: usize,
        undo_ctx: Option<(usize, bool)>,
    ) {
        let is_undo = undo_ctx.is_some();
        let old_end = start + old_len;
        let delta = new_len as isize - old_len as isize;
        let shift = |idx: usize| (idx as isize + delta).max(0) as usize;
        let new_words_len = self.words.len();

        if old_len > 0 && new_len == 0 {
            self.order_meeting_deletions(start, old_end);
        }

        for hl in &mut self.highlights {
            let hl_in_line = hl.first >= line_first && hl.last <= line_last;
            let edge_insert = !is_undo
                && old_len == 0
                && new_len > 0
                && hl_in_line
                && start >= line_first
                && start <= line_last + 1
                && (hl.first == start || hl.last + 1 == start);
            let touches = if old_len > 0 {
                hl.first < old_end && hl.last >= start
            } else if is_undo {
                hl.first < start && start <= hl.last
            } else {
                (hl.first < start && start <= hl.last) || edge_insert
            };
            if touches {
                hl.checked = false;
                hl.heard = false;
            }

            if new_words_len == 0 {
                hl.first = 0;
                hl.last = 0;
            } else if hl.first >= old_end {
                if old_len == 0 && edge_insert && hl.first == start {
                    // Keep hl.first at `start` so the prepended words join the quote.
                } else {
                    hl.first = shift(hl.first);
                }
            } else if hl.first >= start {
                hl.first = start.min(new_words_len - 1);
            }

            if new_words_len == 0 {
                hl.last = 0;
            } else if hl.last >= old_end || (old_len == 0 && edge_insert && hl.last + 1 == start) {
                hl.last = shift(hl.last);
            } else if hl.last >= start {
                hl.last = if new_len > 0 {
                    (start + new_len - 1).min(new_words_len - 1)
                } else {
                    start.saturating_sub(1).min(new_words_len - 1)
                };
            }
            if hl.first > hl.last && new_words_len > 0 {
                hl.first = hl.last;
            }

            let mut had_hidden_inside = false;
            let mut new_hidden = Vec::with_capacity(hl.hidden.len());
            for idx in hl.hidden.drain(..) {
                if idx < start {
                    new_hidden.push(idx);
                } else if idx >= old_end {
                    new_hidden.push(shift(idx));
                } else {
                    had_hidden_inside = true;
                }
            }
            if had_hidden_inside && new_len > 0 {
                new_hidden.extend(start..(start + new_len));
            }
            new_hidden.sort_unstable();
            new_hidden.dedup();
            hl.hidden = new_hidden;
        }

        if let Some(lw) = self.last_word {
            self.last_word = if new_words_len == 0 {
                None
            } else if lw >= old_end {
                Some(shift(lw).min(new_words_len - 1))
            } else if lw >= start {
                Some(start.min(new_words_len - 1))
            } else {
                Some(lw)
            };
        }

        for pm in &mut self.pending_moments {
            if new_words_len == 0 {
                pm.first = 0;
                pm.last = 0;
                continue;
            }
            if pm.first >= old_end {
                pm.first = shift(pm.first).min(new_words_len - 1);
            } else if pm.first >= start {
                pm.first = start.min(new_words_len - 1);
            }
            if pm.last >= old_end {
                pm.last = shift(pm.last).min(new_words_len - 1);
            } else if pm.last >= start {
                pm.last = if new_len > 0 {
                    (start + new_len - 1).min(new_words_len - 1)
                } else {
                    start.saturating_sub(1).min(new_words_len - 1)
                };
            }
            if pm.first > pm.last {
                pm.first = pm.last;
            }
        }

        for (i, existing) in self.fixes.iter_mut().enumerate() {
            let (live_start, live_end, orig_len) = {
                let (s, e, orig) = fix_splice(existing);
                (s, e, orig.len())
            };
            let is_zero_width = live_start == live_end;
            let snap_offset = orig_len as isize - live_end.saturating_sub(live_start) as isize;
            let (same_slot_older, same_slot_newer) = match undo_ctx {
                Some((undone_idx, true))
                    if is_zero_width && old_len == 0 && new_len > 0 && live_start == start =>
                {
                    let orig_idx = if i < undone_idx { i } else { i + 1 };
                    (orig_idx < undone_idx, orig_idx > undone_idx)
                }
                _ => (false, false),
            };
            let (snap_start, snap_end) = translate_snapshot_interval(
                live_start,
                live_end,
                orig_len,
                start,
                old_end,
                same_slot_newer,
            );
            let snap_words_len = (new_words_len as isize + snap_offset).max(0) as usize;
            let map_snap_bounds = |f: &mut usize, l: &mut usize| {
                if snap_words_len == 0 {
                    *f = 0;
                    *l = 0;
                    return;
                }
                if *f >= snap_end {
                    *f = shift(*f).min(snap_words_len - 1);
                } else if *f >= snap_start {
                    *f = snap_start.min(snap_words_len - 1);
                }
                if *l >= snap_end {
                    *l = shift(*l).min(snap_words_len - 1);
                } else if *l >= snap_start {
                    *l = if new_len > 0 {
                        (snap_start + new_len - 1).min(snap_words_len - 1)
                    } else {
                        snap_start.saturating_sub(1).min(snap_words_len - 1)
                    };
                }
                if *f > *l {
                    *f = *l;
                }
            };
            let map_snap_hidden = |hidden: &mut Vec<usize>| {
                let mut had_inside = false;
                let mut next = Vec::with_capacity(hidden.len());
                for idx in hidden.drain(..) {
                    if idx < snap_start {
                        next.push(idx);
                    } else if idx >= snap_end {
                        next.push(shift(idx));
                    } else {
                        had_inside = true;
                    }
                }
                if had_inside && new_len > 0 {
                    next.extend(snap_start..(snap_start + new_len));
                }
                next.sort_unstable();
                next.dedup();
                *hidden = next;
            };

            if same_slot_newer {
                existing.was = fix_splice(existing).2.to_vec();
                existing.mode = FixMode::DeleteAt;
                existing.first = (start + new_len).min(new_words_len);
                existing.last = existing.first;
            } else if same_slot_older {
                // Older sibling at the same deletion slot belongs before the
                // words just restored, so its slot stays put.
            } else if (existing.mode == FixMode::DeleteAfterAnchor
                || existing.mode == FixMode::DeleteBeforeAnchor)
                && old_len > 0
                && existing.first >= start
                && existing.first < old_end
            {
                // Anchor word disappeared or was replaced (e.g. an insertion or
                // multi-word replacement was undone before this deletion); convert
                // to DeleteAt so Undo restores to the exact slot.
                let was_after = existing.mode == FixMode::DeleteAfterAnchor;
                existing.was = match existing.mode {
                    FixMode::DeleteAfterAnchor => existing.was.iter().skip(1).cloned().collect(),
                    FixMode::DeleteBeforeAnchor => existing
                        .was
                        .iter()
                        .take(existing.was.len().saturating_sub(1))
                        .cloned()
                        .collect(),
                    _ => existing.was.clone(),
                };
                existing.mode = FixMode::DeleteAt;
                let slot = if was_after { start + new_len } else { start };
                existing.first = slot.min(new_words_len);
                existing.last = existing.first;
            } else if existing.first >= old_end {
                existing.first = shift(existing.first);
                existing.last = shift(existing.last);
            }
            for saved in &mut existing.saved_highlights {
                map_snap_bounds(&mut saved.first, &mut saved.last);
                map_snap_hidden(&mut saved.hidden);
            }
            for (_, rem) in &mut existing.removed_highlights {
                map_snap_bounds(&mut rem.first, &mut rem.last);
                map_snap_hidden(&mut rem.hidden);
            }
            for pm in &mut existing.removed_pending {
                map_snap_bounds(&mut pm.first, &mut pm.last);
            }
            if new_len == 0
                && old_len > 0
                && existing.mode == FixMode::Replace
                && existing.was.is_empty()
            {
                existing
                    .saved_pending
                    .retain(|pm| !(pm.first >= snap_start && pm.last < snap_end));
            }
            for pm in &mut existing.saved_pending {
                map_snap_bounds(&mut pm.first, &mut pm.last);
            }
        }
    }
}

/// Keeps a quote whose live words are going, if a deletion still holds words of
/// its own, so that undoing the deletion brings it back. Call before the splice
/// that takes those words away: it moves the held bounds along with the fix's
/// other snapshots, which count as if that fix were undone.
pub(super) fn hold_with_deletion(fixes: &mut [Fix], at: usize, hl: Highlight) {
    for fx in fixes {
        if let Some(saved) = fx.saved_highlights.iter().find(|s| s.id == hl.id) {
            let hl = held(hl, saved);
            fx.removed_highlights.push((at, hl));
            return;
        }
    }
}

/// `hl` as a deletion holds it: on the words it had before that deletion, and
/// to be heard again.
pub(super) fn held(mut hl: Highlight, saved: &SavedHighlightSpan) -> Highlight {
    (hl.first, hl.last) = (saved.first, saved.last);
    hl.hidden.clone_from(&saved.hidden);
    hl.checked = false;
    hl.heard = false;
    hl
}

pub(super) fn fix_splice(fx: &Fix) -> (usize, usize, &[Word]) {
    match fx.mode {
        FixMode::DeleteAfterAnchor => (fx.first + 1, fx.first + 1, fx.was.get(1..).unwrap_or(&[])),
        FixMode::DeleteBeforeAnchor => (
            fx.first,
            fx.first,
            &fx.was[..fx.was.len().saturating_sub(1)],
        ),
        FixMode::Replace | FixMode::DeleteAt => (fx.first, fix_end_exclusive(fx), &fx.was),
    }
}

/// The place among the live words where a fix that only removed words puts
/// them back.
pub(super) fn deletion_slot(fx: &Fix) -> Option<usize> {
    let (start, end, _) = fix_splice(fx);
    (start == end).then_some(start)
}

/// Whether live word `i` is under one of `Review::engine_runs`, and the engine
/// words it stands for: its fix's, or else its own.
fn engine_words(runs: &[(usize, usize, usize, usize)], i: usize) -> (bool, Range<usize>) {
    if let Some(&(_, _, from, to)) = runs.iter().find(|r| r.0 <= i && i < r.1) {
        return (true, from..to);
    }
    let word = runs
        .iter()
        .rfind(|r| r.1 <= i)
        .map_or(i, |&(_, end, _, to)| to + i - end);
    (false, word..word + 1)
}

/// Translates an edit interval from live coordinates into a fix's restored
/// snapshot coordinates, preserving an explicit same-slot exception for newer
/// zero-width deletion siblings.
pub(super) fn translate_snapshot_interval(
    live_start: usize,
    live_end: usize,
    orig_len: usize,
    other_start: usize,
    other_end: usize,
    is_same_slot_newer: bool,
) -> (usize, usize) {
    let offset = orig_len as isize - live_end.saturating_sub(live_start) as isize;
    if !is_same_slot_newer && other_start >= live_end {
        (
            (other_start as isize + offset).max(0) as usize,
            (other_end as isize + offset).max(0) as usize,
        )
    } else {
        (other_start, other_end)
    }
}

pub(super) fn reconstruct_from_tagged_splices(
    words: &[Word],
    splices: &[(usize, usize, usize, &[Word])],
    abs_old_start: usize,
    abs_old_end: usize,
) -> (Vec<Word>, usize, usize) {
    let mut min_first = abs_old_start;
    let mut max_end = abs_old_end;
    for (_, s, e, _) in splices {
        min_first = min_first.min(*s);
        max_end = max_end.max(*e);
    }
    let mut orig = words[min_first..max_end].to_vec();
    for (_, s, e, restored) in splices {
        let rel_end = (e - min_first).min(orig.len());
        let rel_start = (s - min_first).min(rel_end);
        orig.splice(rel_start..rel_end, restored.iter().cloned());
    }
    (orig, min_first, max_end)
}

pub(super) fn carry_rebased_snapshots(
    old_fx: Fix,
    others: &[(usize, usize, usize)],
    carried_saved: &mut Vec<SavedHighlightSpan>,
    carried_removed: &mut Vec<(usize, Highlight)>,
    carried_pending: &mut Vec<PendingMoment>,
    carried_saved_pending: &mut Vec<PendingMoment>,
) {
    for mut s in old_fx.saved_highlights {
        if let Some((mf, ml, mh)) = map_span_through_components(s.first, s.last, &s.hidden, others)
        {
            s.first = mf;
            s.last = ml;
            s.hidden = mh;
            carried_saved.push(s);
        }
    }
    for (at, mut hl) in old_fx.removed_highlights {
        if let Some((mf, ml, mh)) =
            map_span_through_components(hl.first, hl.last, &hl.hidden, others)
        {
            hl.first = mf;
            hl.last = ml;
            hl.hidden = mh;
            carried_removed.push((at, hl));
        }
    }
    for mut pm in old_fx.removed_pending {
        if let Some((mf, ml, _)) = map_span_through_components(pm.first, pm.last, &[], others) {
            pm.first = mf;
            pm.last = ml;
            carried_pending.push(pm);
        }
    }
    for mut pm in old_fx.saved_pending {
        if let Some((mf, ml, _)) = map_span_through_components(pm.first, pm.last, &[], others) {
            pm.first = mf;
            pm.last = ml;
            carried_saved_pending.push(pm);
        }
    }
}

pub(super) fn map_span_through_components(
    first: usize,
    last: usize,
    hidden: &[usize],
    components: &[(usize, usize, usize)],
) -> Option<(usize, usize, Vec<usize>)> {
    let mut cur_first = first;
    let mut cur_last = last;
    let mut cur_hidden = hidden.to_vec();
    for &(span_start, span_end, orig_len) in components {
        let (nf, nl, nh) = map_span_to_original(
            cur_first,
            cur_last,
            &cur_hidden,
            span_start,
            span_end,
            orig_len,
        )?;
        cur_first = nf;
        cur_last = nl;
        cur_hidden = nh;
    }
    Some((cur_first, cur_last, cur_hidden))
}

fn map_span_to_original(
    first: usize,
    last: usize,
    hidden: &[usize],
    span_start: usize,
    span_end: usize,
    orig_len: usize,
) -> Option<(usize, usize, Vec<usize>)> {
    if orig_len == 0 && first >= span_start && last < span_end {
        return None;
    }
    let orig_end = span_start + orig_len;
    let span_len = span_end.saturating_sub(span_start);
    let delta = orig_len as isize - span_len as isize;
    let had_hidden_in_span = hidden.iter().any(|&h| h >= span_start && h < span_end);
    let mut mapped_hidden: Vec<usize> = hidden
        .iter()
        .filter(|&&h| h < span_start || h >= span_end)
        .map(|&h| {
            if h >= span_end {
                (h as isize + delta).max(0) as usize
            } else {
                h
            }
        })
        .collect();
    if had_hidden_in_span && orig_len > 0 {
        mapped_hidden.extend(span_start..orig_end);
    }
    mapped_hidden.sort_unstable();
    mapped_hidden.dedup();
    let mapped_first = if first >= span_start && first < span_end {
        span_start
    } else if first >= span_end {
        (first as isize + delta).max(0) as usize
    } else {
        first
    };
    let mapped_last = if last >= span_start && last < span_end {
        orig_end.saturating_sub(1).max(mapped_first)
    } else if last >= span_end {
        (last as isize + delta).max(mapped_first as isize) as usize
    } else {
        last.max(mapped_first)
    };
    Some((mapped_first, mapped_last, mapped_hidden))
}

fn fix_end_exclusive(fx: &Fix) -> usize {
    if fx.mode == FixMode::DeleteAt {
        fx.first
    } else {
        fx.last + 1
    }
}

pub(super) fn merge_highlight_fragment(
    target: &mut Highlight,
    first: usize,
    last: usize,
    hidden: &[usize],
) {
    target.first = target.first.min(first);
    target.last = target.last.max(last);
    // Merge restored masks with any newer masks added after deletion
    // so Undo never exposes a newly hidden word.
    target.hidden.extend(hidden.iter().copied());
    target.hidden.sort_unstable();
    target.hidden.dedup();
    target.checked = false;
    target.heard = false;
}

pub(super) fn is_temp_marker_span(
    pm: &PendingMoment,
    first: usize,
    last: usize,
    was: &[Word],
    words: &[Word],
) -> bool {
    if pm.first < first || pm.last > last {
        return false;
    }
    if was.is_empty() {
        return true;
    }
    pm.score == Some(0.0)
        || words[first..=last]
            .iter()
            .any(|w| crate::marks::is_inaudible_word(&w.text))
}

pub(super) fn is_temp_marker_moment(pm: &PendingMoment, fix: &Fix, words: &[Word]) -> bool {
    if fix.mode != FixMode::Replace {
        return false;
    }
    is_temp_marker_span(pm, fix.first, fix.last, &fix.was, words)
}

pub(super) fn same_turn(words: &[Word], a: usize, b: usize) -> bool {
    let (lo, hi) = (a.min(b), a.max(b));
    if hi >= words.len() {
        return false;
    }
    words[lo..=hi].windows(2).all(|pair| {
        pair[0].speaker == pair[1].speaker
            && (pair[0].speaker.is_some() || pair[0].segment == pair[1].segment)
    })
}

pub(super) fn merge_pending_fragment(
    moments: &mut Vec<PendingMoment>,
    incoming: &PendingMoment,
    words: &[Word],
) {
    if let Some(existing) = moments.iter_mut().find(|pm| {
        pm.source == incoming.source
            && same_turn(
                words,
                pm.first.min(incoming.first),
                pm.last.max(incoming.last),
            )
            && (pm.time_ms == incoming.time_ms
                || (pm.last.saturating_add(1) >= incoming.first
                    && incoming.last.saturating_add(1) >= pm.first))
    }) {
        existing.first = existing.first.min(incoming.first);
        existing.last = existing.last.max(incoming.last);
        existing.time_ms = existing.time_ms.min(incoming.time_ms);
        existing.score = match (existing.score, incoming.score) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
    } else {
        moments.push(incoming.clone());
    }
}

pub(super) fn remove_added_index(added: &mut Vec<usize>, removed: usize) {
    added.retain(|&a| a != removed);
    for a in added.iter_mut() {
        if *a > removed {
            *a -= 1;
        }
    }
}

pub(super) fn fix_overlaps(fx: &Fix, start: usize, end: usize) -> bool {
    let fx_end = fix_end_exclusive(fx);
    if start == end {
        fx.first <= start && start <= fx_end
    } else if fx.mode == FixMode::DeleteAt {
        start <= fx.first && fx.first <= end
    } else {
        fx.first < end && fx_end > start
    }
}
