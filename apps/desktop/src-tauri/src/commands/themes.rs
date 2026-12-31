use super::*;

fn load_all_interviews_data(j_root: &Path) -> Vec<InterviewData> {
    load_all_jobs_with_data(j_root, &[])
        .readable
        .into_iter()
        .map(|(_, _, _, data)| data)
        .collect()
}

#[tauri::command]
pub fn set_highlight_note(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    note: String,
) -> Result<JobDetailDto, String> {
    edit_detail(&state, &app, &job_id, |review, _| {
        review.set_note(index, &note).map_err(|e| e.to_string())?;
        Ok(())
    })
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
    edit_detail(&state, &app, &job_id, |review, _| {
        let known = state.known_labels();

        move_quote(review, index, from.as_deref(), to.as_deref(), &known)
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[tauri::command]
pub fn toggle_hidden_word(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    word_index: usize,
) -> Result<JobDetailDto, String> {
    let (review, ()) = edit(&state, &job_id, |review, _| {
        review
            .toggle_hidden(index, word_index)
            .map_err(|e| e.to_string())?;
        Ok(())
    })?;
    state.asks.prune_job(&job_id);
    saved_detail(&state, &app, &job_id, &review)
}

#[tauri::command]
pub fn set_last_word(
    state: State<'_, AppState>,
    job_id: String,
    word_index: Option<usize>,
) -> Result<(), String> {
    edit(&state, &job_id, |review, _| {
        review
            .set_last_word(word_index)
            .map_err(|e| e.to_string())?;
        Ok(())
    })
    .map(drop)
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
    edit_detail(&state, &app, &job_id, |review, _| {
        review
            .replace_words(first, last, &text)
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[tauri::command]
pub fn undo_fix(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    fix_index: usize,
) -> Result<JobDetailDto, String> {
    edit_detail(&state, &app, &job_id, |review, _| {
        review.undo_fix(fix_index).map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[tauri::command(async)]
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
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let known = state.known_labels();
    let (joined_existing, canonical_name) = match to.as_deref() {
        Some(target) => {
            let (canon, joined) =
                talaris_core::themes::unify_label(&known, target).map_err(|e| e.to_string())?;
            (joined, canon)
        }
        None => (false, String::new()),
    };
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let (_, undo_tok) = edit(&state, &job_id, |review, _| {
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
            review,
            resolved_index,
            from.as_deref(),
            to.as_deref(),
            &known,
        )
        .map_err(|e| e.to_string())?;
        Ok(undo_tok)
    })?;
    state.notify_job(&app, &job_id);
    state.emit_state(&app);
    Ok(ThemeMutationResultDto {
        table: state.cached_themes(),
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
    change_theme(&state, &app, &from, &into, false)
}

#[tauri::command]
pub fn rename_theme_row(
    app: AppHandle,
    state: State<'_, AppState>,
    old_name: String,
    new_name: String,
) -> Result<ThemeMutationResultDto, String> {
    change_theme(&state, &app, &old_name, &new_name, true)
}

fn change_theme(
    state: &AppState,
    app: &AppHandle,
    from: &str,
    to: &str,
    rename: bool,
) -> Result<ThemeMutationResultDto, String> {
    let key = label_key(from);
    if key.is_empty() || label_key(to).is_empty() {
        return Err("a theme name cannot be empty".into());
    }
    let (canonical_name, joined_existing) = if rename && key == label_key(to) {
        (clean_label(to), false)
    } else {
        talaris_core::themes::unify_label(&state.known_labels(), to).map_err(|e| e.to_string())?
    };
    let jobs = state.jobs_with_label(&key);
    let _guards = jobs
        .iter()
        .map(|id| state.reserve_edit(id))
        .collect::<Result<Vec<_>, _>>()?;
    let mut undo = Vec::new();
    for job_id in jobs {
        let (_, change) = edit(state, &job_id, |review, dir| {
            let manifest = Manifest::load(dir).map_err(|e| e.to_string())?;
            let mut data = InterviewData {
                manifest,
                review: std::mem::take(review),
            };
            let change = rename_theme(std::slice::from_mut(&mut data), &[], from, &canonical_name)
                .map_err(|e| e.to_string())?;
            *review = data.review;
            Ok(change)
        })?;
        undo.extend(change.entries.into_iter().map(|entry| ThemeUndoEntryDto {
            job_id: job_id.clone(),
            interview_id: entry.interview_id,
            highlight_id: entry.highlight_id,
            old_labels: entry.old_labels,
        }));
        state.notify_job(app, &job_id);
    }
    state.emit_state(app);
    Ok(ThemeMutationResultDto {
        table: state.cached_themes(),
        undo,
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
    let mut by_job: BTreeMap<String, Vec<ThemeUndoEntryDto>> = BTreeMap::new();
    for entry in entries {
        by_job.entry(entry.job_id.clone()).or_default().push(entry);
    }
    let _guards = by_job
        .keys()
        .map(|id| state.reserve_edit(id))
        .collect::<Result<Vec<_>, _>>()?;
    for (job_id, job_entries) in by_job {
        edit(&state, &job_id, |review, _| {
            for entry in job_entries {
                if let Some((_, hl)) = review.highlight_by_id_mut(&entry.highlight_id) {
                    hl.labels = entry.old_labels;
                }
            }
            Ok(())
        })?;
        state.notify_job(&app, &job_id);
    }
    state.emit_state(&app);
    Ok(state.cached_themes())
}
