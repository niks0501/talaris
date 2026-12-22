use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use talaris_core::audio::{import_audio, samples_to_ms, wav_len};
use talaris_core::engine::TranscriptionEngine;
use talaris_core::export::{self, ExportFormat};
use talaris_core::manifest::Manifest;
use talaris_core::marks::{Mark, append_mark, load_marks};
use talaris_core::models::{self, MODELS, ModelSpec};
use talaris_core::playback::{self, Playback};
use talaris_core::recording::{AUDIO_FILE, MicRecorder, recover_unfinished};
use talaris_core::transcript::{RAW_FILE, Review};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::clipboard::{self, CopyResultDto};
use crate::queue::{EngineFactory, QueueSnapshotDto, TranscriptionQueue};
use crate::settings::{QueueMode, Settings};
use crate::storage::{
    self, JobSummaryDto, RecoveryItemDto, create_job_dir, default_interview_id, jobs_root,
    models_root, resolve_job_dir,
};

pub struct ActiveRecording {
    pub job_id: String,
    pub interview_id: String,
    pub job_dir: PathBuf,
    pub recorder: MicRecorder,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordingStatusDto {
    pub active: bool,
    pub job_id: Option<String>,
    pub interview_id: Option<String>,
    pub duration_ms: u64,
    pub saved_banner: Option<String>,
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppSnapshotDto {
    pub settings: Settings,
    pub recording: RecordingStatusDto,
    pub queue: QueueSnapshotDto,
    pub recovery: Vec<RecoveryItemDto>,
    pub jobs: Vec<JobSummaryDto>,
    pub jobs_root: String,
    pub models_root: String,
    pub jobs_root_sync_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TurnDto {
    pub index: usize,
    pub first_word: usize,
    pub last_word: usize,
    pub speaker: Option<String>,
    pub participant_code: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub boundary_ms_after: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HighlightDto {
    pub index: usize,
    pub first: usize,
    pub last: usize,
    pub checked: bool,
    pub text: String,
    pub speaker: Option<String>,
    pub participant_code: Option<String>,
    pub time_range: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct JobDetailDto {
    pub job_id: String,
    pub interview_id: String,
    pub duration_ms: u64,
    pub has_audio: bool,
    pub has_raw_transcript: bool,
    pub marks: Vec<Mark>,
    pub turns: Vec<TurnDto>,
    pub highlights: Vec<HighlightDto>,
    pub participant_codes: BTreeMap<String, String>,
    pub speakers: Vec<String>,
    pub last_export_format: Option<ExportFormat>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelInfoDto {
    pub name: String,
    pub file: String,
    pub size: u64,
    pub sha256: String,
    pub installed: bool,
    pub installed_path: Option<String>,
}

pub struct AppState {
    pub app_root: PathBuf,
    pub settings: Mutex<Settings>,
    pub recording: Mutex<Option<ActiveRecording>>,
    pub saved_banner: Mutex<Option<String>>,
    pub recovery: Mutex<Vec<RecoveryItemDto>>,
    pub queue: TranscriptionQueue,
    pub playback: Mutex<Option<Playback>>,
    pub quitting: std::sync::atomic::AtomicBool,
}

impl AppState {
    pub fn new(app_root: PathBuf) -> Self {
        let settings = Settings::load(&app_root);
        let initial_mode = settings.mode;
        let jobs_dir = jobs_root(&app_root);
        let mut recovery_items = Vec::new();
        if let Ok(found) = recover_unfinished(&jobs_dir) {
            for item in found {
                let job_id = item
                    .dir
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                let interview_id = Manifest::load(&item.dir)
                    .map(|m| m.interview_id)
                    .unwrap_or_else(|_| job_id.clone());
                match item.duration_ms {
                    Ok(ms) => recovery_items.push(RecoveryItemDto {
                        job_id,
                        interview_id,
                        duration_ms: Some(ms),
                        error: None,
                    }),
                    Err(e) => recovery_items.push(RecoveryItemDto {
                        job_id,
                        interview_id,
                        duration_ms: None,
                        error: Some(e.to_string()),
                    }),
                }
            }
        }
        Self {
            app_root,
            settings: Mutex::new(settings),
            recording: Mutex::new(None),
            saved_banner: Mutex::new(None),
            recovery: Mutex::new(recovery_items),
            queue: TranscriptionQueue::new(initial_mode),
            playback: Mutex::new(None),
            quitting: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub fn snapshot(&self) -> AppSnapshotDto {
        let settings = self
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let saved_banner = self
            .saved_banner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let recording = {
            let g = self.recording.lock().unwrap_or_else(|e| e.into_inner());
            match g.as_ref() {
                Some(active) => RecordingStatusDto {
                    active: true,
                    job_id: Some(active.job_id.clone()),
                    interview_id: Some(active.interview_id.clone()),
                    duration_ms: active.recorder.duration_ms(),
                    saved_banner: None,
                    problem: active.recorder.problem(),
                },
                None => RecordingStatusDto {
                    active: false,
                    job_id: None,
                    interview_id: None,
                    duration_ms: 0,
                    saved_banner,
                    problem: None,
                },
            }
        };
        let queue = self.queue.snapshot();
        let recovery = self
            .recovery
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let j_root = jobs_root(&self.app_root);
        let m_root = models_root(&self.app_root);
        let jobs = storage::list_jobs(
            &j_root,
            &queue.queued_job_ids,
            queue.active_job_id.as_deref(),
        );
        let jobs_root_sync_warning = storage::check_jobs_root_sync(&self.app_root);
        AppSnapshotDto {
            settings,
            recording,
            queue,
            recovery,
            jobs,
            jobs_root: j_root.display().to_string(),
            models_root: m_root.display().to_string(),
            jobs_root_sync_warning,
        }
    }

    pub fn engine_factory(&self) -> EngineFactory {
        let settings = self
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let m_root = models_root(&self.app_root);
        Arc::new(move |_job_dir| {
            #[cfg(windows)]
            {
                let exe = PathBuf::from(&settings.whisper_cli_path);
                if settings.whisper_cli_path.trim().is_empty() || !exe.is_file() {
                    return Err(
                        "Set the path to local whisper-cli.exe in Settings before transcribing."
                            .into(),
                    );
                }
                let spec = find_model(&settings.model_name).unwrap_or(&models::SMALL);
                let model_path = models::installed_path(&m_root, spec).ok_or_else(|| {
                    format!(
                        "Model {} is not installed. Import it under Review -> Local models.",
                        spec.name
                    )
                })?;
                let engine =
                    talaris_core::engine::WhisperCli::new(&exe, &model_path, &settings.language)
                        .map_err(|e| e.to_string())?;
                Ok(Box::new(engine) as Box<dyn TranscriptionEngine>)
            }
            #[cfg(not(windows))]
            {
                let _ = (&settings, &m_root);
                Err("local whisper-cli.exe transcription is only supported on Windows".into())
            }
        })
    }

    pub fn emit_state(&self, app: &AppHandle) {
        let _ = app.emit("talaris://state", self.snapshot());
    }
}

fn find_model(name: &str) -> Option<&'static ModelSpec> {
    MODELS
        .into_iter()
        .find(|m| m.name.eq_ignore_ascii_case(name))
}

fn notify_cb(app: AppHandle) -> Arc<dyn Fn() + Send + Sync> {
    Arc::new(move || {
        if let Some(state) = app.try_state::<AppState>() {
            state.emit_state(&app);
        }
    })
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
    let j_root = jobs_root(&state.app_root);
    let label = interview_id.unwrap_or_else(|| default_interview_id(&j_root));
    let (job_id, job_dir, manifest) = create_job_dir(&j_root, &label)?;
    let recorder = match MicRecorder::start(&job_dir) {
        Ok(r) => r,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&job_dir);
            return Err(e.to_string());
        }
    };
    *state.saved_banner.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *state.recording.lock().unwrap_or_else(|e| e.into_inner()) = Some(ActiveRecording {
        job_id,
        interview_id: manifest.interview_id,
        job_dir,
        recorder,
    });
    Ok(state.snapshot())
}

pub fn stop_recording_inner(state: &AppState) -> Result<AppSnapshotDto, String> {
    let active = {
        let mut g = state.recording.lock().unwrap_or_else(|e| e.into_inner());
        g.take()
    };
    let Some(active) = active else {
        // Debounced: repeated Stop clicks return current state cleanly.
        return Ok(state.snapshot());
    };
    let stop_result = active.recorder.stop();
    let banner = match &stop_result {
        Ok(st) => format!(
            "Saved {} ({}). Ready to transcribe whenever you like.",
            active.interview_id,
            export::clock(st.duration_ms)
        ),
        Err(e) => format!("Saved partial {}: {e}", active.interview_id),
    };
    *state.saved_banner.lock().unwrap_or_else(|e| e.into_inner()) = Some(banner);
    if let Err(e) = stop_result {
        return Err(e.to_string());
    }
    Ok(state.snapshot())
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
pub fn open_review_window(app: AppHandle, job_id: Option<String>) -> Result<(), String> {
    crate::show_review_window(&app, job_id)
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
    let snap = start_recording_inner(&state, interview_id)?;
    state.emit_state(&app);
    Ok(snap)
}

#[tauri::command]
pub fn stop_recording(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppSnapshotDto, String> {
    let snap = stop_recording_inner(&state)?;
    state.emit_state(&app);
    Ok(snap)
}

#[tauri::command]
pub fn mark_moment(app: AppHandle, state: State<'_, AppState>) -> Result<AppSnapshotDto, String> {
    let snap = mark_moment_inner(&state)?;
    state.emit_state(&app);
    Ok(snap)
}

#[tauri::command]
pub fn import_audio_file(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    enqueue: bool,
) -> Result<AppSnapshotDto, String> {
    let src = PathBuf::from(&path);
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Imported".into());
    let j_root = jobs_root(&state.app_root);
    let (job_id, job_dir, _) = create_job_dir(&j_root, &stem)?;
    let dst = job_dir.join(AUDIO_FILE);
    if let Err(e) = import_audio(&src, &dst) {
        let _ = std::fs::remove_dir_all(&job_dir);
        return Err(e.to_string());
    }
    if enqueue {
        state.queue.enqueue(
            j_root,
            job_id,
            state.engine_factory(),
            notify_cb(app.clone()),
        );
    }
    let snap = state.snapshot();
    state.emit_state(&app);
    Ok(snap)
}

#[tauri::command]
pub fn enqueue_transcription(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<AppSnapshotDto, String> {
    let j_root = jobs_root(&state.app_root);
    let dir = resolve_job_dir(&j_root, &job_id)?;
    if !dir.join(AUDIO_FILE).is_file() {
        return Err("this job has no audio file to transcribe".into());
    }
    state.queue.enqueue(
        j_root,
        job_id,
        state.engine_factory(),
        notify_cb(app.clone()),
    );
    let snap = state.snapshot();
    state.emit_state(&app);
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
    state.emit_state(&app);
    Ok(snap)
}

#[tauri::command]
pub fn pause_queue(app: AppHandle, state: State<'_, AppState>) -> AppSnapshotDto {
    state.queue.pause();
    let snap = state.snapshot();
    state.emit_state(&app);
    snap
}

#[tauri::command]
pub fn resume_queue(app: AppHandle, state: State<'_, AppState>) -> AppSnapshotDto {
    let j_root = jobs_root(&state.app_root);
    state
        .queue
        .resume(j_root, state.engine_factory(), notify_cb(app.clone()));
    let snap = state.snapshot();
    state.emit_state(&app);
    snap
}

#[tauri::command]
pub fn cancel_queue(app: AppHandle, state: State<'_, AppState>) -> AppSnapshotDto {
    state.queue.cancel();
    let snap = state.snapshot();
    state.emit_state(&app);
    snap
}

#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: Settings,
) -> Result<AppSnapshotDto, String> {
    settings.validate()?;
    crate::register_shortcuts(&app, &settings.wake_shortcut, &settings.mark_shortcut)?;
    settings.save(&state.app_root)?;
    state.queue.set_mode(settings.mode);
    *state.settings.lock().unwrap_or_else(|e| e.into_inner()) = settings;
    let snap = state.snapshot();
    state.emit_state(&app);
    Ok(snap)
}

fn build_job_detail(jobs_root: &Path, job_id: &str) -> Result<JobDetailDto, String> {
    let dir = resolve_job_dir(jobs_root, job_id)?;
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let audio_path = dir.join(AUDIO_FILE);
    let has_audio = audio_path.is_file();
    let duration_ms = has_audio
        .then(|| wav_len(&audio_path).ok().map(samples_to_ms))
        .flatten()
        .unwrap_or(0);
    let has_raw_transcript = dir.join(RAW_FILE).is_file();
    let marks = load_marks(&dir).map_err(|e| e.to_string())?;
    let mut turns = Vec::new();
    let mut highlights = Vec::new();
    let mut speakers: Vec<String> = Vec::new();

    if has_raw_transcript {
        let review = Review::load(&dir).map_err(|e| e.to_string())?;
        for w in &review.words {
            if let Some(s) = &w.speaker
                && !speakers.contains(s)
            {
                speakers.push(s.clone());
            }
        }
        for (index, turn) in review.turns().iter().enumerate() {
            let code = turn
                .speaker
                .and_then(|lbl| manifest.participant_codes.get(lbl).cloned());
            turns.push(TurnDto {
                index,
                first_word: turn.first,
                last_word: turn.first + turn.words.len() - 1,
                speaker: turn.speaker.map(str::to_string),
                participant_code: code,
                start_ms: turn.start_ms(),
                end_ms: turn.end_ms(),
                text: turn.text(),
                boundary_ms_after: review.boundary_ms(index),
            });
        }
        for (index, hl) in review.highlights.iter().enumerate() {
            let slice = &review.words[hl.first.min(review.words.len())
                ..=hl.last.min(review.words.len().saturating_sub(1))];
            let text = talaris_core::transcript::join(slice);
            let speaker = slice.first().and_then(|w| w.speaker.clone());
            let code = speaker
                .as_ref()
                .and_then(|lbl| manifest.participant_codes.get(lbl).cloned());
            let start = slice.first().map_or(0, |w| w.start_ms);
            let end = slice.last().map_or(0, |w| w.end_ms);
            highlights.push(HighlightDto {
                index,
                first: hl.first,
                last: hl.last,
                checked: hl.checked,
                text,
                speaker,
                participant_code: code,
                time_range: format!("{}–{}", export::clock(start), export::clock(end)),
            });
        }
    }

    Ok(JobDetailDto {
        job_id: job_id.to_string(),
        interview_id: manifest.interview_id,
        duration_ms,
        has_audio,
        has_raw_transcript,
        marks,
        turns,
        highlights,
        participant_codes: manifest.participant_codes,
        speakers,
        last_export_format: manifest.last_export_format,
    })
}

#[tauri::command]
pub fn get_job_detail(state: State<'_, AppState>, job_id: String) -> Result<JobDetailDto, String> {
    build_job_detail(&jobs_root(&state.app_root), &job_id)
}

#[tauri::command]
pub fn assign_speaker(
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    label: Option<String>,
) -> Result<JobDetailDto, String> {
    let j_root = jobs_root(&state.app_root);
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .assign_speaker(first, last, label.as_deref())
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    build_job_detail(&j_root, &job_id)
}

#[tauri::command]
pub fn set_participant_code(
    state: State<'_, AppState>,
    job_id: String,
    label: String,
    code: String,
) -> Result<JobDetailDto, String> {
    let j_root = jobs_root(&state.app_root);
    let dir = resolve_job_dir(&j_root, &job_id)?;
    Manifest::update(&dir, |m| {
        if code.trim().is_empty() {
            m.participant_codes.remove(&label);
        } else {
            m.participant_codes.insert(label, code.trim().to_string());
        }
    })
    .map_err(|e| e.to_string())?;
    build_job_detail(&j_root, &job_id)
}

#[tauri::command]
pub fn move_words(
    state: State<'_, AppState>,
    job_id: String,
    turn: usize,
    direction: String,
    count: usize,
) -> Result<JobDetailDto, String> {
    let j_root = jobs_root(&state.app_root);
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    match direction.as_str() {
        "next" => review.move_to_next(turn, count),
        "previous" => review.move_to_previous(turn, count),
        _ => return Err("direction must be next or previous".into()),
    }
    .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    build_job_detail(&j_root, &job_id)
}

#[tauri::command]
pub fn add_highlight(
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    checked: bool,
) -> Result<JobDetailDto, String> {
    let j_root = jobs_root(&state.app_root);
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    let idx = review
        .add_highlight(first, last)
        .map_err(|e| e.to_string())?;
    if checked {
        review.set_checked(idx, true).map_err(|e| e.to_string())?;
    }
    review.save(&dir).map_err(|e| e.to_string())?;
    build_job_detail(&j_root, &job_id)
}

#[tauri::command]
pub fn set_highlight_checked(
    state: State<'_, AppState>,
    job_id: String,
    index: usize,
    checked: bool,
) -> Result<JobDetailDto, String> {
    let j_root = jobs_root(&state.app_root);
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .set_checked(index, checked)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    build_job_detail(&j_root, &job_id)
}

#[tauri::command]
pub fn replay_mark(state: State<'_, AppState>, job_id: String, mark_ms: u64) -> Result<(), String> {
    let dir = resolve_job_dir(&jobs_root(&state.app_root), &job_id)?;
    let wav = dir.join(AUDIO_FILE);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(|e| e.to_string())?);
    let window = playback::mark_window(mark_ms, total_ms);
    let player = playback::play(&wav, window).map_err(|e| e.to_string())?;
    *state.playback.lock().unwrap_or_else(|e| e.into_inner()) = Some(player);
    Ok(())
}

#[tauri::command]
pub fn replay_boundary(
    state: State<'_, AppState>,
    job_id: String,
    turn: usize,
) -> Result<(), String> {
    let dir = resolve_job_dir(&jobs_root(&state.app_root), &job_id)?;
    let wav = dir.join(AUDIO_FILE);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(|e| e.to_string())?);
    let at = Review::load(&dir)
        .map_err(|e| e.to_string())?
        .boundary_ms(turn)
        .ok_or_else(|| "no speaker boundary follows this turn".to_string())?;
    let window = playback::boundary_window(at, total_ms);
    let player = playback::play(&wav, window).map_err(|e| e.to_string())?;
    *state.playback.lock().unwrap_or_else(|e| e.into_inner()) = Some(player);
    Ok(())
}

#[tauri::command]
pub fn stop_playback(state: State<'_, AppState>) {
    if let Some(p) = state
        .playback
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    {
        p.stop();
    }
}

#[tauri::command]
pub fn export_job(
    state: State<'_, AppState>,
    job_id: String,
    format: ExportFormat,
    dest_path: String,
) -> Result<String, String> {
    let dir = resolve_job_dir(&jobs_root(&state.app_root), &job_id)?;
    let dest = PathBuf::from(&dest_path);
    export::save(&dir, format, &dest).map_err(|e| e.to_string())?;
    let mut s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
    s.last_export_format = format;
    let _ = s.save(&state.app_root);
    Ok(format!("Saved {}", dest.display()))
}

#[tauri::command]
pub fn export_highlights(
    state: State<'_, AppState>,
    job_id: String,
    dest_path: String,
) -> Result<String, String> {
    let dir = resolve_job_dir(&jobs_root(&state.app_root), &job_id)?;
    let dest = PathBuf::from(&dest_path);
    export::save_highlights(&dir, &dest).map_err(|e| e.to_string())?;
    Ok(format!("Saved highlights to {}", dest.display()))
}

#[tauri::command]
pub fn get_job_text_preview(
    state: State<'_, AppState>,
    job_id: String,
    format: ExportFormat,
) -> Result<String, String> {
    let dir = resolve_job_dir(&jobs_root(&state.app_root), &job_id)?;
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let review = Review::load(&dir).map_err(|e| e.to_string())?;
    let bytes = export::render(format, &review, &manifest).map_err(|e| e.to_string())?;
    String::from_utf8(bytes)
        .map_err(|_| "this format is binary and cannot be copied as text".into())
}

#[tauri::command]
pub fn get_coded_quote(
    state: State<'_, AppState>,
    job_id: String,
    highlight_index: usize,
) -> Result<String, String> {
    let dir = resolve_job_dir(&jobs_root(&state.app_root), &job_id)?;
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let review = Review::load(&dir).map_err(|e| e.to_string())?;
    export::coded_quote(&review, &manifest, highlight_index).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn preview_prompt_pack(
    state: State<'_, AppState>,
    job_id: String,
    highlight_indices: Vec<usize>,
    redactions: Vec<String>,
) -> Result<String, String> {
    let dir = resolve_job_dir(&jobs_root(&state.app_root), &job_id)?;
    let manifest = Manifest::load(&dir).map_err(|e| e.to_string())?;
    let review = Review::load(&dir).map_err(|e| e.to_string())?;
    export::prompt_pack(&review, &manifest, &highlight_indices, &redactions)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn copy_privately(text: String) -> CopyResultDto {
    clipboard::copy_privately(&text)
}

#[tauri::command]
pub fn list_models(state: State<'_, AppState>) -> Vec<ModelInfoDto> {
    let m_root = models_root(&state.app_root);
    MODELS
        .into_iter()
        .map(|spec| {
            let path = models::installed_path(&m_root, spec);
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
pub fn import_local_model(
    state: State<'_, AppState>,
    src_path: String,
) -> Result<ModelInfoDto, String> {
    let m_root = models_root(&state.app_root);
    let spec = models::import_model(std::path::Path::new(&src_path), &m_root)
        .map_err(|e| e.to_string())?;
    let path = models::installed_path(&m_root, spec);
    Ok(ModelInfoDto {
        name: spec.name.to_string(),
        file: spec.file.to_string(),
        size: spec.size,
        sha256: spec.sha256.to_string(),
        installed: path.is_some(),
        installed_path: path.map(|p| p.display().to_string()),
    })
}

#[tauri::command]
pub fn export_portable_job(
    state: State<'_, AppState>,
    job_id: String,
    dest_dir: String,
) -> Result<String, String> {
    let out = storage::export_portable_job(
        &jobs_root(&state.app_root),
        &job_id,
        std::path::Path::new(&dest_dir),
    )?;
    Ok(format!("Exported portable job folder to {}", out.display()))
}

#[tauri::command]
pub fn delete_job(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<AppSnapshotDto, String> {
    storage::delete_job(&jobs_root(&state.app_root), &job_id)?;
    let snap = state.snapshot();
    state.emit_state(&app);
    Ok(snap)
}
