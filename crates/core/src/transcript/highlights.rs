use super::*;

impl Review {
    /// Ensures every highlight has a stable unique ID (replacing blank or
    /// duplicate IDs) and advances `next_highlight_id` with checked arithmetic
    /// so exhausted IDs return an error instead of looping forever.
    pub fn ensure_highlight_ids(&mut self) -> Result<()> {
        let mut max_num = self.next_highlight_id.saturating_sub(1);
        for hl in &self.highlights {
            if let Some(num) = hl.id.strip_prefix("q-").and_then(|s| s.parse::<u64>().ok()) {
                max_num = max_num.max(num);
            }
        }
        let mut seen = std::collections::BTreeSet::new();
        for hl in &mut self.highlights {
            let trimmed = hl.id.trim();
            if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
                let mut candidate = loop {
                    max_num = max_num
                        .checked_add(1)
                        .ok_or_else(|| Error::Invalid("highlight ID counter exhausted".into()))?;
                    let id = format!("q-{max_num}");
                    if !seen.contains(&id) {
                        break id;
                    }
                };
                seen.insert(candidate.clone());
                std::mem::swap(&mut hl.id, &mut candidate);
            }
        }
        self.next_highlight_id = max_num.saturating_add(1);
        Ok(())
    }

    fn alloc_highlight_id(&mut self) -> Result<String> {
        self.ensure_highlight_ids()?;
        let next = self
            .next_highlight_id
            .checked_add(1)
            .ok_or_else(|| Error::Invalid("highlight ID counter exhausted".into()))?;
        let id = format!("q-{}", self.next_highlight_id);
        self.next_highlight_id = next;
        Ok(id)
    }

    pub fn highlight_by_id(&self, id: &str) -> Option<(usize, &Highlight)> {
        if id.is_empty() {
            return None;
        }
        self.highlights.iter().enumerate().find(|(_, h)| h.id == id)
    }

    pub fn highlight_by_id_mut(&mut self, id: &str) -> Option<(usize, &mut Highlight)> {
        if id.is_empty() {
            return None;
        }
        self.highlights
            .iter_mut()
            .enumerate()
            .find(|(_, h)| h.id == id)
    }

    /// Returns a cloned word list with every hidden word index rendered as `[name]`.
    pub fn masked_words(&self) -> Vec<Word> {
        let mut out = self.words.clone();
        for idx in self.hidden_indexes() {
            if let Some(word) = out.get_mut(idx) {
                word.text = MASKED_NAME.to_string();
            }
        }
        out
    }

    fn hidden_indexes(&self) -> impl Iterator<Item = usize> + '_ {
        self.highlights
            .iter()
            .flat_map(|h| &h.hidden)
            .chain(&self.names.words)
            .copied()
    }

    pub(crate) fn is_hidden(&self, index: usize) -> bool {
        self.names.words.contains(&index)
            || self.highlights.iter().any(|h| h.hidden.contains(&index))
    }

    /// When every hidden word sounds in the recording, once each. A deleted one
    /// is still heard there, and is found among the words its fix kept.
    pub(crate) fn hidden_times(&self) -> Vec<(u64, u64)> {
        let time = |w: &Word| (w.start_ms, w.end_ms);
        let mut times: Vec<(u64, u64)> = self
            .highlights
            .iter()
            .flat_map(|h| &h.hidden)
            .filter_map(|&i| self.words.get(i))
            .map(time)
            .collect();
        for fix in &self.fixes {
            // A snapshot counts words as they stood before its fix.
            times.extend(
                fix.saved_highlights
                    .iter()
                    .map(|s| &s.hidden)
                    .chain(fix.removed_highlights.iter().map(|(_, h)| &h.hidden))
                    .flatten()
                    .filter_map(|&i| fix.was.get(i.checked_sub(fix.first)?))
                    .map(time),
            );
        }
        times.extend(&self.names.times);
        times.sort_unstable();
        times.dedup();
        times
    }

    /// Hides `index` with the quote whose hidden name stands nearest: a word
    /// added beside a name may be the rest of it.
    pub(crate) fn hide_beside(&mut self, index: usize) {
        if self.is_hidden(index) {
            return;
        }
        let nearest = self
            .highlights
            .iter_mut()
            .filter(|h| !h.hidden.is_empty())
            .min_by_key(|h| h.hidden.iter().map(|&i| i.abs_diff(index)).min());
        if let Some(quote) = nearest {
            quote.hidden.push(index);
            quote.hidden.sort_unstable();
            self.forget_shown(&[index]);
        }
    }

    /// The engine's words for `fix` as they may be shown or saved. Where the
    /// edit touched a hidden name, what stood there stays hidden.
    pub fn first_words(&self, fix: &Fix) -> String {
        if fix.was.is_empty() {
            return String::new();
        }
        // A deletion folded into a later edit can leave the lengths equal, with
        // the name no longer at any position of its own.
        let deleted_name = fix.saved_highlights.iter().any(|s| !s.hidden.is_empty())
            || fix
                .removed_highlights
                .iter()
                .any(|(_, h)| !h.hidden.is_empty());
        if deleted_name
            || (fix.mode != FixMode::Replace && fix.was.iter().any(|w| self.names.heard(w)))
        {
            return MASKED_NAME.to_string();
        }
        if fix.mode == FixMode::Replace && fix.was.len() == fix.last - fix.first + 1 {
            let words: Vec<&str> = fix
                .was
                .iter()
                .zip(fix.first..)
                .map(|(w, i)| {
                    if self.is_hidden(i) || self.names.heard(w) {
                        MASKED_NAME
                    } else {
                        &w.text
                    }
                })
                .collect();
            return words.join(" ");
        }
        if (fix.first..=fix.last).any(|i| self.is_hidden(i))
            || fix.was.iter().any(|w| self.names.heard(w))
        {
            MASKED_NAME.to_string()
        } else {
            join(&fix.was)
        }
    }

    /// Returns a masked view of `first..=last` without changing stored words.
    pub fn masked_slice(&self, first: usize, last: usize) -> Result<Vec<Word>> {
        self.check_range(first, last)?;
        let mut out = self.words[first..=last].to_vec();
        for idx in self.hidden_indexes() {
            if idx >= first && idx <= last {
                out[idx - first].text = MASKED_NAME.to_string();
            }
        }
        Ok(out)
    }

    pub fn assign_speaker(&mut self, first: usize, last: usize, label: Option<&str>) -> Result<()> {
        self.check_range(first, last)?;
        for word in &mut self.words[first..=last] {
            word.speaker = label.map(str::to_string);
            word.speaker_source = label.map(|_| SpeakerSource::Chosen);
            word.speaker_unsure = false;
        }
        Ok(())
    }

    fn boundary(&self, turn: usize) -> Result<[(String, usize, usize); 2]> {
        let turns = self.turns();
        let side = |index: usize| {
            let turn = turns.get(index)?;
            Some((turn.speaker?.to_string(), turn.first, turn.words.len()))
        };
        match (side(turn), side(turn + 1)) {
            (Some(a), Some(b)) => Ok([a, b]),
            _ => Err(Error::Invalid(
                "both turns at a speaker change need speakers".into(),
            )),
        }
    }

    pub fn move_to_next(&mut self, turn: usize, count: usize) -> Result<()> {
        let [(_, first, len), (next, ..)] = self.boundary(turn)?;
        if count == 0 || count > len {
            return Err(Error::Invalid(
                "that turn does not have so many words".into(),
            ));
        }
        self.assign_speaker(first + len - count, first + len - 1, Some(&next))
    }

    pub fn move_to_previous(&mut self, turn: usize, count: usize) -> Result<()> {
        let [(previous, ..), (_, first, len)] = self.boundary(turn)?;
        if count == 0 || count > len {
            return Err(Error::Invalid(
                "that turn does not have so many words".into(),
            ));
        }
        self.assign_speaker(first, first + count - 1, Some(&previous))
    }

    /// The moment the speaker changes after turn `turn`, for replay. `None`
    /// unless both turns have speakers.
    pub fn boundary_ms(&self, turn: usize) -> Option<u64> {
        let [(_, first, len), (_, next, _)] = self.boundary(turn).ok()?;
        let end_ms = self.words[first + len - 1].end_ms;
        Some(u64::midpoint(end_ms, self.words[next].start_ms))
    }

    /// Returns the highlight's index. It starts unchecked, unless its words are
    /// already heard and settled and their speaker is known.
    pub fn add_highlight(&mut self, first: usize, last: usize) -> Result<usize> {
        self.check_range(first, last)?;
        let id = self.alloc_highlight_id()?;
        // Quoting a passage already confirmed needs no second answer.
        let heard = self.is_heard(first, last);
        // A locked quote says who spoke, so an unnamed one waits to be asked.
        let spoken = self.words[first..=last].iter().all(|w| w.speaker.is_some());
        let checked = heard && spoken && self.is_settled(first, last);
        self.highlights.push(Highlight {
            id,
            first,
            last,
            checked,
            labels: Vec::new(),
            note: String::new(),
            heard,
            hidden: Vec::new(),
        });
        Ok(self.highlights.len() - 1)
    }

    /// Locking needs a replay that reached the end. Unlocking also takes back the
    /// check, or the passage would stay settled with its quote open.
    pub fn set_checked(&mut self, highlight: usize, checked: bool) -> Result<()> {
        let (first, last) = self
            .highlights
            .get(highlight)
            .map(|h| (h.first, h.last))
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
        if checked && !self.is_heard(first, last) {
            return Err(Error::Invalid("Listen to the end first".into()));
        }
        if !checked {
            self.remove_checks(first, last);
        }
        self.highlights[highlight].checked = checked;
        Ok(())
    }

    /// Records a finished replay of one quote's words.
    pub fn set_heard(&mut self, highlight: usize) -> Result<()> {
        let (first, last) = self
            .highlights
            .get(highlight)
            .map(|h| (h.first, h.last))
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
        self.mark_heard(first, last)
    }

    pub fn set_note(&mut self, highlight: usize, note: &str) -> Result<()> {
        self.highlights
            .get_mut(highlight)
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?
            .note = note.to_string();
        Ok(())
    }

    pub fn set_hidden(&mut self, highlight: usize, mut hidden: Vec<usize>) -> Result<()> {
        if highlight >= self.highlights.len() {
            return Err(Error::Invalid("no such highlight".into()));
        }
        if hidden.iter().any(|&idx| idx >= self.words.len()) {
            return Err(Error::Invalid(
                "a hidden word index is outside the transcript".into(),
            ));
        }
        hidden.sort_unstable();
        hidden.dedup();
        let added: Vec<usize> = hidden
            .iter()
            .copied()
            .filter(|i| !self.highlights[highlight].hidden.contains(i))
            .collect();
        self.forget_shown(&added);
        self.highlights[highlight].hidden = hidden;
        Ok(())
    }

    /// Hides `word` under the quote at `highlight`, or shows it again. Showing
    /// clears it from every quote, since any one of them would keep it masked.
    pub fn toggle_hidden(&mut self, highlight: usize, word: usize) -> Result<()> {
        if self.is_hidden(word) {
            for quote in &mut self.highlights {
                quote.hidden.retain(|&i| i != word);
            }
            return Ok(());
        }
        let quote = self
            .highlights
            .get(highlight)
            .ok_or_else(|| Error::Invalid("no such highlight".into()))?;
        if !(quote.first..=quote.last).contains(&word) {
            return Err(Error::Invalid("that word is not in this quote".into()));
        }
        let mut hidden = quote.hidden.clone();
        hidden.push(word);
        self.set_hidden(highlight, hidden)
    }

    pub fn set_last_word(&mut self, word_index: Option<usize>) -> Result<()> {
        if let Some(idx) = word_index
            && idx >= self.words.len()
        {
            return Err(Error::Invalid(
                "the resume position is outside the transcript".into(),
            ));
        }
        self.last_word = word_index;
        Ok(())
    }

    /// Removes a highlight and returns it so Undo can put it back.
    pub fn remove_highlight(&mut self, highlight: usize) -> Result<Highlight> {
        if highlight >= self.highlights.len() {
            return Err(Error::Invalid("no such highlight".into()));
        }
        Ok(self.highlights.remove(highlight))
    }

    /// Puts a removed highlight back at `index` (or at the end if shorter).
    pub fn restore_highlight(&mut self, index: usize, mut highlight: Highlight) -> Result<()> {
        self.check_range(highlight.first, highlight.last)?;
        if highlight.hidden.iter().any(|&i| i >= self.words.len()) {
            return Err(Error::Invalid(
                "a hidden word index is outside the transcript".into(),
            ));
        }
        if highlight.id.trim().is_empty() {
            highlight.id = self.alloc_highlight_id()?;
        } else if self.highlights.iter().any(|h| h.id == highlight.id) {
            return Err(Error::Invalid(
                "that quote ID is already in the transcript".into(),
            ));
        } else if let Some(num) = highlight
            .id
            .strip_prefix("q-")
            .and_then(|s| s.parse::<u64>().ok())
        {
            self.next_highlight_id = self.next_highlight_id.max(num.saturating_add(1));
        }
        self.forget_shown(&highlight.hidden);
        let at = index.min(self.highlights.len());
        self.highlights.insert(at, highlight);
        Ok(())
    }

    pub(crate) fn highlighted(&self, highlight: &Highlight) -> Result<&[Word]> {
        self.check_range(highlight.first, highlight.last)?;
        Ok(&self.words[highlight.first..=highlight.last])
    }
}
