use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use talaris_core::ask::AskRecord;
use talaris_core::audio::{
    VoiceNoteSender, import_audio, join_voice_notes, probe_audio, samples_to_ms, save_voice_notes,
    wav_len,
};
use talaris_core::chapter_note::{NoteCounts, chapter_note_counts};
use talaris_core::checking::{QueueKind, is_covered, passage_extra_ms};
use talaris_core::engine::TranscriptionEngine;
use talaris_core::export::{self, ExportFormat};
use talaris_core::fsutil::{read_json, write_json};
use talaris_core::manifest::Manifest;
use talaris_core::marks::{
    DEFAULT_UNCLEAR_THRESHOLD, KeyMomentSource, Mark, ResumeTarget, append_mark, is_inaudible_word,
    key_moments, load_marks, resume_point,
};
use talaris_core::migrate::{self, InstanceLock};
use talaris_core::models::{self, MODELS, ModelSpec};
use talaris_core::my_words::MyWordEntry;
use talaris_core::playback::{self, Playback};
use talaris_core::recording::{
    AUDIO_FILE, InputDeviceInfo, MIC_TEST_DURATION_MS, MicRecorder, MicTestResult,
    RecordingProblem, RecordingState, RecordingStatus, SEALED_AUDIO_FILE, STATE_FILE, audio_path,
    list_input_devices as core_list_input_devices, new_audio_path, recover_job, test_input_device,
};
use talaris_core::second_listen::SecondListenWindowStatus;
use talaris_core::speaker::{
    has_guessed_speakers, speaker_samples, swap_voices as core_swap_voices, turn_is_guessed,
    turn_is_unsure,
};
use talaris_core::theme_export::{
    CLIP_PAD_MS, PROOF_PACK_FOLDER_NAME, SaveErrorKind, THEME_CSV_NAME, THEME_DOCX_NAME, WordsMode,
    build_theme_export_table, classify_save_error, next_copy_path, render_theme_csv,
    render_theme_docx, save_defense_proof_pack,
};
use talaris_core::themes::{
    DEFAULT_SUGGESTION_LIMIT, InterviewData, build_themes, clean_label, combine_themes, label_key,
    move_quote, rename_theme, suggest_labels as core_suggest_labels,
};
use talaris_core::transcript::{Highlight, RAW_FILE, Review};
use talaris_core::{scratch, vault};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::clipboard::{self, CopyResultDto};
use crate::desktop_glass::{DesktopGlassController, GlassLayerStatus, GlassPiece};
use crate::protection::{self, ProtectionDto};
use crate::queue::{EngineFactory, QueueSnapshotDto, TranscriptionQueue};
use crate::settings::{ListeningChoice, QueueMode, Settings};
use crate::storage::{
    self, JobSummaryDto, RecoveryItemDto, create_job_dir, ensure_safe_jobs_root, jobs_root,
    models_root, resolve_job_dir,
};

mod capture;
mod dto;
mod files;
mod review;
#[cfg(test)]
mod tests;
mod themes;

pub use crate::tray::{TrayStatus, tray_status};
pub use capture::*;
pub use dto::*;
pub use files::*;
pub use review::*;
pub use themes::*;

pub struct BusyExportGuard {
    active_exports: Arc<Mutex<HashSet<String>>>,
    job_id: String,
}

impl Drop for BusyExportGuard {
    fn drop(&mut self) {
        self.active_exports
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.job_id);
    }
}

pub struct AppState {
    pub app_root: PathBuf,
    pub settings: Mutex<Settings>,
    pub recording: Mutex<Option<ActiveRecording>>,
    pub saved_banner: Mutex<Option<String>>,
    pub recovery: Mutex<Vec<RecoveryItemDto>>,
    pub queue: TranscriptionQueue,
    pub active_exports: Arc<Mutex<HashSet<String>>>,
    pub playback: Mutex<Option<Playback>>,
    pub passage: Mutex<Option<PassagePlay>>,
    /// The passage last played to its end, to time the student's answer.
    pub heard_at: Mutex<Option<(String, usize, usize, Instant)>>,
    pub removed: Mutex<Option<RemovedQuote>>,
    pub desktop_glass: Mutex<Option<DesktopGlassController>>,
    pub last_error: Mutex<Option<String>>,
    /// Apart from `last_error`, which also holds failures the panel puts no
    /// notice up for.
    pub tray_failure: Mutex<Option<String>>,
    pub bundled_check: Arc<Mutex<Option<storage::BundledModelCheck>>>,
    pub listening_notice: Mutex<Option<String>>,
    pub asked_page: Mutex<Option<String>>,
    pub timing: crate::first_timing::Timing,
    pub second_listen: crate::second_listen::Runner,
    pub speaker_guess: crate::speaker_guess::Guesser,
    pub quitting: std::sync::atomic::AtomicBool,
    /// What an AI app may read while a share is on.
    pub asks: Arc<crate::ask_share::ShareHub>,
    pub startup_work: crate::tray::ActivityCounter,
    pub migration: protection::Migration,
    /// Held for as long as this copy of Talaris owns the app folder.
    instance: Mutex<Option<InstanceLock>>,
}

/// Repairs every recording that never finished and lists what happened.
fn recover_recordings(safe_root: &Path) -> Vec<RecoveryItemDto> {
    let mut recovery_items = Vec::new();
    let Ok(entries) = fs::read_dir(safe_root) else {
        return recovery_items;
    };
    for entry in entries.filter_map(Result::ok) {
        let dir = entry.path();
        let job_id = entry.file_name().to_string_lossy().to_string();
        // Filter symlinks/reparse points BEFORE calling recover_job so
        // external files can never be repaired through a junction.
        if job_id.starts_with('.')
            || storage::is_link_or_reparse(&dir)
            || !dir.is_dir()
            || resolve_job_dir(safe_root, &job_id).is_err()
            || [STATE_FILE, AUDIO_FILE, SEALED_AUDIO_FILE]
                .iter()
                .any(|name| storage::is_link_or_reparse(&dir.join(name)))
        {
            continue;
        }
        let (duration_ms, error) = match recover_job(&dir) {
            Ok(None) => continue,
            Ok(Some(ms)) => (Some(ms), None),
            Err(_) => (None, Some("recording could not be recovered".into())),
        };
        let interview_id = Manifest::load(&dir)
            .map(|m| m.interview_id)
            .unwrap_or_else(|_| job_id.clone());
        recovery_items.push(RecoveryItemDto {
            job_id,
            interview_id,
            duration_ms,
            error,
        });
    }
    recovery_items
}

/// What opening the saved interviews found.
#[derive(Default)]
struct Startup {
    error: Option<String>,
    recovery: Vec<RecoveryItemDto>,
    instance: Option<InstanceLock>,
}

/// Opens the vault and repairs interrupted recordings. A locked vault changes
/// nothing. `instance` is set only when this copy may then encrypt what is still
/// plain.
fn open_interviews(app_root: &Path) -> Startup {
    let mut startup = Startup::default();
    if let Err(err) = storage::preflight_no_network(app_root) {
        startup.error = Some(err);
        return startup;
    }
    scratch::set_root(app_root.join("tmp"));
    match vault::open(app_root) {
        Ok(vault::Status::Ready) => {}
        Ok(vault::Status::Locked) => {
            startup.error = Some(talaris_core::Error::Locked.to_string());
            return startup;
        }
        Err(err) => {
            startup.error = Some(err.to_string());
            return startup;
        }
    }
    // A second copy of Talaris must not sweep what the first is using.
    startup.instance = migrate::lock_instance(app_root);
    if startup.instance.is_some() {
        migrate::sweep(app_root);
    }
    match ensure_safe_jobs_root(app_root) {
        Ok(safe_root) => startup.recovery = recover_recordings(&safe_root),
        Err(err) => {
            startup.error = Some(err);
            return startup;
        }
    }
    startup
}

/// Takes up the app folder again after it was unlocked or started fresh, as a
/// restart would.
pub fn reopen(app: &AppHandle, state: &AppState) {
    let startup = open_interviews(&state.app_root);
    let settings = Settings::load(&state.app_root);
    let (wake, mark) = {
        let s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        (s.wake_shortcut.clone(), s.mark_shortcut.clone())
    };
    let shortcuts = crate::register_shortcuts_with_rollback(
        app,
        &settings.wake_shortcut,
        &settings.mark_shortcut,
        Some((&wake, &mark)),
    );
    state.queue.set_mode(settings.mode);
    *state.settings.lock().unwrap_or_else(|e| e.into_inner()) = settings;
    *state.recovery.lock().unwrap_or_else(|e| e.into_inner()) = startup.recovery;
    if startup.instance.is_some() && startup.error.is_none() {
        state.migration.run(&state.app_root);
    }
    if let Some(instance) = startup.instance {
        *state.instance.lock().unwrap_or_else(|e| e.into_inner()) = Some(instance);
    }
    *state.last_error.lock().unwrap_or_else(|e| e.into_inner()) = startup
        .error
        .or_else(|| shortcuts.err())
        .or_else(|| state.migration.failure());
    protection::watch_preparing(app.clone());
    state.emit_state(app);
}

impl AppState {
    pub fn new(app_root: PathBuf) -> Self {
        let startup = open_interviews(&app_root);
        let migration = protection::Migration::default();
        if startup.instance.is_some() && startup.error.is_none() {
            migration.run(&app_root);
        }
        // Nothing is read from a folder the app refuses to use.
        let settings = if storage::preflight_no_network(&app_root).is_ok() {
            Settings::load(&app_root)
        } else {
            Settings::default()
        };
        let initial_mode = settings.mode;
        Self {
            app_root,
            settings: Mutex::new(settings),
            recording: Mutex::new(None),
            saved_banner: Mutex::new(None),
            recovery: Mutex::new(startup.recovery),
            queue: TranscriptionQueue::new(initial_mode),
            active_exports: Arc::new(Mutex::new(HashSet::new())),
            playback: Mutex::new(None),
            passage: Mutex::new(None),
            heard_at: Mutex::new(None),
            removed: Mutex::new(None),
            desktop_glass: Mutex::new(None),
            last_error: Mutex::new(startup.error.or_else(|| migration.failure())),
            tray_failure: Mutex::new(None),
            migration,
            instance: Mutex::new(startup.instance),
            bundled_check: Arc::default(),
            listening_notice: Mutex::new(None),
            asked_page: Mutex::new(None),
            timing: crate::first_timing::Timing::default(),
            second_listen: crate::second_listen::Runner::default(),
            speaker_guess: crate::speaker_guess::Guesser::default(),
            quitting: std::sync::atomic::AtomicBool::new(false),
            asks: Arc::default(),
            startup_work: crate::tray::ActivityCounter::default(),
        }
    }

    pub fn recording_status(&self) -> RecordingStatusDto {
        let saved_banner = self
            .saved_banner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let g = self.recording.lock().unwrap_or_else(|e| e.into_inner());
        match g.as_ref() {
            Some(active) => RecordingStatusDto {
                active: true,
                job_id: Some(active.job_id.clone()),
                interview_id: Some(active.interview_id.clone()),
                duration_ms: active.recorder.duration_ms(),
                input_level: active.recorder.input_level(),
                saved_banner: None,
                problem: active.recorder.problem(),
            },
            None => RecordingStatusDto {
                active: false,
                job_id: None,
                interview_id: None,
                duration_ms: 0,
                input_level: 0.0,
                saved_banner,
                problem: None,
            },
        }
    }

    pub fn try_reserve_job_op(
        &self,
        job_id: &str,
        require_idle: bool,
    ) -> Result<BusyExportGuard, String> {
        let mut active = self
            .active_exports
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if active.contains(job_id) {
            return Err("wait for the current operation on this job to finish first".into());
        }
        if require_idle {
            let recording = self
                .recording
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_some_and(|r| r.job_id == job_id);
            if recording || self.queue.is_job_busy(job_id) {
                return Err(
                    "stop recording, pause transcription, or wait for the current job operation"
                        .into(),
                );
            }
        }
        active.insert(job_id.to_string());
        Ok(BusyExportGuard {
            active_exports: self.active_exports.clone(),
            job_id: job_id.to_string(),
        })
    }

    /// Read from the live state, never from a snapshot: one taken before an error
    /// was cleared or a recording changed would put the old tray back.
    pub fn tray_status(&self) -> TrayStatus {
        let recording = self
            .recording
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|active| active.recorder.problem());
        let error = self.last_error.lock().unwrap_or_else(|e| e.into_inner());
        tray_status(recording, error.as_deref())
    }

    /// Non-blocking check used before trimming tray memory when the last window closes.
    /// Returns false if any lock is contended or background work is active.
    pub fn try_is_idle(&self) -> bool {
        self.recording.try_lock().is_ok_and(|g| g.is_none())
            && self.playback.try_lock().is_ok_and(|g| g.is_none())
            && self.passage.try_lock().is_ok_and(|g| g.is_none())
            && self.active_exports.try_lock().is_ok_and(|g| g.is_empty())
            && self.desktop_glass.try_lock().is_ok_and(|g| g.is_none())
            && self.startup_work.try_is_idle()
            && self.queue.try_is_idle()
            && self.speaker_guess.try_is_idle()
            && self.second_listen.try_is_idle()
            && self.timing.try_is_idle()
            && self.migration.try_is_idle()
            && self.asks.try_is_idle()
    }

    pub fn record_error(&self, app: &AppHandle, message: String) {
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(message.clone());
        self.emit_state(app);
    }

    /// Held in state because the panel may not exist yet to be sent it.
    pub fn hold_tray_failure(&self, message: &str) {
        *self.tray_failure.lock().unwrap_or_else(|e| e.into_inner()) = Some(message.to_string());
    }

    pub fn drop_tray_failure(&self) {
        *self.tray_failure.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub fn clear_error(&self, app: &AppHandle) {
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
        crate::sync_tray(app);
    }

    pub fn snapshot(&self) -> AppSnapshotDto {
        let settings = self
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let recording = self.recording_status();
        let queue = self.queue.snapshot();
        let recovery = self
            .recovery
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let last_error = self
            .last_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let j_root = jobs_root(&self.app_root);
        let m_root = models_root(&self.app_root);
        let jobs_root_sync_warning = storage::check_jobs_root_sync(&self.app_root);
        let mut jobs = if jobs_root_sync_warning.is_none() {
            storage::list_jobs(
                &j_root,
                &queue.queued_job_ids,
                queue.active_job_id.as_deref(),
                queue.paused_job_id.as_deref(),
            )
        } else {
            Vec::new()
        };
        let mut marks = self.asks.marks();
        for job in &mut jobs {
            job.ask = marks.remove(&job.job_id);
        }
        let jobs_bytes = jobs
            .iter()
            .fold(0u64, |acc, j| acc.saturating_add(j.size_bytes));
        let bundled = storage::bundled_speech_dir();
        let engine_ready =
            storage::resolve_engine_path(&settings.whisper_cli_path, bundled.as_deref()).is_some();
        let has_small = self.speech_file(&models::SMALL).is_some();
        let has_accurate = self.speech_file(&models::LARGE_V3_TURBO_Q5_0).is_some();
        let check = self
            .bundled_check
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let damaged_model_files = check
            .as_ref()
            .map(|c| c.damaged_files.clone())
            .unwrap_or_default();
        let accurate_damaged = damaged_model_files
            .iter()
            .any(|f| f == models::LARGE_V3_TURBO_Q5_0.file);
        let bundled_speech_ready =
            storage::bundled_engine_path(bundled.as_deref()).is_some() && has_small;
        let bundled_both_ready = bundled_speech_ready && has_accurate;
        let speech_files_checking = check.as_ref().is_none_or(|c| !c.complete);
        // Memory is left out: it changes by the minute and is no missing file.
        let selected = select_model_for_settings(&settings, accurate_damaged, None).0;
        let selected_speech_ready = self.speech_file(selected).is_some();
        let runtime_notice = self
            .listening_notice
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let listening_notice =
            runtime_notice
                .or_else(|| check.and_then(|c| c.notice))
                .map(|notice| match notice.split_once(" Using Fast") {
                    // Memory or damage chose Fast before anyone knew its file was unusable.
                    Some((why, _)) if !has_small => why.to_string(),
                    _ => notice,
                });
        let timing_in_progress = self
            .timing
            .in_progress
            .load(std::sync::atomic::Ordering::SeqCst);
        let timing_failed = self.timing.failed.load(std::sync::atomic::Ordering::SeqCst);
        AppSnapshotDto {
            settings,
            passage_extra_ms: passage_extra_ms(&check_times(&self.app_root)),
            recording,
            queue,
            recovery,
            jobs,
            jobs_bytes,
            jobs_root: j_root.display().to_string(),
            models_root: m_root.display().to_string(),
            jobs_root_sync_warning,
            last_error,
            tray_failure: self
                .tray_failure
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
            protection: protection::snapshot(&self.app_root, &self.migration),
            bundled_speech_ready,
            bundled_both_ready,
            engine_ready,
            listening_notice,
            damaged_model_files,
            fast_file_added: has_small,
            accurate_file_added: has_accurate,
            speech_files_checking,
            selected_model: selected.name.to_string(),
            selected_speech_ready,
            timing_in_progress,
            timing_failed,
        }
    }

    /// See `storage::usable_model_path`.
    pub fn speech_file(&self, spec: &ModelSpec) -> Option<PathBuf> {
        let check = self
            .bundled_check
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        storage::usable_model_path(
            &models_root(&self.app_root),
            storage::bundled_speech_dir().as_deref(),
            spec,
            check.as_ref(),
        )
    }

    /// See `BundledModelCheck::rejected`.
    pub fn reject_speech_file(&self, spec: &ModelSpec) {
        reject(&self.bundled_check, spec);
    }

    pub fn engine_factory(&self) -> EngineFactory {
        self.engine_factory_with(storage::available_memory_bytes())
    }

    fn engine_factory_with(&self, free_bytes: Option<u64>) -> EngineFactory {
        let settings = self
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let m_root = models_root(&self.app_root);
        let damaged = self
            .bundled_check
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|c| c.damaged_files.clone())
            .unwrap_or_default();
        let accurate_damaged = damaged
            .iter()
            .any(|f| f == models::LARGE_V3_TURBO_Q5_0.file);
        let resolved_spec = select_model_for_settings(&settings, accurate_damaged, free_bytes);
        // More accurate was picked and is sound, so only memory chose Fast.
        let short_of_memory = !accurate_damaged
            && settings.listening_choice == ListeningChoice::Accurate
            && resolved_spec.1.is_some();
        let check = self.bundled_check.clone();
        if resolved_spec.1.is_some() {
            *self
                .listening_notice
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = resolved_spec.1.clone();
        }
        Arc::new(move |job_dir| {
            #[cfg(windows)]
            {
                let bundled = storage::bundled_speech_dir();
                let exe =
                    storage::resolve_engine_path(&settings.whisper_cli_path, bundled.as_deref())
                        .ok_or_else(|| {
                            "Set the path to local whisper-cli.exe in Settings before transcribing."
                                .to_string()
                        })?;
                let spec = resolved_spec.0;
                let unusable = |what: String| {
                    if short_of_memory {
                        format!("Not enough free memory for More accurate. {what}")
                    } else {
                        what
                    }
                };
                let model_path = storage::resolve_model_path(&m_root, bundled.as_deref(), spec)
                    .ok_or_else(|| unusable(format!("Model {} is not installed.", spec.name)))?;
                // Reuse the prompt recorded on this job when resuming so a
                // mid-job edit to My words never mixes prompts across chunks.
                let recorded_prompt = Manifest::load(job_dir)
                    .ok()
                    .and_then(|m| m.transcription)
                    .and_then(|t| t.prompt);
                let prompt = recorded_prompt
                    .or_else(|| talaris_core::my_words::build_whisper_prompt(&settings.my_words));
                let engine =
                    talaris_core::engine::WhisperCli::new(&exe, &model_path, &settings.language)
                        .map_err(|e| e.to_string())?
                        .with_prompt(prompt);
                if engine.model() != spec.sha256 {
                    reject(&check, spec);
                    let what = format!("Model {} did not pass verification.", spec.name);
                    return Err(unusable(what));
                }
                Ok(Box::new(engine) as Box<dyn TranscriptionEngine>)
            }
            #[cfg(not(windows))]
            {
                let _ = (
                    &settings,
                    &m_root,
                    &resolved_spec,
                    &check,
                    short_of_memory,
                    job_dir,
                );
                Err("local whisper-cli.exe transcription is only supported on Windows".into())
            }
        })
    }

    pub fn emit_snapshot(&self, app: &AppHandle, snap: &AppSnapshotDto) {
        let _ = app.emit("talaris://state", snap);
        crate::sync_tray(app);
    }

    pub fn emit_state(&self, app: &AppHandle) {
        let snap = self.snapshot();
        self.emit_snapshot(app, &snap);
    }

    pub fn emit_job_changed(&self, app: &AppHandle, job_id: &str) {
        let _ = app.emit("talaris://job-changed", job_id);
    }
}

/// A passage now playing, kept so only the player can call it heard.
pub struct PassagePlay {
    playback_id: u64,
    job_id: String,
    first: usize,
    last: usize,
    text: String,
    listened: Option<talaris_core::study_cues::Listened>,
}

#[tauri::command]
pub fn play_range(
    state: State<'_, AppState>,
    job_id: String,
    start_ms: u64,
    end_ms: u64,
) -> Result<(), String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let wav = audio_path(&dir);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(|e| e.to_string())?);
    let clamped_end = end_ms.min(total_ms);
    let clamped_start = start_ms.min(clamped_end);
    let window = playback::Window {
        start_ms: clamped_start,
        end_ms: clamped_end,
    };
    let player = playback::play(&wav, window).map_err(|e| e.to_string())?;
    *state.playback.lock().unwrap_or_else(|e| e.into_inner()) = Some(player);
    Ok(())
}

const CHECK_TIMES_FILE: &str = "check_times.json";
/// A longer pause is the student away from the desk, not time the check takes.
const LONGEST_TIMED_CHECK_MS: u64 = 60_000;

pub fn check_times(app_root: &Path) -> Vec<u64> {
    read_json(&app_root.join(CHECK_TIMES_FILE)).unwrap_or_default()
}

/// Plays `first..=last` from half a second early. The words count as heard only
/// if `await_passage` sees this same sound reach its end.
#[tauri::command]
pub fn play_passage(
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
) -> Result<u64, String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let review = Review::load(&dir).map_err(|e| e.to_string())?;
    let wav = audio_path(&dir);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(|e| e.to_string())?);
    let window = review
        .passage_window(first, last, total_ms)
        .map_err(|e| e.to_string())?;
    // Before the sound is read, so a file replaced from here on earns no credit.
    let listened = talaris_core::study_cues::listening(&dir, &review, first, last).ok();
    let player = playback::play(&wav, window).map_err(|e| e.to_string())?;
    let id = player.id();
    *state.passage.lock().unwrap_or_else(|e| e.into_inner()) = Some(PassagePlay {
        playback_id: id,
        job_id,
        first,
        last,
        text: talaris_core::transcript::join(&review.words[first..=last]),
        listened,
    });
    *state.playback.lock().unwrap_or_else(|e| e.into_inner()) = Some(player);
    Ok(id)
}

#[tauri::command]
pub async fn await_passage(app: AppHandle, id: u64) -> Result<PassageResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || finish_passage(&app, id))
        .await
        .map_err(|e| e.to_string())?
}

fn finish_passage(app: &AppHandle, id: u64) -> Result<PassageResultDto, String> {
    let state = app.state::<AppState>();
    let stopped = PassageResultDto {
        completed: false,
        detail: None,
        study_unsaved: false,
    };
    loop {
        match state
            .playback
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            Some(p) if p.id() == id && p.is_done() => break,
            Some(p) if p.id() == id => {}
            _ => return Ok(stopped),
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
    let Some(play) = state
        .passage
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_if(|p| p.playback_id == id)
    else {
        return Ok(stopped);
    };
    let _guard = state.try_reserve_job_op(&play.job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &play.job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    let unchanged = review
        .words
        .get(play.first..=play.last)
        .is_some_and(|w| talaris_core::transcript::join(w) == play.text);
    if !unchanged {
        return Ok(stopped);
    }
    review
        .mark_heard(play.first, play.last)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    {
        use talaris_core::second_listen::{hold, load_second_listen, save_second_listen};
        let _held = hold(&state.second_listen.file);
        if let Ok(Some(mut listen)) = load_second_listen(&dir)
            && listen.mark_heard(&review, play.first, play.last)
        {
            save_second_listen(&dir, &listen).map_err(|e| e.to_string())?;
        }
    }
    // Only an unchanged passage earns Study cues' record, and failing to keep it
    // must not lose the listen.
    // Sound that could not be read in full, before or after, counts as unsaved.
    let study_unsaved = match (
        play.listened,
        talaris_core::study_cues::listening(&dir, &review, play.first, play.last),
    ) {
        (Some(heard), Ok(now)) => {
            now == heard && talaris_core::study_cues::note_replay(&dir, heard).is_err()
        }
        _ => true,
    };
    *state.heard_at.lock().unwrap_or_else(|e| e.into_inner()) =
        Some((play.job_id.clone(), play.first, play.last, Instant::now()));
    state.emit_job_changed(app, &play.job_id);
    Ok(PassageResultDto {
        completed: true,
        detail: Some(job_detail(&state, &j_root, &play.job_id)?),
        study_unsaved,
    })
}

#[tauri::command]
pub fn mark_unclear(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
    words: Vec<usize>,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    review
        .mark_unclear(first, last, &words)
        .map_err(|e| e.to_string())?;
    review.save(&dir).map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

/// "Sounds right": checks the passage and locks any quote inside it.
#[tauri::command]
pub fn check_passage(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    first: usize,
    last: usize,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    check_and_lock(&mut review, &dir, first, last)?;
    review.save(&dir).map_err(|e| e.to_string())?;

    let heard = state
        .heard_at
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_if(|(job, a, b, _)| *job == job_id && *a == first && *b == last);
    if let Some((.., at)) = heard {
        let mut times = check_times(&state.app_root);
        times.push((at.elapsed().as_millis() as u64).min(LONGEST_TIMED_CHECK_MS));
        let from = times.len().saturating_sub(50);
        // Losing a timing only keeps the estimate on its old value.
        let _ = write_json(
            &state.app_root.join(CHECK_TIMES_FILE),
            &times[from..].to_vec(),
        );
    }
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub async fn replace_job_audio(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    src_path: String,
) -> Result<ReplaceAudioResultDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    state.speaker_guess.stop(&job_id);
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let old_duration_ms = Review::load(&dir)
        .ok()
        .and_then(|r| r.words.last().map(|w| w.end_ms))
        .unwrap_or(0);
    let src = PathBuf::from(src_path);
    let dir_clone = dir.clone();
    let new_duration_ms = tauri::async_runtime::spawn_blocking(move || {
        // Importing never overwrites, whichever form the recording takes.
        let existing = audio_path(&dir_clone);
        if existing.exists() {
            return Err(format!("{} already exists", existing.display()));
        }
        import_audio(&src, &new_audio_path(&dir_clone)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("failed to replace audio: {e}"))??;
    let length_mismatch = old_duration_ms > 0 && new_duration_ms.abs_diff(old_duration_ms) > 2_000;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    let detail = job_detail(&state, &j_root, &job_id)?;
    Ok(ReplaceAudioResultDto {
        detail,
        length_mismatch,
        old_duration_ms,
        new_duration_ms,
    })
}

#[tauri::command]
pub fn save_who_in_interview(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    entries: Vec<SpeakerCodeEntryDto>,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    Manifest::update(&dir, |m| {
        for entry in entries {
            let label = entry.label.trim().to_string();
            let code = entry.code.trim().to_string();
            if label.is_empty() {
                continue;
            }
            if code.is_empty() {
                m.participant_codes.remove(&label);
            } else {
                m.participant_codes.insert(label, code);
            }
        }
    })
    .map_err(|e| e.to_string())?;
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn swap_voices(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<JobDetailDto, String> {
    let _guard = state.try_reserve_job_op(&job_id, false)?;
    let j_root = ensure_safe_jobs_root(&state.app_root)?;
    let dir = resolve_job_dir(&j_root, &job_id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    if core_swap_voices(&mut review) {
        review.save(&dir).map_err(|e| e.to_string())?;
        state.emit_job_changed(&app, &job_id);
        state.emit_state(&app);
    }
    job_detail(&state, &j_root, &job_id)
}

#[tauri::command]
pub fn play_voice_sample(
    state: State<'_, AppState>,
    job_id: String,
    speaker: String,
) -> Result<(), String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let review = Review::load(&dir).map_err(|e| e.to_string())?;
    let samples = speaker_samples(&review);
    let sample = samples
        .get(&speaker)
        .ok_or_else(|| "no sample available for that voice".to_string())?;
    let wav = audio_path(&dir);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(|e| e.to_string())?);
    let clamped_end = sample.end_ms.min(total_ms);
    let clamped_start = sample.start_ms.min(clamped_end);
    let window = playback::Window {
        start_ms: clamped_start,
        end_ms: clamped_end,
    };
    let player = playback::play(&wav, window).map_err(|e| e.to_string())?;
    *state.playback.lock().unwrap_or_else(|e| e.into_inner()) = Some(player);
    Ok(())
}

#[tauri::command]
pub fn play_from(state: State<'_, AppState>, job_id: String, start_ms: u64) -> Result<(), String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let wav = audio_path(&dir);
    let total_ms = samples_to_ms(wav_len(&wav).map_err(|e| e.to_string())?);
    let window = playback::full_window(start_ms, total_ms);
    let player = playback::play(&wav, window).map_err(|e| e.to_string())?;
    *state.playback.lock().unwrap_or_else(|e| e.into_inner()) = Some(player);
    Ok(())
}

#[tauri::command]
pub fn replay_mark(state: State<'_, AppState>, job_id: String, mark_ms: u64) -> Result<(), String> {
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let wav = audio_path(&dir);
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
    let dir = resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, &job_id)?;
    let wav = audio_path(&dir);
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
