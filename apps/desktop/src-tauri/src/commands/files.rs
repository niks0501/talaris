use super::*;
use talaris_core::speech::LocalFile;

#[tauri::command]
pub async fn export_job(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    format: ExportFormat,
    dest_path: String,
) -> Result<String, String> {
    let guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let dest = PathBuf::from(&dest_path);
    let my_words = current_my_words(&state);
    let msg = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let _keep = guard;
        export::save(&dir, format, &dest, &my_words).map_err(|e| e.to_string())?;
        Ok(format!("Saved {}", dest.display()))
    })
    .await
    .map_err(|e| format!("export failed: {e}"))??;
    {
        let mut s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        s.last_export_format = format;
        let _ = s.save(&state.app_root);
    }
    state.refresh_row(&job_id, None);
    state.emit_state(&app);
    Ok(msg)
}

#[tauri::command]
pub async fn export_highlights(
    state: State<'_, AppState>,
    job_id: String,
    dest_path: String,
) -> Result<String, String> {
    let guard = state.try_reserve_job_op(&job_id, false)?;
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let dest = PathBuf::from(&dest_path);
    let my_words = current_my_words(&state);
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let _keep = guard;
        export::save_highlights(&dir, &dest, &my_words).map_err(|e| e.to_string())?;
        Ok(format!("Saved highlights to {}", dest.display()))
    })
    .await
    .map_err(|e| format!("export failed: {e}"))?
}

#[tauri::command(async)]
pub fn get_job_text_preview(
    state: State<'_, AppState>,
    job_id: String,
    format: ExportFormat,
) -> Result<String, String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let review = Review::load_hiding(&dir, &current_my_words(&state)).map_err(|e| e.to_string())?;
    let bytes = export::render(format, &review, &manifest).map_err(|e| e.to_string())?;
    String::from_utf8(bytes)
        .map_err(|_| "this format is binary and cannot be copied as text".into())
}

#[tauri::command(async)]
pub fn get_coded_quote(
    state: State<'_, AppState>,
    job_id: String,
    highlight_index: usize,
) -> Result<String, String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let review = Review::load_hiding(&dir, &current_my_words(&state)).map_err(|e| e.to_string())?;
    export::coded_quote(&review, &manifest, highlight_index).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn copy_privately(text: String) -> CopyResultDto {
    clipboard::copy_privately(&text)
}

#[tauri::command(async)]
pub fn list_models(state: State<'_, AppState>) -> Vec<ModelInfoDto> {
    MODELS
        .into_iter()
        .map(|spec| {
            let path = state.speech_file(spec);
            ModelInfoDto {
                name: spec.name.to_string(),
                file: spec.file.to_string(),
                size: spec.size,
                sha256: spec.sha256.to_string(),
                installed: path.is_some(),
                installed_path: path.map(|p| p.display().to_string()),
            }
        })
        .collect()
}

#[tauri::command]
pub async fn import_local_model(
    app: AppHandle,
    state: State<'_, AppState>,
    src_path: String,
) -> Result<ModelInfoDto, String> {
    let m_root = models_root(&state.app_root);
    let (added, installed) = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let (spec, installed) =
            models::install(Path::new(&src_path), &m_root).map_err(|e| e.to_string())?;
        Ok((
            ModelInfoDto {
                name: spec.name.to_string(),
                file: spec.file.to_string(),
                size: spec.size,
                sha256: spec.sha256.to_string(),
                installed: true,
                installed_path: Some(installed.path().display().to_string()),
            },
            installed,
        ))
    })
    .await
    .map_err(|_| "model import failed".to_string())??;
    speech_file_added(&app, &state, &added.file, installed);
    Ok(added)
}

/// What was decided while the file was missing or damaged is decided again, so
/// nothing waits for a restart.
fn speech_file_added(app: &AppHandle, state: &AppState, file: &str, installed: LocalFile) {
    {
        let mut slot = state
            .bundled_check
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let check = slot.get_or_insert_default();
        check.imported(file, installed);
    }
    *state
        .listening_notice
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    state.emit_state(app);
    wake_waiting_listens(app, state);
    let app = app.clone();
    std::thread::spawn(move || crate::first_timing::run(&app));
}

#[tauri::command]
pub async fn export_portable_job(
    state: State<'_, AppState>,
    job_id: String,
    dest_dir: String,
) -> Result<String, String> {
    let guard = state.try_reserve_job_op(&job_id, true)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let _keep = guard;
        let dest = Path::new(&dest_dir);
        storage::export_portable_job(&j_root, &job_id, dest)?;
        // A drive root has no name of its own.
        let folder = dest
            .file_name()
            .map(|name| format!("the {} folder", name.to_string_lossy()))
            .unwrap_or_else(|| "that drive".into());
        Ok(format!("Copied to {folder}. The copy is not encrypted."))
    })
    .await
    .map_err(|e| format!("portable export failed: {e}"))?
}

#[tauri::command(async)]
pub fn delete_job(
    app: AppHandle,
    webview: tauri::Webview,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<AppSnapshotDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, true)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    state.second_listen.stop(Some(&job_id));
    state.speaker_guess.stop(&job_id);
    state.asks.stop_job(&job_id);
    storage::delete_job(&j_root, &job_id)?;
    state
        .removed
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_if(|r| r.job_id == job_id);
    state
        .queue
        .detach_deleted(&job_id, j_root, notify_cb(app.clone()));
    state.rescan();
    let by = edits::Cause {
        window: webview.label().to_owned(),
        command: "delete_job".into(),
    };
    edits::caused_by(Some(by), || state.notify_job(&app, &job_id));
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

fn folder_display_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "selected".to_string())
}

fn theme_save_ok(
    target: &Path,
    folder_for_display: &Path,
    clip_count: usize,
    missing_audio_count: usize,
    total_duration_ms: u64,
) -> ThemeSaveResultDto {
    let file_name = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    ThemeSaveResultDto {
        ok: true,
        path: target.to_string_lossy().to_string(),
        file_name,
        folder_name: folder_display_name(folder_for_display),
        folder_path: folder_for_display.to_string_lossy().to_string(),
        clip_count,
        missing_audio_count,
        total_duration_ms,
        error_kind: None,
        error_message: None,
    }
}

fn theme_save_err(target: &Path, err: &talaris_core::Error) -> ThemeSaveResultDto {
    let info = classify_save_error(err, target);
    let folder = target.parent().unwrap_or(target);
    ThemeSaveResultDto {
        ok: false,
        path: target.to_string_lossy().to_string(),
        file_name: info.file_name,
        folder_name: folder_display_name(folder),
        folder_path: folder.to_string_lossy().to_string(),
        clip_count: 0,
        missing_audio_count: 0,
        total_duration_ms: 0,
        error_kind: Some(info.kind),
        error_message: Some(info.message),
    }
}

fn check_theme_dest_outside_jobs(j_root: &Path, target: &Path) -> Result<(), String> {
    storage::preflight_no_network(target)?;
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    if parent.exists()
        && let (Ok(real_root), Ok(real_parent)) =
            (fs::canonicalize(j_root), fs::canonicalize(parent))
        && real_parent.starts_with(&real_root)
    {
        return Err("Choose a folder outside Talaris's interview storage.".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn export_theme_table_docx(
    state: State<'_, AppState>,
    dest_path: String,
    words_mode: Option<WordsMode>,
    save_as_copy: Option<bool>,
) -> Result<ThemeSaveResultDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let raw_dest = PathBuf::from(&dest_path);
    let target = if save_as_copy.unwrap_or(false) {
        next_copy_path(&raw_dest)
    } else if raw_dest.is_dir() {
        raw_dest.join(THEME_DOCX_NAME)
    } else {
        raw_dest
    };
    check_theme_dest_outside_jobs(&j_root, &target)?;
    let mode = words_mode.unwrap_or(WordsMode::Spoken);
    let my_words = current_my_words(&state);
    tauri::async_runtime::spawn_blocking(move || -> Result<ThemeSaveResultDto, String> {
        let loaded = load_all_jobs_with_data(&j_root, &my_words).readable;
        let interviews: Vec<InterviewData> = loaded.into_iter().map(|(_, _, _, d)| d).collect();
        let table = build_theme_export_table(&interviews, &[], mode);
        let bytes = render_theme_docx(&table, None).map_err(|e| e.to_string())?;
        let folder = target.parent().unwrap_or(Path::new("."));
        match talaris_core::fsutil::write_atomic(&target, &bytes) {
            Ok(()) => Ok(theme_save_ok(&target, folder, 0, 0, 0)),
            Err(e) => Ok(theme_save_err(&target, &e)),
        }
    })
    .await
    .map_err(|e| format!("save failed: {e}"))?
}

#[tauri::command]
pub async fn export_theme_table_csv(
    state: State<'_, AppState>,
    dest_path: String,
    words_mode: Option<WordsMode>,
    save_as_copy: Option<bool>,
) -> Result<ThemeSaveResultDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let raw_dest = PathBuf::from(&dest_path);
    let target = if save_as_copy.unwrap_or(false) {
        next_copy_path(&raw_dest)
    } else if raw_dest.is_dir() {
        raw_dest.join(THEME_CSV_NAME)
    } else {
        raw_dest
    };
    check_theme_dest_outside_jobs(&j_root, &target)?;
    let mode = words_mode.unwrap_or(WordsMode::Spoken);
    let my_words = current_my_words(&state);
    tauri::async_runtime::spawn_blocking(move || -> Result<ThemeSaveResultDto, String> {
        let loaded = load_all_jobs_with_data(&j_root, &my_words).readable;
        let interviews: Vec<InterviewData> = loaded.into_iter().map(|(_, _, _, d)| d).collect();
        let table = build_theme_export_table(&interviews, &[], mode);
        let bytes = render_theme_csv(&table);
        let folder = target.parent().unwrap_or(Path::new("."));
        match talaris_core::fsutil::write_atomic(&target, &bytes) {
            Ok(()) => Ok(theme_save_ok(&target, folder, 0, 0, 0)),
            Err(e) => Ok(theme_save_err(&target, &e)),
        }
    })
    .await
    .map_err(|e| format!("save failed: {e}"))?
}

#[tauri::command]
pub async fn export_defense_proof_pack(
    state: State<'_, AppState>,
    dest_dir: String,
    words_mode: Option<WordsMode>,
    save_as_copy: Option<bool>,
) -> Result<ThemeSaveResultDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let parent = PathBuf::from(&dest_dir);
    let base_target = if parent.file_name().is_some_and(|n| {
        n.to_string_lossy()
            .eq_ignore_ascii_case(PROOF_PACK_FOLDER_NAME)
    }) {
        parent
    } else {
        parent.join(PROOF_PACK_FOLDER_NAME)
    };
    let target = if save_as_copy.unwrap_or(false) {
        next_copy_path(&base_target)
    } else {
        base_target
    };
    check_theme_dest_outside_jobs(&j_root, &target)?;
    let mode = words_mode.unwrap_or(WordsMode::Spoken);
    let my_words = current_my_words(&state);
    tauri::async_runtime::spawn_blocking(move || -> Result<ThemeSaveResultDto, String> {
        let loaded = load_all_jobs_with_data(&j_root, &my_words).readable;
        let mut audio_paths = BTreeMap::new();
        let mut interviews = Vec::with_capacity(loaded.len());
        for (_job_id, dir, has_audio, data) in loaded {
            if has_audio {
                audio_paths.insert(data.manifest.interview_id.clone(), audio_path(&dir));
            }
            interviews.push(data);
        }
        let table = build_theme_export_table(&interviews, &[], mode);
        match save_defense_proof_pack(&table, &audio_paths, &target) {
            Ok(res) => Ok(theme_save_ok(
                &res.folder,
                &res.folder,
                res.clip_count,
                res.missing_audio_count,
                res.total_duration_ms,
            )),
            Err(e) => Ok(theme_save_err(&target, &e)),
        }
    })
    .await
    .map_err(|e| format!("save failed: {e}"))?
}

#[tauri::command(async)]
pub fn open_saved_folder(folder_path: String) -> Result<(), String> {
    let dir = PathBuf::from(&folder_path);
    storage::preflight_no_network(&dir)?;
    if !dir.is_dir() {
        return Err("That saved folder could not be found.".into());
    }
    open_folder_in_shell(&dir)
}

#[tauri::command(async)]
pub fn open_job_folder(state: State<'_, AppState>) -> Result<(), String> {
    let dir = ensure_safe_jobs_root(&state.app_root)?;
    open_folder_in_shell(&dir)
}

#[tauri::command(async)]
pub fn open_notes_folder(state: State<'_, AppState>) -> Result<(), String> {
    let folder = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .notes_folder
        .clone();
    if folder.trim().is_empty() {
        let dir = ensure_safe_jobs_root(&state.app_root)?;
        return open_folder_in_shell(&dir);
    }
    let dir = PathBuf::from(&folder);
    storage::preflight_no_network(&dir)?;
    if !dir.is_dir() {
        return Err("That saved folder could not be found.".into());
    }
    open_folder_in_shell(&dir)
}

#[tauri::command(async)]
pub fn open_windows_sound_settings() -> Result<(), String> {
    open_windows_settings("ms-settings:sound")
}

/// The page with the switches that lift a blocked microphone. The sound page has none.
#[tauri::command(async)]
pub fn open_windows_microphone_settings() -> Result<(), String> {
    open_windows_settings("ms-settings:privacy-microphone")
}

fn open_windows_settings(page: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "", page])
            .spawn()
            .map_err(|e| format!("cannot open Windows Settings: {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err(format!(
            "cannot open {page}: Windows Settings is only on Windows"
        ))
    }
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum WebPage {
    Privacy,
    Support,
    FastSpeechFile,
    AccurateSpeechFile,
}

/// The page picks from fixed addresses, so nothing on screen or in an interview
/// can make Talaris open another one.
pub(super) fn web_page_url(page: WebPage) -> &'static str {
    match page {
        WebPage::Privacy => "https://talaris-app.vercel.app/privacy/",
        WebPage::Support => "https://talaris-app.vercel.app/support/",
        // The revision pinned in scripts/release-inputs.json, whose bytes are
        // the ones an import accepts.
        WebPage::FastSpeechFile => {
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin"
        }
        WebPage::AccurateSpeechFile => {
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin"
        }
    }
}

#[tauri::command(async)]
pub fn open_web_page(page: WebPage) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(web_page_url(page))
            .spawn()
            .map_err(|e| format!("cannot open {}: {e}", web_page_url(page)))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err(format!("open {} in a browser", web_page_url(page)))
    }
}

pub fn open_folder_in_shell(dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(crate::packaged::as_seen_outside(dir))
            .spawn()
            .map_err(|e| format!("cannot open {}: {e}", dir.display()))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        Err("opening folders is only configured on Windows".into())
    }
}
