use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayStatus {
    pub tooltip: String,
    pub record_label: &'static str,
}

/// What the tray says. Recording outranks an error: the panel may be closed
/// while the microphone is on, and the tray is then the only sign of it.
/// `recording` is `None` while idle, and holds what is wrong with a running one.
pub fn tray_status(recording: Option<Option<RecordingProblem>>, error: Option<&str>) -> TrayStatus {
    TrayStatus {
        tooltip: match (recording, error) {
            (Some(Some(problem)), _) => {
                format!("{}. Right-click to stop and save", stopped_heading(problem))
            }
            (Some(None), _) => "Talaris is recording. Right-click to stop".into(),
            (None, Some(message)) => format!("Talaris — {message}"),
            (None, None) => "Talaris — Offline interview transcriber".into(),
        },
        record_label: match recording {
            Some(Some(_)) => "Stop and save",
            Some(None) => "Stop recording",
            None => "Start recording",
        },
    }
}

fn stopped_heading(problem: RecordingProblem) -> &'static str {
    match problem {
        RecordingProblem::MicrophoneLost => "The microphone stopped",
        RecordingProblem::NotSaved => "Saving stopped",
    }
}

/// Follows one running recording for the tray, which has no page to poll it.
#[derive(Debug, Default)]
pub struct RecordingWatch {
    last: Option<RecordingProblem>,
}

/// What a change in a recording's health asks of the tray process.
#[derive(Debug, PartialEq, Eq)]
pub struct WatchChange {
    pub open_panel: bool,
}

impl RecordingWatch {
    /// `None` while nothing changed. A panel in front already shows the warning,
    /// so only then is it left alone. A silent microphone can come back and be
    /// lost again, which is shown again.
    pub fn seen(
        &mut self,
        problem: Option<RecordingProblem>,
        panel_in_front: bool,
    ) -> Option<WatchChange> {
        if problem == self.last {
            return None;
        }
        self.last = problem;
        Some(WatchChange {
            open_panel: problem.is_some() && !panel_in_front,
        })
    }
}

/// Ends with the recording it was started for.
fn watch_recording(app: AppHandle, job_id: String) {
    std::thread::spawn(move || {
        let mut watch = RecordingWatch::default();
        loop {
            std::thread::sleep(WATCH_EVERY);
            let Some(state) = app.try_state::<AppState>() else {
                return;
            };
            let problem = match state
                .recording
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
            {
                Some(active) if active.job_id == job_id => active.recorder.problem(),
                _ => return,
            };
            if let Some(change) = watch.seen(problem, crate::panel_is_in_front(&app)) {
                crate::sync_tray(&app);
                if change.open_panel
                    && let Err(err) = crate::warn_with_panel(&app)
                {
                    state.record_error(&app, err);
                }
            }
        }
    });
}

const WATCH_EVERY: std::time::Duration = std::time::Duration::from_millis(500);

/// Every Record press goes through here, so none goes unwatched.
pub fn start_watched_recording(
    app: &AppHandle,
    state: &AppState,
    interview_id: Option<String>,
) -> Result<AppSnapshotDto, String> {
    let snap = start_recording_inner(state, interview_id)?;
    if let Some(job_id) = snap.recording.job_id.clone() {
        watch_recording(app.clone(), job_id);
    }
    Ok(snap)
}

/// Selects the Whisper model for a new transcription job. Honors
/// `settings.listening_choice` unless the user explicitly chose another model
/// such as Tiny, Base, or Medium. Falls back to Small if Large v3 Turbo is
/// damaged or free memory is below the required headroom.
pub fn select_model_for_settings(
    settings: &Settings,
    accurate_damaged: bool,
    free_memory_bytes: Option<u64>,
) -> (&'static ModelSpec, Option<String>) {
    let explicit = find_model(&settings.model_name).unwrap_or(&models::SMALL);
    let is_listening_pair =
        explicit.file == models::SMALL.file || explicit.file == models::LARGE_V3_TURBO_Q5_0.file;
    if !is_listening_pair {
        return (explicit, None);
    }
    match settings.listening_choice {
        ListeningChoice::Fast => (&models::SMALL, None),
        ListeningChoice::Accurate => {
            if accurate_damaged {
                return (
                    &models::SMALL,
                    Some(
                        "More accurate did not pass verification. Using Fast so you can still transcribe."
                            .into(),
                    ),
                );
            }
            if !storage::has_memory_for_accurate(
                free_memory_bytes,
                storage::ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES,
            ) {
                return (
                    &models::SMALL,
                    Some(
                        "Not enough free memory for More accurate right now. Using Fast for this interview."
                            .into(),
                    ),
                );
            }
            (&models::LARGE_V3_TURBO_Q5_0, None)
        }
    }
}

/// Suggests More accurate only when its measured time for one hour is one hour or less.
#[cfg(test)]
pub fn suggested_listening_choice(accurate_seconds_per_hour: Option<u32>) -> ListeningChoice {
    match accurate_seconds_per_hour {
        Some(secs) if secs <= 3600 => ListeningChoice::Accurate,
        _ => ListeningChoice::Fast,
    }
}

/// Verifies bundled speech model checksums on a background thread during startup,
/// emits updated state, and then times this computer if it has not been.
pub fn spawn_bundled_verification(app: AppHandle) {
    std::thread::spawn(move || {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        let m_root = models_root(&state.app_root);
        let bundled = storage::bundled_speech_dir();
        let check = storage::verify_bundled_models(&m_root, bundled.as_deref());
        storage::settle_check(
            &mut state
                .bundled_check
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
            check,
        );
        state.emit_state(&app);
        wake_waiting_listens(&app, &state);
        crate::first_timing::run(&app);
    });
}

pub(super) fn reject(check: &Mutex<Option<storage::BundledModelCheck>>, spec: &ModelSpec) {
    check
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_default()
        .rejected(spec.file);
}

pub(super) fn wake_waiting_listens(app: &AppHandle, state: &AppState) {
    if let Ok(root) = ensure_safe_jobs_root(&state.app_root) {
        for job_id in crate::second_listen::waiting_for_files(&root) {
            state.second_listen.wake(app, &job_id);
        }
    }
}

pub(super) fn find_model(name: &str) -> Option<&'static ModelSpec> {
    MODELS
        .into_iter()
        .find(|m| m.name.eq_ignore_ascii_case(name))
}

pub(super) fn notify_cb(app: AppHandle) -> Arc<dyn Fn() + Send + Sync> {
    Arc::new(move || {
        if let Some(state) = app.try_state::<AppState>() {
            state.emit_state(&app);
        }
    })
}

pub fn install_completion_notifier(app: AppHandle, state: &AppState) {
    let app_for_guess = app.clone();
    state.queue.set_on_completed(Arc::new(move |job_id| {
        if let Some(state) = app_for_guess.try_state::<AppState>() {
            state.speaker_guess.wake(&app_for_guess, job_id);
            state.second_listen.wake(&app_for_guess, job_id);
        }
        if app.get_webview_window(crate::PANEL_LABEL).is_some() {
            return;
        }
        send_windows_ready_notification();
    }));
}

/// Takes no interview name: Windows can show a notification on the lock screen
/// and keeps it in its list, and interview names often name a participant.
fn send_windows_ready_notification() {
    #[cfg(windows)]
    {
        let title = "Talaris";
        let body = "A transcript is ready to read.";
        let escaped_title = title.replace('\'', "''");
        let escaped_body = body.replace('\'', "''").replace(['\r', '\n'], " ");
        // Windows drops a packaged app's notification under any name but its own.
        let app_id = crate::packaged::app_user_model_id()
            .unwrap_or_else(|| "Talaris".into())
            .replace('\'', "''");
        let script = format!(
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; \
             $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); \
             $texts = $xml.GetElementsByTagName('text'); \
             $texts.Item(0).AppendChild($xml.CreateTextNode('{escaped_title}')) > $null; \
             $texts.Item(1).AppendChild($xml.CreateTextNode('{escaped_body}')) > $null; \
             $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
             [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{app_id}').Show($toast)"
        );
        let _ = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                &script,
            ])
            .spawn();
    }
}

pub fn start_recording_inner(
    state: &AppState,
    interview_id: Option<String>,
) -> Result<AppSnapshotDto, String> {
    {
        let g = state.recording.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_some() {
            return Err("a recording is already in progress".into());
        }
    }
    let preferred_device = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .input_device
        .clone();
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let (job_id, job_dir, manifest) = create_job_dir(&j_root, interview_id.as_deref())?;
    let recorder = match MicRecorder::start_with_device(&job_dir, preferred_device.as_deref()) {
        Ok(r) => r,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&job_dir);
            return Err(e.to_string());
        }
    };
    *state.saved_banner.lock().unwrap_or_else(|e| e.into_inner()) = None;
    state.drop_tray_failure();
    *state.recording.lock().unwrap_or_else(|e| e.into_inner()) = Some(ActiveRecording {
        job_id,
        interview_id: manifest.name().to_string(),
        job_dir,
        recorder,
    });
    state.second_listen.stop(None);
    state.timing.stop();
    Ok(state.snapshot())
}

/// The panel reads the cause, the time and the next name back out of these
/// words (`parseStoppedPart`).
pub(super) fn stop_failure_message(
    error: &talaris_core::Error,
    stopped_at_ms: u64,
    interview_id: &str,
) -> String {
    let at = export::clock(stopped_at_ms);
    let next = talaris_core::recording::next_part_name(interview_id);
    // `Error::Device` is raised only once the audio has been saved whole.
    // Anything else is the writer's, and may have lost the end of it.
    if matches!(error, talaris_core::Error::Device(_)) {
        format!(
            "The microphone stopped at {at}. Everything up to then is saved. The rest becomes {next}."
        )
    } else {
        format!(
            "Saving stopped at {at}. What was saved before then is kept. Check the free space on this PC. The rest becomes {next}."
        )
    }
}

pub(super) fn is_unfinished(job_dir: &Path) -> bool {
    let state_path = job_dir.join(STATE_FILE);
    state_path.is_file()
        && read_json::<RecordingState>(&state_path)
            .is_ok_and(|s| s.status == RecordingStatus::Recording)
}

/// Makes the repair a restart would make, so a stop that could not save does not
/// leave its interview waiting for one. A job still being recorded holds its
/// lock and is refused untouched.
pub(super) fn repair_unfinished(job_dir: &Path) -> Result<(), String> {
    if !is_unfinished(job_dir) {
        return Ok(());
    }
    recover_job(job_dir).map_err(|_| {
        "This recording could not be repaired yet. If this PC is low on space, free some and try again."
    })?;
    if is_unfinished(job_dir) {
        return Err("the recording is still active; stop or recover it first".into());
    }
    Ok(())
}

pub fn stop_recording_inner(
    state: &AppState,
    app: Option<&AppHandle>,
) -> Result<AppSnapshotDto, String> {
    // Lock `active_exports` before `recording` (same order as `try_reserve_job_op`)
    // so the reservation covers the job from before taking the recorder through enqueue.
    let taken = {
        let mut ops = state
            .active_exports
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut rec = state.recording.lock().unwrap_or_else(|e| e.into_inner());
        rec.take().map(|active| {
            ops.insert(active.job_id.clone());
            let guard = BusyExportGuard {
                active_exports: state.active_exports.clone(),
                job_id: active.job_id.clone(),
            };
            (active, guard)
        })
    };
    let Some((active, _guard)) = taken else {
        return Ok(state.snapshot());
    };
    let stopped_at_ms = active.recorder.duration_ms();
    let stop_result = active.recorder.stop();
    match stop_result {
        Ok(st) => {
            let banner = format!(
                "Saved {} ({}). Queued for background transcription.",
                active.interview_id,
                export::clock(st.duration_ms)
            );
            *state.saved_banner.lock().unwrap_or_else(|e| e.into_inner()) = Some(banner);
            if let Some(app_handle) = app
                && let Ok(j_root) = ensure_safe_jobs_root(&state.app_root)
            {
                let _ = state.queue.enqueue(
                    j_root,
                    active.job_id,
                    state.engine_factory(),
                    notify_cb(app_handle.clone()),
                );
            }
            Ok(state.snapshot())
        }
        Err(e) => {
            // The writer has ended and let go of the job. A disk still too full
            // refuses the repair, which Transcribe then makes, so the stop's own
            // words stand either way.
            let _ = repair_unfinished(&active.job_dir);
            let msg = stop_failure_message(&e, stopped_at_ms, &active.interview_id);
            *state.saved_banner.lock().unwrap_or_else(|e| e.into_inner()) = None;
            Err(msg)
        }
    }
}

pub fn mark_moment_inner(state: &AppState) -> Result<AppSnapshotDto, String> {
    let (job_dir, offset_ms) = {
        let g = state.recording.lock().unwrap_or_else(|e| e.into_inner());
        let Some(active) = g.as_ref() else {
            return Err("no recording is active to mark".into());
        };
        (active.job_dir.clone(), active.recorder.duration_ms())
    };
    append_mark(&job_dir, offset_ms).map_err(|e| e.to_string())?;
    Ok(state.snapshot())
}

#[tauri::command]
pub fn get_snapshot(state: State<'_, AppState>) -> AppSnapshotDto {
    state.snapshot()
}

#[tauri::command]
pub fn get_recording_status(state: State<'_, AppState>) -> RecordingStatusDto {
    state.recording_status()
}

#[tauri::command]
pub fn dismiss_recovery(app: AppHandle, state: State<'_, AppState>) {
    state
        .recovery
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    state.emit_state(&app);
}

#[tauri::command]
pub fn hide_panel(app: AppHandle) {
    crate::destroy_panel_window(&app);
}

#[tauri::command]
pub fn set_glass_pieces(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    pieces: Vec<GlassPiece>,
) {
    if window.label() != crate::PANEL_LABEL {
        return;
    }
    if let Some(controller) = state
        .desktop_glass
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        controller.update_pieces(pieces);
        return;
    }
    // The solid panel still needs a window region, but no capture or shader thread.
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        crate::desktop_glass::fit_panel_to_pieces(
            windows::Win32::Foundation::HWND(hwnd.0),
            &pieces,
        );
    }
}

#[tauri::command]
pub fn get_glass_status(state: State<'_, AppState>) -> GlassLayerStatus {
    if let Some(controller) = state
        .desktop_glass
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        controller.status()
    } else {
        GlassLayerStatus {
            active: false,
            mode: if cfg!(windows) {
                "frosted".into()
            } else {
                "solid".into()
            },
            reason: None,
            renders: 0,
            skipped_frames: 0,
            dpi_scale: 1.0,
        }
    }
}

#[tauri::command]
pub async fn open_review_window(
    app: AppHandle,
    job_id: Option<String>,
    ask: Option<bool>,
) -> Result<(), String> {
    crate::show_review_window(&app, job_id, ask.unwrap_or(false))
}

/// Shows the panel on the page that repairs a speech file.
#[tauri::command]
pub async fn open_speech_page(
    app: AppHandle,
    state: State<'_, AppState>,
    page: String,
) -> Result<(), String> {
    *state.asked_page.lock().unwrap_or_else(|e| e.into_inner()) = Some(page);
    crate::show_panel_window(&app)?;
    // A new panel is not listening yet and takes the page as it starts.
    let _ = app.emit_to(crate::PANEL_LABEL, "talaris://open-page", ());
    Ok(())
}

#[tauri::command]
pub fn take_asked_page(state: State<'_, AppState>) -> Option<String> {
    state
        .asked_page
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
}

#[tauri::command]
pub fn close_review_window(app: AppHandle) {
    crate::destroy_review_window(&app);
}

#[tauri::command]
pub fn start_recording(
    app: AppHandle,
    state: State<'_, AppState>,
    interview_id: Option<String>,
) -> Result<AppSnapshotDto, String> {
    state.clear_error(&app);
    let snap = start_watched_recording(&app, &state, interview_id)?;
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

/// A failure is shown once: a panel closed and opened again starts clean.
#[tauri::command]
pub fn tray_failure_taken(state: State<'_, AppState>) {
    state.drop_tray_failure();
}

#[tauri::command]
pub fn stop_recording(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppSnapshotDto, String> {
    // A failed stop has still let go of the recorder, so the tray and the panel
    // are told either way.
    let snap = stop_recording_inner(&state, Some(&app)).inspect_err(|_| state.emit_state(&app))?;
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

#[tauri::command]
pub fn mark_moment(app: AppHandle, state: State<'_, AppState>) -> Result<AppSnapshotDto, String> {
    let snap = mark_moment_inner(&state)?;
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn import_audio_file(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    enqueue: bool,
) -> Result<AppSnapshotDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    vault::check_writable(&j_root).map_err(|e| e.to_string())?;
    let final_id = storage::next_job_id();
    // Hold the per-job reservation from before rename through optional enqueue so
    // portable export cannot see a newly renamed import as idle.
    let guard = state.try_reserve_job_op(&final_id, false)?;
    let task_id = final_id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let src = PathBuf::from(&path);
        // Decode into a hidden `.importing-*` sibling so incomplete imports
        // never appear in the job list or recovery scan.
        let stage_id = format!(".importing-{}", storage::next_job_id());
        let stage_dir = j_root.join(&stage_id);
        fs::create_dir(&stage_dir).map_err(|e| format!("{}: {e}", stage_dir.display()))?;
        let final_dir = j_root.join(&task_id);
        let result = (|| -> Result<(), String> {
            let neutral = storage::neutral_interview_id_for(&task_id);
            Manifest::create(&stage_dir, &neutral).map_err(|e| e.to_string())?;
            import_audio(&src, &new_audio_path(&stage_dir)).map_err(|e| e.to_string())?;
            fs::rename(&stage_dir, &final_dir).map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(err) = result {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(err);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("import task failed: {e}"))??;
    if enqueue {
        let j_root = ensure_safe_jobs_root(&state.app_root)?;
        let _ = state.queue.enqueue(
            j_root,
            final_id,
            state.engine_factory(),
            notify_cb(app.clone()),
        );
    }
    drop(guard);
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct VoiceNoteInputDto {
    pub path: String,
    pub sender: VoiceNoteSender,
}

#[derive(Debug, Clone, Serialize)]
pub struct VoiceNoteFailureDto {
    pub file_name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct VoiceNotesImportResultDto {
    pub snapshot: AppSnapshotDto,
    pub joined_count: usize,
    pub failures: Vec<VoiceNoteFailureDto>,
}

#[tauri::command]
pub async fn import_voice_notes(
    app: AppHandle,
    state: State<'_, AppState>,
    notes: Vec<VoiceNoteInputDto>,
    enqueue: bool,
) -> Result<VoiceNotesImportResultDto, String> {
    if notes.is_empty() {
        return Err("no voice notes selected".into());
    }
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    vault::check_writable(&j_root).map_err(|e| e.to_string())?;
    let final_id = storage::next_job_id();
    let guard = state.try_reserve_job_op(&final_id, false)?;
    let task_id = final_id.clone();

    let (joined_count, failures) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(usize, Vec<VoiceNoteFailureDto>), String> {
            let stage_id = format!(".importing-{}", storage::next_job_id());
            let stage_dir = j_root.join(&stage_id);
            fs::create_dir(&stage_dir).map_err(|e| format!("{}: {e}", stage_dir.display()))?;
            let final_dir = j_root.join(&task_id);

            let mut valid: Vec<(PathBuf, VoiceNoteSender)> = Vec::new();
            let mut failures: Vec<VoiceNoteFailureDto> = Vec::new();

            // Check each note individually first so one bad note never blocks the others.
            for item in notes {
                let src = PathBuf::from(&item.path);
                let file_name = src
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&item.path)
                    .to_string();
                match probe_audio(&src) {
                    Ok(_) => valid.push((src, item.sender)),
                    Err(err) => {
                        failures.push(VoiceNoteFailureDto {
                            file_name,
                            reason: err.to_string(),
                        });
                    }
                }
            }

            if valid.is_empty() {
                let _ = fs::remove_dir_all(&stage_dir);
                return Ok((0, failures));
            }

            let result = (|| -> Result<usize, String> {
                let neutral = storage::neutral_interview_id_for(&task_id);
                Manifest::create(&stage_dir, &neutral).map_err(|e| e.to_string())?;
                let entries = join_voice_notes(&valid, &new_audio_path(&stage_dir))
                    .map_err(|e| e.to_string())?;
                save_voice_notes(&stage_dir, &entries).map_err(|e| e.to_string())?;
                let count = entries.len();
                fs::rename(&stage_dir, &final_dir).map_err(|e| e.to_string())?;
                Ok(count)
            })();
            match result {
                Ok(count) => Ok((count, failures)),
                Err(err) => {
                    let _ = fs::remove_dir_all(&stage_dir);
                    Err(err)
                }
            }
        },
    )
    .await
    .map_err(|e| format!("voice note import failed: {e}"))??;

    if enqueue && joined_count > 0 {
        let j_root = ensure_safe_jobs_root(&state.app_root)?;
        let _ = state.queue.enqueue(
            j_root,
            final_id,
            state.engine_factory(),
            notify_cb(app.clone()),
        );
    }
    drop(guard);
    let snapshot = state.snapshot();
    state.emit_snapshot(&app, &snapshot);
    Ok(VoiceNotesImportResultDto {
        snapshot,
        joined_count,
        failures,
    })
}

#[tauri::command]
pub fn enqueue_transcription(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<AppSnapshotDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    if state
        .recording
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|r| r.job_id == job_id)
    {
        return Err("stop recording before transcribing this job".into());
    }
    repair_unfinished(&dir)?;
    if !audio_path(&dir).is_file() {
        return Err("this job has no audio file to transcribe".into());
    }
    state.queue.enqueue(
        j_root,
        job_id,
        state.engine_factory(),
        notify_cb(app.clone()),
    )?;
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

#[tauri::command]
pub fn set_queue_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: QueueMode,
) -> Result<AppSnapshotDto, String> {
    {
        let mut s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        s.mode = mode;
        s.save(&state.app_root)?;
    }
    state.queue.set_mode(mode);
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

#[tauri::command]
pub fn pause_queue(app: AppHandle, state: State<'_, AppState>) -> AppSnapshotDto {
    state.queue.pause();
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    snap
}

pub fn resume_queue_inner(app: &AppHandle, state: &AppState) -> Result<AppSnapshotDto, String> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let _resume_guard = if let Some(paused_id) = state.queue.snapshot().paused_job_id {
        let guard = state.try_reserve_job_op(&paused_id, false)?;
        if let Err(err) = resolve_job_dir(&j_root, &paused_id) {
            state
                .queue
                .detach_deleted(&paused_id, j_root, notify_cb(app.clone()));
            return Err(err);
        }
        if !j_root.join(&paused_id).is_dir() {
            state
                .queue
                .detach_deleted(&paused_id, j_root, notify_cb(app.clone()));
            let snap = state.snapshot();
            state.emit_snapshot(app, &snap);
            return Err("the paused job was deleted; remaining jobs can now run".into());
        }
        Some(guard)
    } else {
        None
    };
    state
        .queue
        .resume(j_root, state.engine_factory(), notify_cb(app.clone()));
    drop(_resume_guard);
    let snap = state.snapshot();
    state.emit_snapshot(app, &snap);
    Ok(snap)
}

#[tauri::command]
pub fn resume_queue(app: AppHandle, state: State<'_, AppState>) -> Result<AppSnapshotDto, String> {
    resume_queue_inner(&app, &state)
}

#[tauri::command]
pub fn cancel_queue(app: AppHandle, state: State<'_, AppState>) -> AppSnapshotDto {
    state.queue.cancel();
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    snap
}

#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    mut settings: Settings,
) -> Result<AppSnapshotDto, String> {
    settings.normalize();
    settings.validate()?;
    let (prev_wake, prev_mark, prev_glass) = {
        let s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        (
            s.wake_shortcut.clone(),
            s.mark_shortcut.clone(),
            s.desktop_glass,
        )
    };
    let next_glass = settings.desktop_glass;
    crate::register_shortcuts_with_rollback(
        &app,
        &settings.wake_shortcut,
        &settings.mark_shortcut,
        Some((&prev_wake, &prev_mark)),
    )?;
    let saved = {
        let mut current = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        settings.keep_measured(&current);
        let saved = settings.save(&state.app_root);
        if saved.is_ok() {
            *current = settings.clone();
        }
        saved
    };
    if let Err(save_err) = saved {
        let rollback = crate::register_shortcuts_with_rollback(&app, &prev_wake, &prev_mark, None);
        return match rollback {
            Ok(()) => Err(save_err),
            Err(rb_err) => Err(format!("{save_err} (shortcut rollback failed: {rb_err})")),
        };
    }
    state.queue.set_mode(settings.mode);
    // My words may now hide something a share still holds.
    state.asks.prune();
    state.clear_error(&app);
    if prev_glass != next_glass && app.get_webview_window(crate::PANEL_LABEL).is_some() {
        let _ = crate::reopen_panel_window(&app);
    }
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}
