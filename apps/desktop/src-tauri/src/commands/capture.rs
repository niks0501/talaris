use super::*;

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
) -> Result<AppSnapshotDto, Plain> {
    let snap = start_recording_inner(state, interview_id)?;
    if let Some(job_id) = snap.recording.job_id.clone() {
        watch_recording(app.clone(), job_id);
    }
    Ok(snap)
}

const DAMAGED_USING_FAST: Plain =
    plain!("More accurate did not pass verification. Using Fast so you can still transcribe.");
const SHORT_USING_FAST: Plain =
    plain!("Not enough free memory for More accurate right now. Using Fast for this interview.");

/// The same notice for a PC that has no Fast file to fall back on.
pub(super) fn without_fast(notice: Plain) -> Plain {
    if notice == DAMAGED_USING_FAST {
        plain!("More accurate did not pass verification.")
    } else if notice == SHORT_USING_FAST {
        plain!("Not enough free memory for More accurate right now.")
    } else {
        notice
    }
}

/// Selects the Whisper model for a new transcription job. Honors
/// `settings.listening_choice` unless the user explicitly chose another model
/// such as Tiny, Base, or Medium. Falls back to Small if Large v3 Turbo is
/// damaged or free memory is below the required headroom.
pub fn select_model_for_settings(
    settings: &Settings,
    accurate_damaged: bool,
    free_memory_bytes: Option<u64>,
) -> (&'static ModelSpec, Option<Plain>) {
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
                return (&models::SMALL, Some(DAMAGED_USING_FAST));
            }
            if !storage::has_memory_for_accurate(
                free_memory_bytes,
                storage::ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES,
            ) {
                return (&models::SMALL, Some(SHORT_USING_FAST));
            }
            (&models::LARGE_V3_TURBO_Q5_0, None)
        }
    }
}

/// Verifies bundled speech model checksums on a background thread during startup,
/// emits updated state, and then times this computer if it has not been.
pub fn spawn_bundled_verification(app: AppHandle) {
    let activity = app
        .try_state::<AppState>()
        .map(|state| state.startup_work.enter());
    std::thread::spawn(move || {
        let _activity = activity;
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
            let queue = state.queue.snapshot();
            if let Some(id) = queue.active_job_id.or(queue.paused_job_id) {
                state.refresh_row(&id, None);
            }
            state.emit_state(&app);
        }
    })
}

pub fn install_completion_notifier(app: AppHandle, state: &AppState) {
    let app_for_guess = app.clone();
    state.queue.set_on_completed(Arc::new(move |job_id| {
        if let Some(state) = app_for_guess.try_state::<AppState>() {
            state.refresh_row(job_id, None);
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
        // WHY: Windows drops a packaged app's notification under any name but its own.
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
) -> Result<AppSnapshotDto, Plain> {
    {
        let g = state.recording.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_some() {
            return Err(plain!("A recording is already in progress."));
        }
    }
    drop(state.mic_test.end());
    let preferred_device = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .input_device
        .clone();
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let name = interview_id
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| storage::next_numbered_name(&j_root, "Recording"));
    let (job_id, job_dir, manifest) = create_job_dir(&j_root, Some(&name))?;
    let recorder = match MicRecorder::start_with_device(&job_dir, preferred_device.as_deref()) {
        Ok(r) => r,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&job_dir);
            return Err(e.into());
        }
    };
    state.set_saved_notice(None, None);
    state.drop_tray_failure();
    let id = job_id.clone();
    *state.recording.lock().unwrap_or_else(|e| e.into_inner()) = Some(ActiveRecording {
        job_id,
        interview_id: manifest.name().to_string(),
        job_dir,
        recorder,
    });
    // WHY: A test asked for while the recorder was opening saw no recording yet.
    drop(state.mic_test.end());
    state.refresh_row(&id, None);
    state.second_listen.stop(None);
    state.timing.stop();
    Ok(state.snapshot())
}

/// The panel reads the cause, the time and the next name back out of these
/// words (`parseStoppedPart`).
pub(super) fn stop_failure_message(
    error: &talaris_core::Error,
    stopped_at_ms: u64,
    manifest: Option<&Manifest>,
) -> Plain {
    let at = ClockTime(stopped_at_ms);
    let stopped = if matches!(error, talaris_core::Error::Device(_)) {
        plain!(
            "The microphone stopped at {}. Everything up to then is saved.",
            at
        )
    } else {
        plain!(
            "Saving stopped at {}. What was saved before then is kept. Check the free space on this PC.",
            at
        )
    };
    match manifest {
        Some(manifest) => plain!(
            "{} The rest becomes {}.",
            stopped,
            InterviewName::next_part(manifest)
        ),
        None => stopped,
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
pub(super) fn repair_unfinished(job_dir: &Path) -> Result<(), Plain> {
    if !is_unfinished(job_dir) {
        return Ok(());
    }
    recover_job(job_dir).map_err(|_| {
        plain!(
            "This recording could not be repaired yet. If this PC is low on space, free some and try again."
        )
    })?;
    if is_unfinished(job_dir) {
        return Err(plain!(
            "The recording is still active. Stop or recover it first."
        ));
    }
    Ok(())
}

pub(super) fn enqueue_saved(
    state: &AppState,
    app: &AppHandle,
    job_id: String,
) -> Result<(), Plain> {
    let root = ensure_safe_jobs_root(&state.app_root).map_err(|_| {
        plain!("The recording was saved. Talaris could not reopen the interviews folder.")
    })?;
    state
        .queue
        .enqueue(root, job_id, state.engine_factory(), notify_cb(app.clone()))
        .map_err(|_| {
            plain!("The recording was saved. Transcription is paused or stopped. Choose Go on to resume.")
        })
}

pub fn stop_recording_inner(
    state: &AppState,
    app: Option<&AppHandle>,
) -> Result<AppSnapshotDto, Plain> {
    let taken = {
        let (mut ops, mut rec) = state.lock_ops_then_recording();
        rec.take().map(|active| {
            ops.insert(active.job_id.clone(), Hold::Exclusive);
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
    state.refresh_row(&active.job_id, None);
    match stop_result {
        Ok(st) => {
            state.drop_tray_failure();
            let mut banner = format!(
                "Saved {} ({}).",
                active.interview_id,
                export::clock(st.duration_ms)
            );
            if let Some(app_handle) = app {
                enqueue_saved(state, app_handle, active.job_id.clone())?;
                banner.push_str(" Queued for background transcription.");
            }
            state.set_saved_notice(Some(banner), Some(active.job_id));
            Ok(state.snapshot())
        }
        Err(e) => {
            let _ = repair_unfinished(&active.job_dir);
            state.rescan();
            let manifest = Manifest::load(&active.job_dir).ok();
            let msg = stop_failure_message(&e, stopped_at_ms, manifest.as_ref());
            state.set_saved_notice(None, None);
            Err(msg)
        }
    }
}

pub fn mark_moment_inner(state: &AppState) -> Result<AppSnapshotDto, Plain> {
    let (id, job_dir, offset_ms) = {
        let g = state.recording.lock().unwrap_or_else(|e| e.into_inner());
        let Some(active) = g.as_ref() else {
            return Err(plain!("There is no recording to mark."));
        };
        (
            active.job_id.clone(),
            active.job_dir.clone(),
            active.recorder.duration_ms(),
        )
    };
    append_mark(&job_dir, offset_ms).map_err(Plain::from)?;
    state.refresh_row(&id, None);
    Ok(state.snapshot())
}

#[tauri::command(async)]
pub fn get_snapshot(state: State<'_, AppState>) -> AppSnapshotDto {
    state.snapshot()
}

#[tauri::command(async)]
pub fn get_recording_status(state: State<'_, AppState>) -> RecordingStatusDto {
    state.recording_status()
}

#[tauri::command(async)]
pub fn dismiss_recovery(app: AppHandle, state: State<'_, AppState>) {
    state
        .recovery
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    state.emit_state(&app);
}

#[tauri::command(async)]
pub fn hide_panel(app: AppHandle) {
    crate::destroy_panel_window(&app);
}

#[tauri::command]
pub fn set_glass_pieces(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    pieces: Vec<GlassPiece>,
    pixel_scale: Option<f32>,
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
        controller.update_pieces(pieces, pixel_scale);
        return;
    }
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        crate::desktop_glass::fit_panel_to_pieces(
            windows::Win32::Foundation::HWND(hwnd.0),
            &pieces,
            pixel_scale,
        );
    }
}

#[tauri::command]
pub async fn open_review_window(
    app: AppHandle,
    job_id: Option<String>,
    ask: Option<bool>,
) -> Result<(), Plain> {
    crate::show_review_window(&app, job_id, ask.unwrap_or(false))
}

#[tauri::command]
pub async fn open_review_at_word(
    app: AppHandle,
    job_id: String,
    first_word: usize,
) -> Result<(), Plain> {
    crate::show_review_window_at_word(&app, job_id, first_word)
}

/// Shows the panel on the page that repairs a speech file.
#[tauri::command]
pub async fn open_speech_page(
    app: AppHandle,
    state: State<'_, AppState>,
    page: SpeechPage,
) -> Result<(), Plain> {
    *state.asked_page.lock().unwrap_or_else(|e| e.into_inner()) = Some(page);
    crate::show_panel_window(&app)?;
    let _ = app.emit_to(crate::PANEL_LABEL, "talaris://open-page", ());
    Ok(())
}

#[tauri::command(async)]
pub fn take_asked_page(state: State<'_, AppState>) -> Option<SpeechPage> {
    state
        .asked_page
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
}

#[tauri::command]
pub fn start_recording(
    app: AppHandle,
    state: State<'_, AppState>,
    interview_id: Option<String>,
) -> Result<AppSnapshotDto, Plain> {
    state.clear_error(&app);
    let snap = start_watched_recording(&app, &state, interview_id)?;
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

/// A failure is shown once: a panel closed and opened again starts clean.
#[tauri::command(async)]
pub fn tray_failure_taken(state: State<'_, AppState>) {
    state.drop_tray_failure();
}

#[tauri::command]
pub fn stop_recording(app: AppHandle, state: State<'_, AppState>) -> Result<AppSnapshotDto, Plain> {
    let snap = stop_recording_inner(&state, Some(&app)).inspect_err(|_| state.emit_state(&app))?;
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

#[tauri::command]
pub fn mark_moment(app: AppHandle, state: State<'_, AppState>) -> Result<AppSnapshotDto, Plain> {
    let snap = mark_moment_inner(&state)?;
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}

pub(super) fn create_import_manifest(
    root: &Path,
    dir: &Path,
    id: &str,
    custom_name: Option<&str>,
) -> Result<(), Plain> {
    Manifest::create(dir, &storage::neutral_interview_id_for(id)).map_err(Plain::from)?;
    let name = custom_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| storage::next_numbered_name(root, "Recording"));
    Manifest::update(dir, |m| m.display_name = Some(name)).map_err(Plain::from)?;
    Ok(())
}

async fn import_single_audio(
    app: &AppHandle,
    state: &AppState,
    path: String,
    enqueue: bool,
) -> Result<(AppSnapshotDto, String), Plain> {
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    vault::check_writable(&j_root).map_err(Plain::from)?;
    let final_id = storage::next_job_id();
    let guard = state.try_reserve_job_op(&final_id, false)?;
    let task_id = final_id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), Plain> {
        let src = PathBuf::from(&path);
        let stage_id = format!(".importing-{}", storage::next_job_id());
        let stage_dir = j_root.join(&stage_id);
        fs::create_dir(&stage_dir).map_err(Plain::from)?;
        let final_dir = j_root.join(&task_id);
        let result = (|| -> Result<(), Plain> {
            create_import_manifest(&j_root, &stage_dir, &task_id, None)?;
            import_audio(&src, &new_audio_path(&stage_dir)).map_err(|error| match error {
                talaris_core::Error::Audio(_) => voice_note_failure(path.clone(), &error).message,
                other => Plain::from(other),
            })?;
            fs::rename(&stage_dir, &final_dir).map_err(Plain::from)?;
            Ok(())
        })();
        if let Err(err) = result {
            // reason: Cleanup after a failed import must not hide the import error.
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(err);
        }
        Ok(())
    })
    .await
    .map_err(|_| Plain::general())??;
    state.rescan();
    if enqueue {
        enqueue_saved(state, app, final_id.clone()).inspect_err(|_| state.emit_state(app))?;
    }
    drop(guard);
    let snap = state.snapshot();
    state.emit_snapshot(app, &snap);
    Ok((snap, final_id))
}

#[tauri::command]
pub async fn import_audio_file(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    enqueue: bool,
) -> Result<AppSnapshotDto, Plain> {
    let (snap, _) = import_single_audio(&app, &state, path, enqueue).await?;
    Ok(snap)
}

#[tauri::command]
pub async fn import_audio_named(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    enqueue: bool,
) -> Result<String, Plain> {
    let (_, job_id) = import_single_audio(&app, &state, path, enqueue).await?;
    Ok(job_id)
}

#[tauri::command(async)]
pub fn suggest_name_from_filename(path: String) -> Option<String> {
    talaris_core::naming::suggest_name_from_filename(&path)
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, serde::Deserialize)]
pub struct VoiceNoteInputDto {
    pub path: String,
    pub sender: VoiceNoteSender,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct VoiceNoteFailureDto {
    pub file_name: String,
    pub reason: VoiceNoteFault,
    pub message: Plain,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum VoiceNoteFault {
    Empty,
    CutOff,
    NoSound,
    Unreadable,
}

/// Why a voice note was left out, in words that name it.
pub(super) fn voice_note_failure(
    file_name: String,
    error: &talaris_core::Error,
) -> VoiceNoteFailureDto {
    let said = error.to_string().to_lowercase();
    let any = |words: &[&str]| words.iter().any(|word| said.contains(word));
    let name = FileName::of(Path::new(&file_name));
    let (reason, message) = if any(&["empty", "0 bytes", "zero byte"]) {
        let message = plain!(
            "{} is empty. Play it once in the chat app, save it again, then drop it here.",
            name
        );
        (VoiceNoteFault::Empty, message)
    } else if any(&[
        "cut-off",
        "cut off",
        "truncat",
        "unexpected eof",
        "incomplete",
        "premature",
    ]) {
        let message = plain!(
            "{} was cut off before it finished saving. Download it again, then drop it here.",
            name
        );
        (VoiceNoteFault::CutOff, message)
    } else if any(&["no audio", "no sound", "no track"]) {
        let message = plain!(
            "{} has no sound in it. Check the original file in the chat app before trying again.",
            name
        );
        (VoiceNoteFault::NoSound, message)
    } else {
        let message = plain!(
            "{} is a kind Talaris cannot read. Save it again as MP4, M4A, or Opus, then drop it here.",
            name
        );
        (VoiceNoteFault::Unreadable, message)
    };
    VoiceNoteFailureDto {
        file_name,
        reason,
        message,
    }
}

#[cfg_attr(test, derive(ts_rs::TS))]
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
    name: Option<String>,
) -> Result<VoiceNotesImportResultDto, Plain> {
    if notes.is_empty() {
        return Err(plain!("Choose at least one voice note."));
    }
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    vault::check_writable(&j_root).map_err(Plain::from)?;
    let final_id = storage::next_job_id();
    let guard = state.try_reserve_job_op(&final_id, false)?;
    let task_id = final_id.clone();

    let (joined_count, failures) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(usize, Vec<VoiceNoteFailureDto>), Plain> {
            let stage_id = format!(".importing-{}", storage::next_job_id());
            let stage_dir = j_root.join(&stage_id);
            fs::create_dir(&stage_dir).map_err(Plain::from)?;
            let final_dir = j_root.join(&task_id);

            let mut valid: Vec<(PathBuf, VoiceNoteSender)> = Vec::new();
            let mut failures: Vec<VoiceNoteFailureDto> = Vec::new();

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
                        failures.push(voice_note_failure(file_name, &err));
                    }
                }
            }

            if valid.is_empty() {
                let _ = fs::remove_dir_all(&stage_dir);
                return Ok((0, failures));
            }

            let result = (|| -> Result<usize, Plain> {
                create_import_manifest(&j_root, &stage_dir, &task_id, name.as_deref())?;
                let entries =
                    join_voice_notes(&valid, &new_audio_path(&stage_dir)).map_err(Plain::from)?;
                save_voice_notes(&stage_dir, &entries).map_err(Plain::from)?;
                let count = entries.len();
                fs::rename(&stage_dir, &final_dir).map_err(Plain::from)?;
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
    .map_err(|_| Plain::general())??;

    if joined_count > 0 {
        state.rescan();
    }
    if enqueue && joined_count > 0 {
        enqueue_saved(&state, &app, final_id).inspect_err(|_| state.emit_state(&app))?;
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
) -> Result<AppSnapshotDto, Plain> {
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
        return Err(plain!("Stop recording before transcribing this interview."));
    }
    if is_unfinished(&dir) {
        repair_unfinished(&dir)?;
        state.rescan();
    }
    if !audio_path(&dir).is_file() {
        return Err(plain!("This interview has no sound to transcribe."));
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
) -> Result<AppSnapshotDto, Plain> {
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

pub fn resume_queue_inner(app: &AppHandle, state: &AppState) -> Result<AppSnapshotDto, Plain> {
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
            return Err(plain!(
                "The paused interview was deleted. The others can now run."
            ));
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
pub fn resume_queue(app: AppHandle, state: State<'_, AppState>) -> Result<AppSnapshotDto, Plain> {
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
) -> Result<AppSnapshotDto, Plain> {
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
    let words_changed = current_my_words(&state) != settings.my_words;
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
        // reason: The person is told the save failed; a failed rollback adds nothing they can act on.
        let _ = crate::register_shortcuts_with_rollback(&app, &prev_wake, &prev_mark, None);
        return Err(save_err);
    }
    state.queue.set_mode(settings.mode);
    if words_changed {
        state.rescan();
    }
    state.asks.prune();
    state.clear_error(&app);
    if prev_glass != next_glass && app.get_webview_window(crate::PANEL_LABEL).is_some() {
        let _ = crate::reopen_panel_window(&app);
    }
    let snap = state.snapshot();
    state.emit_snapshot(&app, &snap);
    Ok(snap)
}
