use super::*;

/// The folder of one interview, refused when it is not inside the jobs folder.
pub fn job_dir(state: &AppState, job_id: &str) -> Result<PathBuf, String> {
    resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, job_id)
}

pub(super) fn job_detail(
    state: &AppState,
    jobs_root: &Path,
    job_id: &str,
) -> Result<JobDetailDto, String> {
    build_job_detail_with_words(jobs_root, job_id, &current_my_words(state))
}

#[cfg(test)]
pub(super) fn build_job_detail(jobs_root: &Path, job_id: &str) -> Result<JobDetailDto, String> {
    build_job_detail_with_words(jobs_root, job_id, &[])
}

fn build_job_detail_with_words(
    jobs_root: &Path,
    job_id: &str,
    my_words: &[MyWordEntry],
) -> Result<JobDetailDto, String> {
    let dir = resolve_job_dir(jobs_root, job_id)?;
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let audio_path = audio_path(&dir);
    let has_audio = audio_path.is_file();
    let duration_ms = has_audio
        .then(|| wav_len(&audio_path).ok().map(samples_to_ms))
        .flatten()
        .unwrap_or(0);
    let has_raw_transcript = dir.join(RAW_FILE).is_file();
    let marks = load_marks(&dir).map_err(|e| e.to_string())?;
    let mut turns_dto = Vec::new();
    let mut highlights = Vec::new();
    let mut words_dto = Vec::new();
    let mut key_moments_dto = Vec::new();
    let mut queue_dto = Vec::new();
    let mut checks_dto = Vec::new();
    let mut heard_dto = Vec::new();
    let mut fixes_dto = Vec::new();
    let mut last_word = None;
    let mut resume_word = None;
    let mut has_locked_labelled_quote = false;
    let mut speakers: Vec<String> = Vec::new();
    let mut word_matches = Vec::new();
    let mut applied_word_matches = Vec::new();
    let mut speakers_guessed = false;
    let mut samples_dto = BTreeMap::new();
    let mut second_listen = talaris_core::second_listen::load_second_listen(&dir)
        .ok()
        .flatten();

    if has_raw_transcript {
        let review = Review::load(&dir).map_err(|e| e.to_string())?;
        last_word = review.last_word;
        word_matches = review.word_matches(my_words);
        applied_word_matches = review.applied_word_matches.clone();
        for w in &review.words {
            if let Some(s) = &w.speaker
                && !speakers.contains(s)
            {
                speakers.push(s.clone());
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
        let masked_words = review.masked_words();
        let swapped = talaris_core::chapter_note::replaced_by_talaris(&review);
        for (idx, w) in review.words.iter().enumerate() {
            let unclear = is_inaudible_word(&w.text)
                || w.p.is_some_and(|prob| prob < DEFAULT_UNCLEAR_THRESHOLD);
            words_dto.push(WordDto {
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
        let moments = key_moments(&review, &marks, DEFAULT_UNCLEAR_THRESHOLD);
        resume_word = resume_point(&review, &moments, review.last_word).map(|t| match t {
            ResumeTarget::KeyMoment(m) => m.first_word,
            ResumeTarget::LastRead(idx) => idx,
        });
        let turn_spans = talaris_core::transcript::turns(&review.words);
        let mut queue = review.check_queue(&moments);
        if let Some(listen) = &second_listen {
            listen.reopen_quotes(&review, &mut queue);
        }
        for q in queue {
            let turn_index = turn_spans
                .iter()
                .position(|t| q.first < t.first + t.words.len())
                .unwrap_or(0);
            queue_dto.push(QueueDto {
                turn_index,
                first: q.first,
                last: q.last,
                start_ms: q.start_ms,
                end_ms: q.end_ms,
                kind: q.kind,
            });
        }
        let range = |(first, last)| RangeDto { first, last };
        checks_dto = review.checked_ranges().into_iter().map(range).collect();
        // A passage whose second listen arrived after it was heard is heard again.
        let unheard = second_listen
            .as_ref()
            .map(|s| s.unheard_words(&review))
            .unwrap_or_default();
        heard_dto = review
            .heard_ranges()
            .into_iter()
            .filter(|&(a, b)| !unheard.iter().any(|i| (a..=b).contains(i)))
            .map(range)
            .collect();
        let settled = review.settled_ranges();
        for m in moments {
            let locked = is_covered(&settled, m.first_word, m.last_word);
            key_moments_dto.push(KeyMomentDto {
                turn_index: m.turn_index,
                first_word: m.first_word,
                last_word: m.last_word,
                time_ms: m.time_ms,
                source: match m.source {
                    KeyMomentSource::Marked => "marked",
                    KeyMomentSource::Unclear => "unclear",
                },
                locked,
            });
        }
        for (index, fx) in review.fixes.iter().enumerate() {
            let was_text = review.first_words(fx);
            let now_slice = masked_words.get(fx.first..=fx.last).unwrap_or(&[]);
            let now_text = talaris_core::transcript::join(now_slice);
            fixes_dto.push(FixDto {
                index,
                first: fx.first,
                last: fx.last,
                was_text,
                now_text,
                by_talaris: talaris_core::chapter_note::fix_is_talaris_swap(&review, &swapped, fx),
                picked: fx.picked,
            });
        }
        speakers_guessed = has_guessed_speakers(&review);
        for window in second_listen.iter_mut().flat_map(|s| &mut s.windows) {
            if window.status == SecondListenWindowStatus::Done {
                *window = window.shown(&review, &masked_words);
            }
        }
        for (k, v) in speaker_samples(&review) {
            samples_dto.insert(
                k,
                SpeakerSampleDto {
                    start_ms: v.start_ms,
                    end_ms: v.end_ms,
                    text: v.text,
                },
            );
        }
        let turns = talaris_core::transcript::turns(&masked_words);
        for (index, turn) in turns.iter().enumerate() {
            let code = turn
                .speaker
                .and_then(|lbl| manifest.participant_codes.get(lbl).cloned());
            let boundary_ms_after = turns.get(index + 1).and_then(|next| {
                if turn.speaker.is_some() && next.speaker.is_some() {
                    let end_ms = turn.words.last()?.end_ms;
                    let start_ms = next.words.first()?.start_ms;
                    Some(u64::midpoint(end_ms, start_ms))
                } else {
                    None
                }
            });
            turns_dto.push(TurnDto {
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
                .ok_or_else(|| {
                    format!(
                        "highlight {index} has an invalid word range ({}..={})",
                        hl.first, hl.last
                    )
                })?;
            let text = talaris_core::transcript::join(slice);
            let speaker = slice.first().and_then(|w| w.speaker.clone());
            let code = speaker
                .as_ref()
                .and_then(|lbl| manifest.participant_codes.get(lbl).cloned());
            let start = slice.first().map_or(0, |w| w.start_ms);
            let end = slice.last().map_or(0, |w| w.end_ms);
            highlights.push(HighlightDto {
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
        has_locked_labelled_quote = review
            .highlights
            .iter()
            .any(|hl| hl.checked && !hl.labels.is_empty());
    }

    Ok(JobDetailDto {
        second_listen_warning: None,
        job_id: job_id.to_string(),
        interview_id: manifest.interview_id,
        display_name: manifest.display_name,
        duration_ms,
        has_audio,
        has_raw_transcript,
        marks,
        words: words_dto,
        key_moments: key_moments_dto,
        queue: queue_dto,
        checks: checks_dto,
        heard: heard_dto,
        fixes: fixes_dto,
        last_word,
        resume_word,
        has_locked_labelled_quote,
        turns: turns_dto,
        highlights,
        participant_codes: manifest.participant_codes,
        speakers,
        speakers_guessed,
        speaker_samples: samples_dto,
        last_export_format: manifest.last_export_format,
        word_matches,
        applied_word_matches,
        second_listen,
    })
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
    choice: String,
    first: usize,
    last: usize,
) -> Result<JobDetailDto, String> {
    use talaris_core::second_listen::{
        SecondListenDecision, hold, load_second_listen, save_second_listen,
    };

    let decision = match choice.as_str() {
        "first" => SecondListenDecision::First,
        "second" => SecondListenDecision::Second,
        _ => return Err("choice must be 'first' or 'second'".into()),
    };
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    {
        let _held = hold(&state.second_listen.file);
        let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
        let mut listen = load_second_listen(&dir)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Second listen data was not found for this interview.".to_string())?;
        listen
            .choose(&mut review, window_id, &diffs, decision, (first, last))
            .map_err(|e| e.to_string())?;
        review.save(&dir).map_err(|e| e.to_string())?;
        save_second_listen(&dir, &listen).map_err(|e| e.to_string())?;
    }
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

// A second-listen failure must not turn a saved edit into a rejected command: Review
// needs the updated quote to offer Undo or continue applying its label.
fn quote_detail(
    state: &AppState,
    root: &Path,
    job_id: &str,
    listen: talaris_core::Result<()>,
) -> Result<JobDetailDto, String> {
    let mut detail = job_detail(state, root, job_id)?;
    detail.second_listen_warning = listen.err().map(|error| match error {
        talaris_core::Error::Locked => error.to_string(),
        _ => "The quote change was saved, but Talaris could not update the second listen.".into(),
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

#[tauri::command]
pub fn get_job_detail(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<JobDetailDto, String> {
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
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .apply_word_match(first, last, &entry)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    let _ = app.emit("talaris://job-changed", &job_id);
    let my_words = current_my_words(&state);
    build_job_detail_with_words(&j_root, &job_id, &my_words)
}

#[tauri::command]
pub fn refuse_word_match(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    entry: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .refuse_word_match(first, last, &entry)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    let _ = app.emit("talaris://job-changed", &job_id);
    let my_words = current_my_words(&state);
    build_job_detail_with_words(&j_root, &job_id, &my_words)
}

#[tauri::command]
pub fn apply_auto_word_matches(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let my_words = current_my_words(&state);
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    let changed = review
        .apply_auto_word_matches(&my_words)
        .map_err(|e| e.to_string())?;
    if changed > 0 || review.auto_word_matches_ran {
        review.save(&dir).map_err(|e| e.to_string())?;
        if changed > 0 {
            let _ = app.emit("talaris://job-changed", &job_id);
        }
    }
    build_job_detail_with_words(&j_root, &job_id, &my_words)
}

#[tauri::command]
pub fn undo_applied_word_match(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    match_id: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .undo_applied_word_match(&match_id)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    let _ = app.emit("talaris://job-changed", &job_id);
    let my_words = current_my_words(&state);
    build_job_detail_with_words(&j_root, &job_id, &my_words)
}

#[tauri::command]
pub fn play_word_match(
    state: State<'_, AppState>,
    job_id: String,
    start_ms: u64,
    end_ms: u64,
) -> Result<(), String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let wav = audio_path(&dir);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(|e| e.to_string())?);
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
    .map_err(|e| e.to_string())?;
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
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .assign_speaker(first, last, label.as_deref())
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn set_participant_code(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    label: String,
    code: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    Manifest::update(&dir, |m| {
        if code.trim().is_empty() {
            m.participant_codes.remove(&label);
        } else {
            m.participant_codes.insert(label, code.trim().to_string());
        }
    })
    .map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn move_words(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    turn: usize,
    direction: String,
    count: usize,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    match direction.as_str() {
        "next" => review.move_to_next(turn, count),
        "previous" => review.move_to_previous(turn, count),
        _ => return Err("direction must be next or previous".into()),
    }
    .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    job_detail(&state, &j_root, &job_id)
}

/// A new lock or check says the words match the sound, so the file there now
/// must still hold them, however long ago they were heard.
fn require_sound(review: &Review, job_dir: &Path, first: usize, last: usize) -> Result<(), String> {
    let total = wav_len(&audio_path(job_dir))
        .map_err(|_| "The sound for this passage is missing.".to_string())?;
    review
        .passage_window(first, last, samples_to_ms(total))
        .map(drop)
        .map_err(|e| e.to_string())
}

/// Quotes `first..=last`. Without the sound file the quote waits unlocked.
pub(super) fn quote_passage(
    review: &mut Review,
    job_dir: &Path,
    first: usize,
    last: usize,
    lock: bool,
) -> Result<(), String> {
    let index = review
        .add_highlight(first, last)
        .map_err(|e| e.to_string())?;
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
) -> Result<(), String> {
    if checked && let Some(quote) = review.highlights.get(index) {
        require_sound(review, job_dir, quote.first, quote.last)?;
    }
    review
        .set_checked(index, checked)
        .map_err(|e| e.to_string())
}

/// Checks `first..=last` and locks any quote inside it.
pub(super) fn check_and_lock(
    review: &mut Review,
    job_dir: &Path,
    first: usize,
    last: usize,
) -> Result<(), String> {
    require_sound(review, job_dir, first, last)?;
    review.add_check(first, last).map_err(|e| e.to_string())?;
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

pub(super) fn remove_quote(
    review: &mut Review,
    job_id: &str,
    index: usize,
) -> Result<RemovedQuote, String> {
    let highlight = review.remove_highlight(index).map_err(|e| e.to_string())?;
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
) -> Result<(), String> {
    let was = removed
        .filter(|r| r.job_id == job_id && r.highlight.id == id)
        .ok_or_else(|| "that quote was not taken out here".to_string())?;
    let unchanged = review
        .words
        .get(was.highlight.first..=was.highlight.last)
        .is_some_and(|words| talaris_core::transcript::join(words) == was.text);
    if !unchanged {
        return Err("The words changed since this quote was taken out.".into());
    }
    review
        .restore_highlight(index, was.highlight.clone())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_highlight(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    checked: bool,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    quote_passage(&mut review, &dir, first, last, checked)?;
    review.save(&dir).map_err(|e| e.to_string())?;
    let listen = listen_to_quote(&state, &dir, &review, first, last);
    state.second_listen.wake(&app, &job_id);
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    quote_detail(&state, &j_root, &job_id, listen)
}

#[tauri::command]
pub fn set_highlight_checked(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    checked: bool,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    lock_quote(&mut review, &dir, index, checked)?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn list_input_devices() -> Vec<InputDeviceInfo> {
    core_list_input_devices()
}

#[tauri::command]
pub async fn test_microphone(device_name: Option<String>) -> Result<MicTestResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        test_input_device(
            device_name.as_deref(),
            std::time::Duration::from_millis(MIC_TEST_DURATION_MS),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("microphone test failed: {e}"))?
}

#[tauri::command]
pub fn rename_job(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    name: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let trimmed = name.trim().to_string();
    Manifest::update(&dir, |m| {
        m.display_name = Some(trimmed);
    })
    .map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn remove_highlight(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    let taken = remove_quote(&mut review, &job_id, index)?;
    review.save(&dir).map_err(|e| e.to_string())?;
    let listen = forget_quote_listen(&state, &dir, &review);
    *state.removed.lock().unwrap_or_else(|e| e.into_inner()) = Some(taken);
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    quote_detail(&state, &j_root, &job_id, listen)
}

#[tauri::command]
pub fn restore_highlight(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    id: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    let mut removed = state.removed.lock().unwrap_or_else(|e| e.into_inner());
    restore_quote(removed.as_ref(), &mut review, &job_id, index, &id)?;
    review.save(&dir).map_err(|e| e.to_string())?;
    // Spent only once the quote is back on disk, so a failed save can be tried again.
    *removed = None;
    drop(removed);
    let listen = if let Some(quote) = review.highlights.iter().find(|h| h.id == id) {
        let saved = listen_to_quote(&state, &dir, &review, quote.first, quote.last);
        state.second_listen.wake(&app, &job_id);
        saved
    } else {
        Ok(())
    };
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    quote_detail(&state, &j_root, &job_id, listen)
}
