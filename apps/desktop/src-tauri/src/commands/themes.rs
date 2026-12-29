use super::*;

fn load_all_interviews_data(j_root: &Path) -> Vec<InterviewData> {
    let Ok(entries) = fs::read_dir(j_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let dir = entry.path();
        if storage::is_link_or_reparse(&dir) || !dir.is_dir() {
            continue;
        }
        let Ok(manifest) = Manifest::load(&dir) else {
            continue;
        };
        if !dir.join(RAW_FILE).is_file() {
            continue;
        }
        let Ok(review) = Review::load(&dir) else {
            continue;
        };
        out.push(InterviewData { manifest, review });
    }
    out
}

fn known_labels_from(interviews: &[InterviewData]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for iv in interviews {
        for hl in &iv.review.highlights {
            for label in &hl.labels {
                let key = label_key(label);
                if !key.is_empty() && seen.insert(key) {
                    out.push(clean_label(label));
                }
            }
        }
    }
    out
}

#[tauri::command]
pub fn set_highlight_note(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    note: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review.set_note(index, &note).map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn move_quote_label(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    from: Option<String>,
    to: Option<String>,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let known = known_labels_from(&load_all_interviews_data(&j_root));
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    move_quote(&mut review, index, from.as_deref(), to.as_deref(), &known)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn toggle_hidden_word(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    word_index: usize,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .toggle_hidden(index, word_index)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    // Ends a share that still holds the word now, not at its next read.
    state.asks.prune();
    state.emit_job_changed(&app, &job_id);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn set_last_word(
    state: State<'_, AppState>,
    job_id: String,
    word_index: Option<usize>,
) -> Result<(), String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .set_last_word(word_index)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn replace_words(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    text: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .replace_words(first, last, &text)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn undo_fix(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    fix_index: usize,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review.undo_fix(fix_index).map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn suggest_labels(
    state: State<'_, AppState>,
    quote_text: String,
    existing: Vec<String>,
) -> Result<Vec<String>, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let interviews = load_all_interviews_data(&j_root);
    Ok(core_suggest_labels(
        &quote_text,
        &interviews,
        &[],
        &existing,
        DEFAULT_SUGGESTION_LIMIT,
    ))
}

pub(super) fn load_all_jobs_with_data(
    j_root: &Path,
    my_words: &[MyWordEntry],
) -> Vec<(String, PathBuf, bool, InterviewData)> {
    let Ok(entries) = fs::read_dir(j_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let dir = entry.path();
        if storage::is_link_or_reparse(&dir) || !dir.is_dir() {
            continue;
        }
        let Some(job_id) = dir.file_name().and_then(|n| n.to_str()).map(String::from) else {
            continue;
        };
        let Ok(manifest) = Manifest::load(&dir) else {
            continue;
        };
        if !dir.join(RAW_FILE).is_file() {
            continue;
        }
        let Ok(review) = Review::load_hiding(&dir, my_words) else {
            continue;
        };
        let has_audio = audio_path(&dir).is_file();
        out.push((job_id, dir, has_audio, InterviewData { manifest, review }));
    }
    out
}

fn build_theme_table_from_loaded(
    loaded: &[(String, PathBuf, bool, InterviewData)],
) -> ThemeTableDto {
    let interviews: Vec<InterviewData> = loaded.iter().map(|(_, _, _, d)| d.clone()).collect();
    let core_rows = build_themes(&interviews, &[]);

    let mut job_meta: BTreeMap<&str, (&str, &str, bool, &InterviewData)> = BTreeMap::new();
    for (job_id, _dir, has_audio, data) in loaded {
        let display = data
            .manifest
            .display_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(data.manifest.interview_id.as_str());
        job_meta.insert(
            data.manifest.interview_id.as_str(),
            (job_id.as_str(), display, *has_audio, data),
        );
    }

    let mut people_set = std::collections::BTreeSet::new();
    let mut rows = Vec::with_capacity(core_rows.len());
    for row in core_rows {
        let mut quotes = Vec::with_capacity(row.quotes.len());
        for q in row.quotes {
            let Some((job_id, display, has_audio, data)) = job_meta.get(q.interview_id.as_str())
            else {
                continue;
            };
            let hl = data.review.highlights.get(q.highlight_index);
            let first_word = hl.map_or(0, |h| h.first);
            let labels = hl.map_or_else(Vec::new, |h| h.labels.clone());
            people_set.insert(q.speaker_code.clone());
            quotes.push(ThemeQuoteDto {
                job_id: (*job_id).to_string(),
                interview_id: q.interview_id,
                interview_name: (*display).to_string(),
                highlight_index: q.highlight_index,
                highlight_id: q.highlight_id,
                first_word,
                speaker_code: q.speaker_code,
                text: q.text,
                start_ms: q.start_ms,
                end_ms: q.end_ms,
                note: q.note,
                checked: q.checked,
                heard: q.heard,
                has_audio: *has_audio,
                labels,
            });
        }
        rows.push(ThemeRowDto {
            key: row.key,
            name: row.name,
            people_count: row.people_count,
            quote_count: quotes.len(),
            quotes,
        });
    }

    let mut left_out = Vec::new();
    for (job_id, _dir, _has_audio, data) in loaded {
        let display = data
            .manifest
            .display_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(data.manifest.interview_id.as_str());
        for (hl_idx, hl) in data.review.highlights.iter().enumerate() {
            if hl.checked || hl.labels.is_empty() {
                continue;
            }
            let slice = data.review.words.get(hl.first..=hl.last);
            let text = slice
                .map(talaris_core::transcript::join)
                .unwrap_or_default();
            let speaker_code = slice
                .and_then(|s| s.first())
                .and_then(|w| w.speaker.as_ref())
                .and_then(|sp| data.manifest.participant_codes.get(sp).cloned())
                .unwrap_or_else(|| "Speaker".to_string());
            left_out.push(LeftOutQuoteDto {
                job_id: job_id.clone(),
                interview_id: data.manifest.interview_id.clone(),
                interview_name: display.to_string(),
                highlight_index: hl_idx,
                first_word: hl.first,
                speaker_code,
                text,
                labels: hl.labels.clone(),
            });
        }
    }

    let left_out_count = left_out.len();
    let first_left_out = left_out.first().cloned();

    let mut clip_count = 0usize;
    let mut total_clip_ms = 0u64;
    for row in &rows {
        for q in &row.quotes {
            if q.has_audio {
                clip_count += 1;
                total_clip_ms += q
                    .end_ms
                    .saturating_add(CLIP_PAD_MS)
                    .saturating_sub(q.start_ms.saturating_sub(CLIP_PAD_MS));
            }
        }
    }

    ThemeTableDto {
        rows,
        people: people_set.into_iter().collect(),
        left_out_count,
        first_left_out,
        left_out,
        clip_count,
        total_clip_ms,
    }
}

pub fn build_theme_table(j_root: &Path, my_words: &[MyWordEntry]) -> ThemeTableDto {
    let loaded = load_all_jobs_with_data(j_root, my_words);
    build_theme_table_from_loaded(&loaded)
}

#[tauri::command]
pub fn get_theme_table(state: State<'_, AppState>) -> Result<ThemeTableDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    Ok(build_theme_table(&j_root, &current_my_words(&state)))
}

#[tauri::command]
pub fn get_chapter_note(state: State<'_, AppState>) -> Result<NoteCounts, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let (dirs, interviews): (Vec<PathBuf>, Vec<InterviewData>) =
        load_all_jobs_with_data(&j_root, &[])
            .into_iter()
            .map(|(_, dir, _, d)| (dir, d))
            .unzip();
    let mut counts = chapter_note_counts(&interviews, &[]);
    count_ai_reads(&dirs, &mut counts);
    Ok(counts)
}

/// Interviews whose text an AI app read, and which apps, for the note to say so.
fn count_ai_reads(dirs: &[PathBuf], counts: &mut NoteCounts) {
    for dir in dirs {
        let Ok(record) = AskRecord::load(dir) else {
            continue;
        };
        let read: Vec<&str> = record
            .shares
            .iter()
            .filter(|s| s.read)
            .map(|s| s.app.as_str())
            .collect();
        counts.ai_interviews += usize::from(!read.is_empty());
        counts.ai_claude |= read.contains(&"Claude");
        counts.ai_chatgpt |= read.contains(&"ChatGPT");
        counts.ai_antigravity |= read.contains(&"Antigravity");
        counts.ai_other |= read
            .iter()
            .any(|app| !["Claude", "ChatGPT", "Antigravity"].contains(app));
    }
}

#[tauri::command]
pub fn move_theme_quote(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    highlight_index: usize,
    highlight_id: Option<String>,
    from: Option<String>,
    to: Option<String>,
) -> Result<ThemeMutationResultDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let all = load_all_jobs_with_data(&j_root, &[]);
    let interviews: Vec<InterviewData> = all.iter().map(|(_, _, _, d)| d.clone()).collect();
    let known = known_labels_from(&interviews);
    let (joined_existing, canonical_name) = match to.as_deref() {
        Some(target) => {
            let (canon, joined) =
                talaris_core::themes::unify_label(&known, target).map_err(|e| e.to_string())?;
            (joined, canon)
        }
        None => (false, String::new()),
    };
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review.ensure_highlight_ids().map_err(|e| e.to_string())?;
    let resolved_index = if let Some(ref hid) = highlight_id {
        review
            .highlights
            .iter()
            .position(|h| h.id == *hid)
            .unwrap_or(highlight_index)
    } else {
        highlight_index
    };
    let undo_tok = move_quote(
        &mut review,
        resolved_index,
        from.as_deref(),
        to.as_deref(),
        &known,
    )
    .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    Ok(ThemeMutationResultDto {
        table: build_theme_table(&j_root, &current_my_words(&state)),
        undo: vec![ThemeUndoEntryDto {
            job_id,
            interview_id: manifest.interview_id,
            highlight_id: undo_tok.highlight_id,
            old_labels: undo_tok.old_labels,
        }],
        joined_existing,
        canonical_name,
    })
}

#[tauri::command]
pub fn combine_theme_rows(
    app: AppHandle,
    state: State<'_, AppState>,
    from: String,
    into: String,
) -> Result<ThemeMutationResultDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let loaded = load_all_jobs_with_data(&j_root, &[]);
    let mut interviews: Vec<InterviewData> = loaded.iter().map(|(_, _, _, d)| d.clone()).collect();
    let known = known_labels_from(&interviews);
    let (canonical_name, joined_existing) =
        talaris_core::themes::unify_label(&known, &into).map_err(|e| e.to_string())?;
    let undo = combine_themes(&mut interviews, &[], &from, &into).map_err(|e| e.to_string())?;
    let mut touched_jobs = HashSet::new();
    let mut undo_dtos = Vec::with_capacity(undo.entries.len());
    for entry in undo.entries {
        if let Some((job_id, dir, _, _)) = loaded
            .iter()
            .find(|(_, _, _, d)| d.manifest.interview_id == entry.interview_id)
        {
            if let Some(updated) = interviews
                .iter()
                .find(|d| d.manifest.interview_id == entry.interview_id)
                && touched_jobs.insert(job_id.clone())
            {
                updated.review.save(dir).map_err(|e| e.to_string())?;
                state.emit_job_changed(&app, job_id);
            }
            undo_dtos.push(ThemeUndoEntryDto {
                job_id: job_id.clone(),
                interview_id: entry.interview_id,
                highlight_id: entry.highlight_id,
                old_labels: entry.old_labels,
            });
        }
    }
    state.emit_state(&app);
    Ok(ThemeMutationResultDto {
        table: build_theme_table(&j_root, &current_my_words(&state)),
        undo: undo_dtos,
        joined_existing,
        canonical_name,
    })
}

#[tauri::command]
pub fn rename_theme_row(
    app: AppHandle,
    state: State<'_, AppState>,
    old_name: String,
    new_name: String,
) -> Result<ThemeMutationResultDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let loaded = load_all_jobs_with_data(&j_root, &[]);
    let mut interviews: Vec<InterviewData> = loaded.iter().map(|(_, _, _, d)| d.clone()).collect();
    let known = known_labels_from(&interviews);
    let cleaned = clean_label(&new_name);
    let new_key = label_key(&cleaned);
    let old_key = label_key(&old_name);
    let joined_existing = new_key != old_key && known.iter().any(|l| label_key(l) == new_key);
    let canonical_name = if joined_existing {
        known
            .iter()
            .find(|l| label_key(l) == new_key)
            .cloned()
            .unwrap_or_else(|| cleaned.clone())
    } else {
        cleaned
    };
    let undo = rename_theme(&mut interviews, &[], &old_name, &canonical_name)
        .map_err(|e| e.to_string())?;
    let mut touched_jobs = HashSet::new();
    let mut undo_dtos = Vec::with_capacity(undo.entries.len());
    for entry in undo.entries {
        if let Some((job_id, dir, _, _)) = loaded
            .iter()
            .find(|(_, _, _, d)| d.manifest.interview_id == entry.interview_id)
        {
            if let Some(updated) = interviews
                .iter()
                .find(|d| d.manifest.interview_id == entry.interview_id)
                && touched_jobs.insert(job_id.clone())
            {
                updated.review.save(dir).map_err(|e| e.to_string())?;
                state.emit_job_changed(&app, job_id);
            }
            undo_dtos.push(ThemeUndoEntryDto {
                job_id: job_id.clone(),
                interview_id: entry.interview_id,
                highlight_id: entry.highlight_id,
                old_labels: entry.old_labels,
            });
        }
    }
    state.emit_state(&app);
    Ok(ThemeMutationResultDto {
        table: build_theme_table(&j_root, &current_my_words(&state)),
        undo: undo_dtos,
        joined_existing,
        canonical_name,
    })
}

#[tauri::command]
pub fn restore_theme_labels(
    app: AppHandle,
    state: State<'_, AppState>,
    entries: Vec<ThemeUndoEntryDto>,
) -> Result<ThemeTableDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let mut by_job: BTreeMap<String, Vec<ThemeUndoEntryDto>> = BTreeMap::new();
    for entry in entries {
        by_job.entry(entry.job_id.clone()).or_default().push(entry);
    }
    for (job_id, job_entries) in by_job {
        let dir = resolve_job_dir(&j_root, &job_id)?;
        let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
        for entry in job_entries {
            if let Some((_, hl)) = review.highlight_by_id_mut(&entry.highlight_id) {
                hl.labels = entry.old_labels;
            }
        }
        review.save(&dir).map_err(|e| e.to_string())?;
        state.emit_job_changed(&app, &job_id);
    }
    state.emit_state(&app);
    Ok(build_theme_table(&j_root, &current_my_words(&state)))
}
