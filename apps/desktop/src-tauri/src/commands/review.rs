use super::*;

/// The folder of one interview, refused when it is not inside the jobs folder.
pub fn job_dir(state: &AppState, job_id: &str) -> Result<PathBuf, Plain> {
    resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, job_id)
}

pub(super) fn job_detail(
    state: &AppState,
    jobs_root: &Path,
    job_id: &str,
) -> Result<JobDetailDto, Plain> {
    build_job_detail_with_words(jobs_root, job_id, &current_my_words(state))
}

#[cfg(test)]
pub(super) fn build_job_detail(jobs_root: &Path, job_id: &str) -> Result<JobDetailDto, Plain> {
    build_job_detail_with_words(jobs_root, job_id, &[])
}

fn build_job_detail_with_words(
    jobs_root: &Path,
    job_id: &str,
    my_words: &[MyWordEntry],
) -> Result<JobDetailDto, Plain> {
    detail_with_review(jobs_root, job_id, my_words, None)
}

pub(super) fn detail_with_review(
    jobs_root: &Path,
    job_id: &str,
    my_words: &[MyWordEntry],
    saved: Option<&Review>,
) -> Result<JobDetailDto, Plain> {
    let dir = resolve_job_dir(jobs_root, job_id)?;
    let manifest = Manifest::load(&dir).map_err(Plain::from)?;
    let audio_path = audio_path(&dir);
    let has_audio = audio_path.is_file();
    let duration_ms = has_audio
        .then(|| wav_len(&audio_path).ok().map(samples_to_ms))
        .flatten()
        .unwrap_or(0);
    let has_raw_transcript = dir.join(RAW_FILE).is_file();
    let marks = load_marks(&dir).map_err(Plain::from)?;
    let mut detail = JobDetailDto {
        job_id: job_id.into(),
        interview_id: manifest.interview_id,
        display_name: manifest.display_name,
        duration_ms,
        has_audio,
        has_raw_transcript,
        marks,
        participant_codes: manifest.participant_codes,
        last_export_format: manifest.last_export_format,
        second_listen: talaris_core::second_listen::load_second_listen(&dir)
            .ok()
            .flatten(),
        ..Default::default()
    };
    if has_raw_transcript {
        let loaded;
        let review = if let Some(saved) = saved {
            saved
        } else {
            loaded = Review::load(&dir).map_err(Plain::from)?;
            &loaded
        };
        let masked = review.masked_words();
        detail.fill_words(review, my_words, &masked);
        detail.fill_checks(review);
        detail.fill_passages(review, &masked)?;
    } else {
        // WHY: A passage that cannot be read must not keep the interview from opening; the
        // transcription reads the same files and reports it.
        detail.early_text = early_text(&dir).ok().flatten();
    }
    Ok(detail)
}

fn early_text(dir: &Path) -> talaris_core::Result<Option<EarlyTextDto>> {
    let partial = talaris_core::job::partial_transcript(dir)?;
    Ok(partial.map(|(transcript, up_to_ms)| EarlyTextDto {
        up_to_ms,
        passages: talaris_core::transcript::turns(&transcript.words)
            .iter()
            .map(|turn| EarlyPassageDto {
                start_ms: turn.start_ms(),
                text: turn.text(),
            })
            .collect(),
    }))
}
impl JobDetailDto {
    fn fill_words(
        &mut self,
        review: &Review,
        my_words: &[MyWordEntry],
        masked_words: &[talaris_core::transcript::Word],
    ) {
        self.last_word = review.last_word;
        self.word_matches = review.word_matches(my_words);
        self.applied_word_matches = review.applied_word_matches.clone();
        for w in &review.words {
            if let Some(s) = &w.speaker
                && !self.speakers.contains(s)
            {
                self.speakers.push(s.clone());
            }
        }
        let mut hidden_set = HashSet::new();
        for hl in &review.highlights {
            for &wi in &hl.hidden {
                hidden_set.insert(wi);
            }
        }
        let mut fixed_set = HashSet::new();
        for fx in &review.fixes {
            if fx.first <= fx.last && fx.last < review.words.len() {
                for wi in fx.first..=fx.last {
                    fixed_set.insert(wi);
                }
            }
        }

        let swapped = talaris_core::chapter_note::replaced_by_talaris(review);
        for (idx, w) in review.words.iter().enumerate() {
            let unclear = is_inaudible_word(&w.text)
                || w.p.is_some_and(|prob| prob < DEFAULT_UNCLEAR_THRESHOLD);
            self.words.push(WordDto {
                index: idx,
                text: masked_words
                    .get(idx)
                    .map_or_else(|| w.text.clone(), |mw| mw.text.clone()),
                start_ms: w.start_ms,
                end_ms: w.end_ms,
                speaker: w.speaker.clone(),
                p: w.p,
                hidden: hidden_set.contains(&idx),
                unclear,
                fixed: fixed_set.contains(&idx),
                swapped_by_talaris: swapped.contains(&idx),
            });
        }
        for (index, fx) in review.fixes.iter().enumerate() {
            let was_text = review.first_words(fx);
            let now_slice = masked_words.get(fx.first..=fx.last).unwrap_or(&[]);
            let now_text = talaris_core::transcript::join(now_slice);
            self.fixes.push(FixDto {
                index,
                first: fx.first,
                last: fx.last,
                was_text,
                now_text,
                by_talaris: talaris_core::chapter_note::fix_is_talaris_swap(review, &swapped, fx),
                picked: fx.picked,
            });
        }
    }
    fn fill_checks(&mut self, review: &Review) {
        let moments = key_moments(review, &self.marks, DEFAULT_UNCLEAR_THRESHOLD);
        self.resume_word = resume_point(review, &moments, review.last_word).map(|t| match t {
            ResumeTarget::KeyMoment(m) => m.first_word,
            ResumeTarget::LastRead(idx) => idx,
        });
        let turn_spans = talaris_core::transcript::turns(&review.words);
        let mut queue = review.check_queue(&moments);
        if let Some(listen) = &self.second_listen {
            listen.reopen_quotes(review, &mut queue);
        }
        for q in queue {
            let turn_index = turn_spans
                .iter()
                .position(|t| q.first < t.first + t.words.len())
                .unwrap_or(0);
            self.queue.push(QueueDto {
                turn_index,
                first: q.first,
                last: q.last,
                start_ms: q.start_ms,
                end_ms: q.end_ms,
                kind: q.kind,
            });
        }
        let range = |(first, last)| RangeDto { first, last };
        self.checks = review.checked_ranges().into_iter().map(range).collect();
        let unheard = self
            .second_listen
            .as_ref()
            .map(|s| s.unheard_words(review))
            .unwrap_or_default();
        self.heard = review
            .heard_ranges()
            .into_iter()
            .filter(|&(a, b)| !unheard.iter().any(|i| (a..=b).contains(i)))
            .map(range)
            .collect();
        let settled = review.settled_ranges();
        for m in moments {
            let locked = is_covered(&settled, m.first_word, m.last_word);
            self.key_moments.push(KeyMomentDto {
                turn_index: m.turn_index,
                first_word: m.first_word,
                last_word: m.last_word,
                time_ms: m.time_ms,
                source: m.source,
                locked,
            });
        }
    }
    fn fill_passages(
        &mut self,
        review: &Review,
        masked_words: &[talaris_core::transcript::Word],
    ) -> Result<(), Plain> {
        self.speakers_guessed = has_guessed_speakers(review);
        for window in self.second_listen.iter_mut().flat_map(|s| &mut s.windows) {
            if window.status == SecondListenWindowStatus::Done {
                *window = window.shown(review, masked_words);
            }
        }
        for (k, v) in speaker_samples(review) {
            self.speaker_samples.insert(
                k,
                SpeakerSampleDto {
                    start_ms: v.start_ms,
                    end_ms: v.end_ms,
                    text: v.text,
                },
            );
        }
        let turns = talaris_core::transcript::turns(masked_words);
        for (index, turn) in turns.iter().enumerate() {
            let code = turn
                .speaker
                .and_then(|lbl| self.participant_codes.get(lbl).cloned());
            let boundary_ms_after = turns.get(index + 1).and_then(|next| {
                if turn.speaker.is_some() && next.speaker.is_some() {
                    let end_ms = turn.words.last()?.end_ms;
                    let start_ms = next.words.first()?.start_ms;
                    Some(u64::midpoint(end_ms, start_ms))
                } else {
                    None
                }
            });
            self.turns.push(TurnDto {
                index,
                first_word: turn.first,
                last_word: turn.first + turn.words.len().saturating_sub(1),
                speaker: turn.speaker.map(str::to_string),
                participant_code: code,
                start_ms: turn.start_ms(),
                end_ms: turn.end_ms(),
                text: turn.text(),
                boundary_ms_after,
                speaker_unsure: turn_is_unsure(turn),
                speaker_guessed: turn_is_guessed(turn),
            });
        }
        for (index, hl) in review.highlights.iter().enumerate() {
            let slice = masked_words
                .get(hl.first..=hl.last)
                .filter(|s| !s.is_empty())
                .ok_or_else(Plain::general)?;
            let text = talaris_core::transcript::join(slice);
            let speaker = slice.first().and_then(|w| w.speaker.clone());
            let code = speaker
                .as_ref()
                .and_then(|lbl| self.participant_codes.get(lbl).cloned());
            let start = slice.first().map_or(0, |w| w.start_ms);
            let end = slice.last().map_or(0, |w| w.end_ms);
            self.highlights.push(HighlightDto {
                index,
                id: hl.id.clone(),
                first: hl.first,
                last: hl.last,
                checked: hl.checked,
                labels: hl.labels.clone(),
                note: hl.note.clone(),
                heard: hl.heard,
                hidden: hl.hidden.clone(),
                text,
                speaker,
                participant_code: code,
                time_range: format!("{}–{}", export::clock(start), export::clock(end)),
            });
        }
        self.has_locked_labelled_quote = review
            .highlights
            .iter()
            .any(|hl| hl.checked && !hl.labels.is_empty());
        Ok(())
    }
}

pub(crate) fn current_my_words(state: &AppState) -> Vec<MyWordEntry> {
    state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .my_words
        .clone()
}

/// Answers the differences `diffs` of one window, asked on the passage
/// `first..=last`.
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri binds the named fields of the existing review command"
)]
pub fn choose_second_listen(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    window_id: usize,
    diffs: Vec<usize>,
    choice: ListenChoice,
    first: usize,
    last: usize,
) -> Result<JobDetailDto, Plain> {
    use talaris_core::second_listen::{
        SecondListenDecision, hold, load_second_listen, save_second_listen,
    };

    let decision = match choice {
        ListenChoice::First => SecondListenDecision::First,
        ListenChoice::Second => SecondListenDecision::Second,
    };
    let dir = job_dir(&state, &job_id)?;
    let held = hold(&state.second_listen.file);
    let (review, listen) = save_review(&state, &job_id, |review, dir| {
        let mut listen = load_second_listen(dir)
            .map_err(Plain::from)?
            .ok_or_else(|| plain!("Second listen data was not found for this interview."))?;
        listen
            .choose(review, window_id, &diffs, decision, (first, last))
            .map_err(Plain::from)?;
        Ok(listen)
    })?;
    let result = save_second_listen(&dir, &listen);
    drop(held);
    state.refresh_row(&job_id, Some(&review));
    result.map_err(Plain::from)?;
    saved_detail(&state, &app, &job_id, &review)
}

fn quote_detail(
    state: &AppState,
    app: &AppHandle,
    job_id: &str,
    review: &Review,
    listen: talaris_core::Result<()>,
) -> Result<JobDetailDto, Plain> {
    state.refresh_row(job_id, Some(review));
    let mut detail = saved_detail(state, app, job_id, review)?;
    detail.second_listen_warning = listen.err().map(|error| match error {
        talaris_core::Error::Locked => Plain::from(error),
        _ => plain!("The quote change was saved, but Talaris could not update the second listen."),
    });
    Ok(detail)
}

/// Gives a new quote its second listen, first in line. Where none is given at
/// all, nothing is queued.
fn listen_to_quote(
    state: &AppState,
    dir: &Path,
    review: &Review,
    first: usize,
    last: usize,
) -> talaris_core::Result<()> {
    use talaris_core::second_listen::{hold, load_second_listen, save_second_listen};

    let wanted = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .second_listen_enabled
        && !crate::second_listen::heard_by_accurate(dir);
    if !wanted {
        return Ok(());
    }
    let Ok(duration_ms) = wav_len(&audio_path(dir)).map(samples_to_ms) else {
        return Ok(());
    };
    let _held = hold(&state.second_listen.file);
    let mut listen = load_second_listen(dir)?.unwrap_or_default();
    if listen.add_quote(review, first, last, duration_ms) {
        save_second_listen(dir, &listen)?;
    }
    Ok(())
}

/// A quote taken back before its listen started leaves the line.
fn forget_quote_listen(state: &AppState, dir: &Path, review: &Review) -> talaris_core::Result<()> {
    use talaris_core::second_listen::{hold, load_second_listen, save_second_listen};

    let _held = hold(&state.second_listen.file);
    if let Some(mut listen) = load_second_listen(dir)?
        && listen.drop_unquoted(review)
    {
        save_second_listen(dir, &listen)?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn get_job_detail(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<JobDetailDto, Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    state.second_listen.wake(&app, &job_id);
    let my_words = current_my_words(&state);
    build_job_detail_with_words(&j_root, &job_id, &my_words)
}

#[tauri::command]
pub fn apply_word_match(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    entry: String,
) -> Result<JobDetailDto, Plain> {
    edit_detail(&state, &app, &job_id, |review, _| {
        review
            .apply_word_match(first, last, &entry)
            .map_err(Plain::from)?;
        Ok(())
    })
}

#[tauri::command]
pub fn refuse_word_match(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    entry: String,
) -> Result<JobDetailDto, Plain> {
    edit_detail(&state, &app, &job_id, |review, _| {
        review
            .refuse_word_match(first, last, &entry)
            .map_err(Plain::from)?;
        Ok(())
    })
}

#[tauri::command]
pub fn apply_auto_word_matches(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<JobDetailDto, Plain> {
    let my_words = current_my_words(&state);
    let (review, changed) = edit(&state, &job_id, |review, _| {
        review
            .apply_auto_word_matches(&my_words)
            .map_err(Plain::from)
    })?;
    if changed > 0 {
        return saved_detail(&state, &app, &job_id, &review);
    }
    detail_with_review(
        &jobs_root(&state.app_root),
        &job_id,
        &my_words,
        Some(&review),
    )
}

#[tauri::command]
pub fn undo_applied_word_match(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    match_id: String,
) -> Result<JobDetailDto, Plain> {
    edit_detail(&state, &app, &job_id, |review, _| {
        review
            .undo_applied_word_match(&match_id)
            .map_err(Plain::from)?;
        Ok(())
    })
}

#[tauri::command]
pub fn play_word_match(
    state: State<'_, AppState>,
    job_id: String,
    start_ms: u64,
    end_ms: u64,
) -> Result<(), Plain> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let wav = audio_path(&dir);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(Plain::from)?);
    let span = end_ms.saturating_sub(start_ms);
    let pad = 2_000u64.saturating_sub(span) / 2;
    let clip_start = start_ms.saturating_sub(pad.max(400));
    let clip_end = end_ms.saturating_add(pad.max(400)).min(total_ms);
    let pb = playback::play(
        &wav,
        playback::Window {
            start_ms: clip_start,
            end_ms: clip_end,
        },
    )
    .map_err(Plain::from)?;
    let mut slot = state.playback.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(pb);
    Ok(())
}

#[tauri::command]
pub fn assign_speaker(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    label: Option<String>,
) -> Result<JobDetailDto, Plain> {
    edit_detail(&state, &app, &job_id, |review, _| {
        review
            .assign_speaker(first, last, label.as_deref())
            .map_err(Plain::from)?;
        Ok(())
    })
}

#[tauri::command]
pub fn set_participant_code(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    label: String,
    code: String,
) -> Result<JobDetailDto, Plain> {
    edit_manifest(&state, &app, &job_id, |m| {
        if code.trim().is_empty() {
            m.participant_codes.remove(&label);
        } else {
            m.participant_codes.insert(label, code.trim().to_string());
        }
    })
}

#[tauri::command]
pub fn move_words(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    turn: usize,
    direction: WordDirection,
    count: usize,
) -> Result<JobDetailDto, Plain> {
    edit_detail(&state, &app, &job_id, |review, _| {
        match direction {
            WordDirection::Next => review.move_to_next(turn, count),
            WordDirection::Previous => review.move_to_previous(turn, count),
        }
        .map_err(Plain::from)?;
        Ok(())
    })
}

/// A new lock or check says the words match the sound, so the file there now
/// must still hold them, however long ago they were heard.
fn require_sound(review: &Review, job_dir: &Path, first: usize, last: usize) -> Result<(), Plain> {
    let total = wav_len(&audio_path(job_dir))
        .map_err(|_| plain!("The sound for this passage is missing."))?;
    review
        .passage_window(first, last, samples_to_ms(total))
        .map(drop)
        .map_err(Plain::from)
}

/// Quotes `first..=last`. Without the sound file the quote waits unlocked.
pub(super) fn quote_passage(
    review: &mut Review,
    job_dir: &Path,
    first: usize,
    last: usize,
    lock: bool,
) -> Result<(), Plain> {
    let index = review.add_highlight(first, last).map_err(Plain::from)?;
    if lock {
        lock_quote(review, job_dir, index, true)?;
    } else if require_sound(review, job_dir, first, last).is_err() {
        review.highlights[index].checked = false;
    }
    Ok(())
}

pub(super) fn lock_quote(
    review: &mut Review,
    job_dir: &Path,
    index: usize,
    checked: bool,
) -> Result<(), Plain> {
    if checked && let Some(quote) = review.highlights.get(index) {
        require_sound(review, job_dir, quote.first, quote.last)?;
    }
    review.set_checked(index, checked).map_err(Plain::from)
}

/// Checks `first..=last` and locks any quote inside it.
pub(super) fn check_and_lock(
    review: &mut Review,
    job_dir: &Path,
    first: usize,
    last: usize,
) -> Result<(), Plain> {
    require_sound(review, job_dir, first, last)?;
    review.add_check(first, last).map_err(Plain::from)?;
    let inside: Vec<usize> = review
        .highlights
        .iter()
        .enumerate()
        .filter(|(_, h)| !h.checked && h.first >= first && h.last <= last)
        .map(|(i, _)| i)
        .collect();
    for index in inside {
        lock_quote(review, job_dir, index, true)?;
    }
    Ok(())
}

/// The quote last taken out, kept so that its Undo puts back
/// what was really there, lock included, and nothing a caller made up.
pub struct RemovedQuote {
    pub(super) job_id: String,
    highlight: Highlight,
    text: String,
}

fn restore_and_spend<T>(
    removed: &mut Option<RemovedQuote>,
    restore: impl FnOnce(Option<&RemovedQuote>) -> Result<T, Plain>,
) -> Result<T, Plain> {
    let restored = restore(removed.as_ref())?;
    *removed = None;
    Ok(restored)
}

pub(super) fn remove_quote(
    review: &mut Review,
    job_id: &str,
    index: usize,
) -> Result<RemovedQuote, Plain> {
    let highlight = review.remove_highlight(index).map_err(Plain::from)?;
    let text = talaris_core::transcript::join(
        review
            .words
            .get(highlight.first..=highlight.last)
            .unwrap_or_default(),
    );
    Ok(RemovedQuote {
        job_id: job_id.into(),
        highlight,
        text,
    })
}

pub(super) fn restore_quote(
    removed: Option<&RemovedQuote>,
    review: &mut Review,
    job_id: &str,
    index: usize,
    id: &str,
) -> Result<(), Plain> {
    let was = removed
        .filter(|r| r.job_id == job_id && r.highlight.id == id)
        .ok_or_else(|| plain!("That quote was not taken out here."))?;
    let unchanged = review
        .words
        .get(was.highlight.first..=was.highlight.last)
        .is_some_and(|words| talaris_core::transcript::join(words) == was.text);
    if !unchanged {
        return Err(plain!("The words changed since this quote was taken out."));
    }
    review
        .restore_highlight(index, was.highlight.clone())
        .map_err(Plain::from)
}

#[tauri::command]
pub fn add_highlight(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    checked: bool,
) -> Result<JobDetailDto, Plain> {
    let dir = job_dir(&state, &job_id)?;
    let (review, ()) = save_review(&state, &job_id, |r, dir| {
        quote_passage(r, dir, first, last, checked)
    })?;
    let listen = listen_to_quote(&state, &dir, &review, first, last);
    state.second_listen.wake(&app, &job_id);
    quote_detail(&state, &app, &job_id, &review, listen)
}

#[tauri::command]
pub fn set_highlight_checked(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    checked: bool,
) -> Result<JobDetailDto, Plain> {
    edit_detail(&state, &app, &job_id, |review, dir| {
        lock_quote(review, dir, index, checked)?;
        Ok(())
    })
}

#[tauri::command(async)]
pub fn list_input_devices() -> Vec<InputDeviceInfo> {
    core_list_input_devices()
}

#[tauri::command]
pub async fn start_mic_test(app: AppHandle, device_name: Option<String>) -> Result<(), Plain> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (number, replaced) = state.mic_test.begin();
        drop(replaced);
        if state.recording_status().active {
            state.mic_test.refused(number);
            return Err(plain!("Stop the recording before testing the microphone."));
        }
        match MicTest::open(device_name.as_deref()) {
            Ok(test) => drop(state.mic_test.opened(number, Box::new(test))),
            // WHY: A failure nobody waits for any more is not news.
            Err(e) if state.mic_test.refused(number) => return Err(Plain::from(e)),
            Err(_) => {}
        }
        Ok(())
    })
    .await
    .map_err(|_| plain!("The microphone test did not start. Try again."))?
}

/// `None` once the test has ended.
#[tauri::command(async)]
pub fn read_mic_test(state: State<'_, AppState>) -> Option<MicTestResult> {
    let reading = state.mic_test.read();
    if reading.as_ref().is_some_and(|r| r.failure.is_some()) {
        drop(state.mic_test.end());
    }
    reading
}

#[tauri::command(async)]
pub fn stop_mic_test(state: State<'_, AppState>) {
    drop(state.mic_test.end());
}

#[tauri::command]
pub fn rename_job(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    name: String,
) -> Result<JobDetailDto, Plain> {
    let trimmed = name.trim().to_string();
    edit_manifest(&state, &app, &job_id, |m| {
        m.display_name = Some(trimmed);
    })
}

#[tauri::command]
pub fn remove_highlight(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
) -> Result<JobDetailDto, Plain> {
    let dir = job_dir(&state, &job_id)?;
    let (review, taken) = save_review(&state, &job_id, |r, _| remove_quote(r, &job_id, index))?;
    let listen = forget_quote_listen(&state, &dir, &review);
    *state.removed.lock().unwrap_or_else(|e| e.into_inner()) = Some(taken);
    quote_detail(&state, &app, &job_id, &review, listen)
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri binds the existing flat quote payload by name"
)]
pub fn restore_highlight(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    id: String,
    first: usize,
    last: usize,
    checked: bool,
    labels: Vec<String>,
    note: String,
    heard: bool,
    hidden: Vec<usize>,
) -> Result<JobDetailDto, Plain> {
    let _displayed = (first, last, checked, labels, note, heard, hidden);
    let dir = job_dir(&state, &job_id)?;
    let mut removed = state.removed.lock().unwrap_or_else(|e| e.into_inner());
    let review = restore_and_spend(&mut removed, |removed| {
        save_review(&state, &job_id, |r, _| {
            restore_quote(removed, r, &job_id, index, &id)
        })
        .map(|(review, ())| review)
    })?;
    drop(removed);
    let listen = if let Some(quote) = review.highlights.iter().find(|h| h.id == id) {
        let saved = listen_to_quote(&state, &dir, &review, quote.first, quote.last);
        state.second_listen.wake(&app, &job_id);
        saved
    } else {
        Ok(())
    };
    quote_detail(&state, &app, &job_id, &review, listen)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn removed() -> RemovedQuote {
        RemovedQuote {
            job_id: "job".into(),
            highlight: Highlight::default(),
            text: String::new(),
        }
    }

    /// Intent: a failed restore keeps its one-step undo available.
    #[test]
    fn failed_restore_does_not_spend_the_removed_quote() {
        let mut removed = Some(removed());
        assert_eq!(
            restore_and_spend(&mut removed, |_| Err::<(), _>(plain!(
                "The quote was not saved."
            ))),
            Err(plain!("The quote was not saved."))
        );
        assert!(removed.is_some());
        assert_eq!(restore_and_spend(&mut removed, |_| Ok(7)), Ok(7));
        assert!(removed.is_none());
    }
}
