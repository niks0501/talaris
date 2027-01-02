use super::*;

pub(super) type CombineSources = (Vec<(PathBuf, String)>, Vec<BusyExportGuard>);

pub(super) fn prepare_combine_sources(
    state: &AppState,
    j_root: &Path,
    job_ids: &[String],
) -> Result<CombineSources, Plain> {
    if job_ids.len() < 2 {
        return Err(plain!("Choose at least two recordings to combine."));
    }
    let mut seen = HashSet::with_capacity(job_ids.len());
    for id in job_ids {
        if !seen.insert(id.as_str()) {
            return Err(plain!("Choose each recording only once."));
        }
    }
    {
        let active = state.recording.lock().unwrap_or_else(|e| e.into_inner());
        if active
            .as_ref()
            .is_some_and(|rec| seen.contains(rec.job_id.as_str()))
        {
            return Err(plain!("Stop recording before combining recordings."));
        }
    }
    let mut guards = Vec::with_capacity(job_ids.len());
    let mut sources = Vec::with_capacity(job_ids.len());
    for id in job_ids {
        let guard = state.try_reserve_job_op(id, false)?;
        let dir = resolve_job_dir(j_root, id)?;
        if is_unfinished(&dir) {
            return Err(plain!(
                "Stop or recover the active recording before combining."
            ));
        }
        let audio = audio_path(&dir);
        if !audio.is_file() {
            return Err(plain!("One of the selected recordings has no audio."));
        }
        let label = Manifest::load(&dir)
            .map_err(Plain::from)?
            .name()
            .to_string();
        sources.push((audio, label));
        guards.push(guard);
    }
    Ok((sources, guards))
}

pub(super) fn combine_recordings_into_job(
    j_root: &Path,
    final_id: &str,
    sources: &[(PathBuf, String)],
    name: Option<&str>,
) -> Result<usize, Plain> {
    let stage_id = format!(".importing-{}", storage::next_job_id());
    let stage_dir = j_root.join(&stage_id);
    fs::create_dir(&stage_dir).map_err(Plain::from)?;
    let final_dir = j_root.join(final_id);
    let result = (|| -> Result<usize, Plain> {
        create_import_manifest(j_root, &stage_dir, final_id, name)?;
        let entries =
            join_existing_recordings(sources, &new_audio_path(&stage_dir)).map_err(Plain::from)?;
        save_voice_notes(&stage_dir, &entries).map_err(Plain::from)?;
        let count = entries.len();
        fs::rename(&stage_dir, &final_dir).map_err(Plain::from)?;
        Ok(count)
    })();
    if result.is_err() {
        // reason: Cleanup after a failed combine must not hide the combine error.
        let _ = fs::remove_dir_all(&stage_dir);
    }
    result
}

#[tauri::command]
pub async fn combine_recordings(
    app: AppHandle,
    state: State<'_, AppState>,
    job_ids: Vec<String>,
    enqueue: bool,
    name: Option<String>,
) -> Result<AppSnapshotDto, Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    vault::check_writable(&j_root).map_err(Plain::from)?;
    let (sources, source_guards) = prepare_combine_sources(&state, &j_root, &job_ids)?;
    let final_id = storage::next_job_id();
    let out_guard = state.try_reserve_job_op(&final_id, false)?;
    let task_id = final_id.clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<usize, Plain> {
        combine_recordings_into_job(&j_root, &task_id, &sources, name.as_deref())
    })
    .await
    .map_err(|_| Plain::general())??;

    state.rescan();
    if enqueue {
        enqueue_saved(&state, &app, final_id).inspect_err(|_| state.emit_state(&app))?;
    }
    drop(source_guards);
    drop(out_guard);
    let snapshot = state.snapshot();
    state.emit_snapshot(&app, &snapshot);
    Ok(snapshot)
}
