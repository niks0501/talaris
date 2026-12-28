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
    pub input_level: f32,
    pub saved_banner: Option<String>,
    pub problem: Option<RecordingProblem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppSnapshotDto {
    pub settings: Settings,
    /// What each waiting passage costs on top of its sound on this PC.
    pub passage_extra_ms: u64,
    pub recording: RecordingStatusDto,
    pub queue: QueueSnapshotDto,
    pub recovery: Vec<RecoveryItemDto>,
    pub jobs: Vec<JobSummaryDto>,
    pub jobs_bytes: u64,
    pub jobs_root: String,
    pub models_root: String,
    pub jobs_root_sync_warning: Option<String>,
    pub last_error: Option<String>,
    /// Why the tray's Start or Stop failed, until a panel has taken it.
    pub tray_failure: Option<String>,
    pub protection: ProtectionDto,
    pub bundled_speech_ready: bool,
    pub bundled_both_ready: bool,
    pub engine_ready: bool,
    pub listening_notice: Option<String>,
    pub damaged_model_files: Vec<String>,
    pub fast_file_added: bool,
    pub accurate_file_added: bool,
    pub speech_files_checking: bool,
    /// The model the next transcription would use, and whether it can.
    pub selected_model: String,
    pub selected_speech_ready: bool,
    pub timing_in_progress: bool,
    pub timing_failed: bool,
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
    pub speaker_unsure: bool,
    pub speaker_guessed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpeakerSampleDto {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HighlightDto {
    pub index: usize,
    pub id: String,
    pub first: usize,
    pub last: usize,
    pub checked: bool,
    pub labels: Vec<String>,
    pub note: String,
    pub heard: bool,
    pub hidden: Vec<usize>,
    pub text: String,
    pub speaker: Option<String>,
    pub participant_code: Option<String>,
    pub time_range: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct WordDto {
    pub index: usize,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub speaker: Option<String>,
    pub p: Option<f32>,
    pub hidden: bool,
    pub unclear: bool,
    pub fixed: bool,
    /// Still reads as Talaris's own My words swap left it.
    pub swapped_by_talaris: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct KeyMomentDto {
    pub turn_index: usize,
    pub first_word: usize,
    pub last_word: usize,
    pub time_ms: u64,
    pub source: &'static str,
    pub locked: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RangeDto {
    pub first: usize,
    pub last: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct QueueDto {
    pub turn_index: usize,
    pub first: usize,
    pub last: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub kind: QueueKind,
}

#[derive(Debug, Clone, Serialize)]
pub struct PassageResultDto {
    /// False when the clip was stopped or replaced before its end.
    pub completed: bool,
    pub detail: Option<JobDetailDto>,
    /// The listen counts, but Study cues could not keep its record of it.
    pub study_unsaved: bool,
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

#[derive(Debug, Clone, Serialize)]
pub struct FixDto {
    pub index: usize,
    pub first: usize,
    pub last: usize,
    pub was_text: String,
    pub now_text: String,
    /// Talaris made this change from My words on its own.
    pub by_talaris: bool,
    pub picked: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReplaceAudioResultDto {
    pub detail: JobDetailDto,
    pub length_mismatch: bool,
    pub old_duration_ms: u64,
    pub new_duration_ms: u64,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct SpeakerCodeEntryDto {
    pub label: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeQuoteDto {
    pub job_id: String,
    pub interview_id: String,
    pub interview_name: String,
    pub highlight_index: usize,
    pub highlight_id: String,
    pub first_word: usize,
    pub speaker_code: String,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub note: String,
    pub checked: bool,
    pub heard: bool,
    pub has_audio: bool,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeRowDto {
    pub key: String,
    pub name: String,
    pub people_count: usize,
    pub quote_count: usize,
    pub quotes: Vec<ThemeQuoteDto>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LeftOutQuoteDto {
    pub job_id: String,
    pub interview_id: String,
    pub interview_name: String,
    pub highlight_index: usize,
    pub first_word: usize,
    pub speaker_code: String,
    pub text: String,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeTableDto {
    pub rows: Vec<ThemeRowDto>,
    pub people: Vec<String>,
    pub left_out_count: usize,
    pub first_left_out: Option<LeftOutQuoteDto>,
    pub left_out: Vec<LeftOutQuoteDto>,
    pub clip_count: usize,
    pub total_clip_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeSaveResultDto {
    pub ok: bool,
    pub path: String,
    pub file_name: String,
    pub folder_name: String,
    pub folder_path: String,
    pub clip_count: usize,
    pub missing_audio_count: usize,
    pub total_duration_ms: u64,
    pub error_kind: Option<SaveErrorKind>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct ThemeUndoEntryDto {
    pub job_id: String,
    pub interview_id: String,
    pub highlight_id: String,
    pub old_labels: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeMutationResultDto {
    pub table: ThemeTableDto,
    pub undo: Vec<ThemeUndoEntryDto>,
    pub joined_existing: bool,
    pub canonical_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct JobDetailDto {
    pub job_id: String,
    pub interview_id: String,
    pub display_name: Option<String>,
    pub duration_ms: u64,
    pub has_audio: bool,
    pub has_raw_transcript: bool,
    pub marks: Vec<Mark>,
    pub words: Vec<WordDto>,
    pub key_moments: Vec<KeyMomentDto>,
    pub queue: Vec<QueueDto>,
    pub checks: Vec<RangeDto>,
    pub heard: Vec<RangeDto>,
    pub fixes: Vec<FixDto>,
    pub last_word: Option<usize>,
    pub resume_word: Option<usize>,
    pub has_locked_labelled_quote: bool,
    pub turns: Vec<TurnDto>,
    pub highlights: Vec<HighlightDto>,
    pub participant_codes: BTreeMap<String, String>,
    pub speakers: Vec<String>,
    pub speakers_guessed: bool,
    pub speaker_samples: BTreeMap<String, SpeakerSampleDto>,
    pub last_export_format: Option<ExportFormat>,
    pub word_matches: Vec<talaris_core::my_words::WordMatch>,
    pub applied_word_matches: Vec<talaris_core::my_words::AppliedWordMatch>,
    pub second_listen: Option<talaris_core::second_listen::SecondListenState>,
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
        let rec_idle = self.recording.try_lock().is_ok_and(|g| g.is_none());
        let play_idle = self.playback.try_lock().is_ok_and(|g| g.is_none());
        let export_idle = self.active_exports.try_lock().is_ok_and(|g| g.is_empty());
        let glass_idle = self.desktop_glass.try_lock().is_ok_and(|g| g.is_none());
        rec_idle && play_idle && export_idle && glass_idle && self.queue.try_is_idle()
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

fn reject(check: &Mutex<Option<storage::BundledModelCheck>>, spec: &ModelSpec) {
    check
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_default()
        .rejected(spec.file);
}

fn wake_waiting_listens(app: &AppHandle, state: &AppState) {
    if let Ok(root) = ensure_safe_jobs_root(&state.app_root) {
        for job_id in crate::second_listen::waiting_for_files(&root) {
            state.second_listen.wake(app, &job_id);
        }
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
fn stop_failure_message(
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

fn is_unfinished(job_dir: &Path) -> bool {
    let state_path = job_dir.join(STATE_FILE);
    state_path.is_file()
        && read_json::<RecordingState>(&state_path)
            .is_ok_and(|s| s.status == RecordingStatus::Recording)
}

/// Makes the repair a restart would make, so a stop that could not save does not
/// leave its interview waiting for one. A job still being recorded holds its
/// lock and is refused untouched.
fn repair_unfinished(job_dir: &Path) -> Result<(), String> {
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

/// The folder of one interview, refused when it is not inside the jobs folder.
pub fn job_dir(state: &AppState, job_id: &str) -> Result<PathBuf, String> {
    resolve_job_dir(&ensure_safe_jobs_root(&state.app_root)?, job_id)
}

fn job_detail(state: &AppState, jobs_root: &Path, job_id: &str) -> Result<JobDetailDto, String> {
    build_job_detail_with_words(jobs_root, job_id, &current_my_words(state))
}

#[cfg(test)]
fn build_job_detail(jobs_root: &Path, job_id: &str) -> Result<JobDetailDto, String> {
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
#[allow(clippy::too_many_arguments)]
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

/// Gives a new quote its second listen, first in line. Where none is given at
/// all, nothing is queued.
fn listen_to_quote(state: &AppState, dir: &Path, review: &Review, first: usize, last: usize) {
    use talaris_core::second_listen::{hold, load_second_listen, save_second_listen};

    let wanted = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .second_listen_enabled
        && !crate::second_listen::heard_by_accurate(dir);
    let Ok(duration_ms) = wav_len(&audio_path(dir)).map(samples_to_ms) else {
        return;
    };
    let _held = hold(&state.second_listen.file);
    let Ok(loaded) = load_second_listen(dir) else {
        return;
    };
    let mut listen = loaded.unwrap_or_default();
    if wanted && listen.add_quote(review, first, last, duration_ms) {
        // The quote itself is saved; a listen that cannot be queued costs only
        // the second reading.
        let _ = save_second_listen(dir, &listen);
    }
}

/// A quote taken back before its listen started leaves the line.
fn forget_quote_listen(state: &AppState, dir: &Path, review: &Review) {
    use talaris_core::second_listen::{hold, load_second_listen, save_second_listen};

    let _held = hold(&state.second_listen.file);
    if let Ok(Some(mut listen)) = load_second_listen(dir)
        && listen.drop_unquoted(review)
    {
        let _ = save_second_listen(dir, &listen);
    }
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
fn quote_passage(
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

fn lock_quote(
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
fn check_and_lock(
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
    job_id: String,
    highlight: Highlight,
    text: String,
}

fn remove_quote(review: &mut Review, job_id: &str, index: usize) -> Result<RemovedQuote, String> {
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

fn restore_quote(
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
    listen_to_quote(&state, &dir, &review, first, last);
    state.second_listen.wake(&app, &job_id);
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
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
    forget_quote_listen(&state, &dir, &review);
    *state.removed.lock().unwrap_or_else(|e| e.into_inner()) = Some(taken);
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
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
    if let Some(quote) = review.highlights.iter().find(|h| h.id == id) {
        listen_to_quote(&state, &dir, &review, quote.first, quote.last);
        state.second_listen.wake(&app, &job_id);
    }
    state.emit_job_changed(&app, &job_id);
    state.emit_state(&app);
    job_detail(&state, &j_root, &job_id)
}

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

fn load_all_jobs_with_data(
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

#[tauri::command]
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

#[tauri::command]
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

#[tauri::command]
pub fn copy_privately(text: String) -> CopyResultDto {
    clipboard::copy_privately(&text)
}

#[tauri::command]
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
    storage::preflight_no_network(&m_root)?;
    let added = tauri::async_runtime::spawn_blocking(move || -> Result<ModelInfoDto, String> {
        let spec =
            models::import_model(Path::new(&src_path), &m_root).map_err(|e| e.to_string())?;
        let path = models::installed_path(&m_root, spec);
        Ok(ModelInfoDto {
            name: spec.name.to_string(),
            file: spec.file.to_string(),
            size: spec.size,
            sha256: spec.sha256.to_string(),
            installed: path.is_some(),
            installed_path: path.map(|p| p.display().to_string()),
        })
    })
    .await
    .map_err(|e| format!("model import failed: {e}"))??;
    speech_file_added(&app, &state, &added.file);
    Ok(added)
}

/// What was decided while the file was missing or damaged is decided again, so
/// nothing waits for a restart.
fn speech_file_added(app: &AppHandle, state: &AppState, file: &str) {
    state
        .bundled_check
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_default()
        .passed(file);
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

#[tauri::command]
pub fn delete_job(
    app: AppHandle,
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
    state.emit_job_changed(&app, &job_id);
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
        let loaded = load_all_jobs_with_data(&j_root, &my_words);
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
        let loaded = load_all_jobs_with_data(&j_root, &my_words);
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
        let loaded = load_all_jobs_with_data(&j_root, &my_words);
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

#[tauri::command]
pub fn open_saved_folder(folder_path: String) -> Result<(), String> {
    let dir = PathBuf::from(&folder_path);
    storage::preflight_no_network(&dir)?;
    if !dir.is_dir() {
        return Err("That saved folder could not be found.".into());
    }
    open_folder_in_shell(&dir)
}

#[tauri::command]
pub fn open_job_folder(state: State<'_, AppState>) -> Result<(), String> {
    let dir = ensure_safe_jobs_root(&state.app_root)?;
    open_folder_in_shell(&dir)
}

#[tauri::command]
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

#[tauri::command]
pub fn open_windows_sound_settings() -> Result<(), String> {
    open_windows_settings("ms-settings:sound")
}

/// The page with the switches that lift a blocked microphone. The sound page has none.
#[tauri::command]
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
fn web_page_url(page: WebPage) -> &'static str {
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

#[tauri::command]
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

#[cfg(test)]
mod tests {
    use super::*;
    use talaris_core::audio::write_wav;
    use talaris_core::recording::RecordingSession;

    /// Intent: a recording whose save failed can be transcribed without
    /// restarting Talaris, and one still being recorded is left alone.
    #[test]
    fn an_unfinished_recording_is_repaired_once_its_writer_lets_go() {
        let tmp = tempfile::tempdir().unwrap();
        let job = tmp.path().join("job-1");
        let mut session = RecordingSession::create(&job, 16_000).unwrap();
        for _ in 0..3 {
            session.feed(&[0.1; 16_000]).unwrap();
        }

        assert!(repair_unfinished(&job).is_err());
        assert!(is_unfinished(&job));

        // A writer that fails drops its session without finishing it.
        drop(session);
        repair_unfinished(&job).unwrap();

        let state: RecordingState = read_json(&job.join(STATE_FILE)).unwrap();
        assert_eq!(state.status, RecordingStatus::Recovered);
        assert!(state.duration_ms >= 2_000, "{}", state.duration_ms);
    }

    /// A full disk must not send the person to check the microphone.
    #[test]
    fn a_failed_save_is_not_blamed_on_the_microphone() {
        let full_disk = talaris_core::Error::Io {
            path: "audio".into(),
            source: std::io::ErrorKind::StorageFull.into(),
        };
        let saving = stop_failure_message(&full_disk, 760_000, "Interview 02");
        assert!(saving.starts_with("Saving stopped at 12:40."), "{saving}");
        assert!(!saving.contains("microphone"), "{saving}");
        assert!(saving.ends_with("The rest becomes Interview 02, part 2."));

        let unplugged = talaris_core::Error::Device("unplugged".into());
        let lost = stop_failure_message(&unplugged, 760_000, "Interview 02");
        assert!(
            lost.starts_with("The microphone stopped at 12:40."),
            "{lost}"
        );
    }

    /// Intent: an interviewer with the panel closed learns that the recording
    /// stopped keeping sound, once each time, and the tray stops saying it records.
    #[test]
    fn a_closed_panel_is_told_when_a_recording_stops_keeping_sound() {
        use RecordingProblem::{MicrophoneLost, NotSaved};
        let mut watch = RecordingWatch::default();
        assert_eq!(watch.seen(None, false), None);
        let open = Some(WatchChange { open_panel: true });
        let leave = Some(WatchChange { open_panel: false });
        assert_eq!(watch.seen(Some(MicrophoneLost), false), open);
        // Once shown, a panel the person closes stays closed.
        assert_eq!(watch.seen(Some(MicrophoneLost), false), None);
        // Sound came back: the tray changes back, with nothing to open.
        assert_eq!(watch.seen(None, false), leave);
        assert_eq!(watch.seen(Some(NotSaved), false), open);

        let in_front = RecordingWatch::default().seen(Some(MicrophoneLost), true);
        assert_eq!(in_front, leave);

        for (problem, heading) in [
            (MicrophoneLost, "The microphone stopped"),
            (NotSaved, "Saving stopped"),
        ] {
            let tray = tray_status(Some(Some(problem)), None);
            assert_eq!(
                tray.tooltip,
                format!("{heading}. Right-click to stop and save")
            );
            assert_eq!(tray.record_label, "Stop and save");
        }
    }

    /// Intent (the user's ask for visible recording and Stop): the tray says
    /// Talaris is recording and offers Stop, even while an error is showing.
    #[test]
    fn tray_shows_recording_over_an_error() {
        let recording = tray_status(Some(None), Some("Mark failed: no recording"));
        assert_eq!(
            recording.tooltip,
            "Talaris is recording. Right-click to stop"
        );
        assert_eq!(recording.record_label, "Stop recording");

        let idle = tray_status(None, Some("Mark failed: no recording"));
        assert_eq!(idle.tooltip, "Talaris — Mark failed: no recording");
        assert_eq!(idle.record_label, "Start recording");
    }

    /// Intent: Help's two links open the pages of the one website Talaris has.
    #[test]
    fn help_links_point_at_the_published_site() {
        let settings = include_str!("../../../site/src/settings.ts");
        let site = settings
            .split("siteUrl: \"")
            .nth(1)
            .and_then(|rest| rest.split('"').next())
            .expect("site settings name the site address");
        assert_eq!(web_page_url(WebPage::Privacy), format!("{site}/privacy/"));
        assert_eq!(web_page_url(WebPage::Support), format!("{site}/support/"));
    }

    /// Intent: Download opens the very file the release inputs pin, whose bytes
    /// are what an import accepts.
    #[test]
    fn speech_file_downloads_are_the_pinned_files() {
        let inputs: serde_json::Value =
            serde_json::from_str(include_str!("../../../../scripts/release-inputs.json"))
                .expect("release inputs are JSON");
        for (page, spec) in [
            (WebPage::FastSpeechFile, &models::SMALL),
            (WebPage::AccurateSpeechFile, &models::LARGE_V3_TURBO_Q5_0),
        ] {
            let pinned = inputs["models"]
                .as_array()
                .and_then(|all| all.iter().find(|m| m["file"] == spec.file))
                .expect("the release inputs pin both speech files");
            assert_eq!(web_page_url(page), pinned["url"].as_str().unwrap());
        }
    }

    /// Intent, from the approved encryption plan: starting Talaris seals what an
    /// earlier version saved, keeping the student's settings; after a Windows
    /// reset it says why and changes nothing.
    #[test]
    fn starting_seals_saved_data_and_changes_nothing_when_it_cannot_open_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let settings = root.join("settings.json");
        let chosen = Settings {
            notes_folder: "D:\\Thesis notes".into(),
            ..Settings::default()
        };
        chosen.save(root).unwrap();
        let job = root.join("jobs").join("job-1");
        fs::create_dir_all(&job).unwrap();
        Manifest::create(&job, "INT-1").unwrap();
        write_wav(&job.join(AUDIO_FILE), &vec![0; 16_000]).unwrap();
        assert!(fs::read(&settings).unwrap().starts_with(b"{"));

        let state = AppState::new(root.to_path_buf());
        // Startup stops waiting after a moment and may still be sealing.
        let deadline = Instant::now() + std::time::Duration::from_secs(60);
        while state.migration.preparing().is_some() {
            assert!(Instant::now() < deadline, "sealing did not end");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        assert_eq!(state.migration.failed(), 0);
        assert_eq!(*state.last_error.lock().unwrap(), None);
        assert_eq!(*state.settings.lock().unwrap(), chosen);
        assert!(!job.join(AUDIO_FILE).exists());
        assert!(job.join(SEALED_AUDIO_FILE).is_file());
        assert!(!fs::read(&settings).unwrap().starts_with(b"{"));
        drop(state);

        // What a reset leaves: a vault key the sign-in cannot open.
        fs::write(root.join(vault::VAULT_FILE), b"{}").unwrap();
        let sealed = fs::read(&settings).unwrap();
        let state = AppState::new(root.to_path_buf());

        assert_eq!(
            *state.last_error.lock().unwrap(),
            Some(talaris_core::Error::Locked.to_string())
        );
        assert!(chosen.save(root).is_err());
        assert_eq!(fs::read(&settings).unwrap(), sealed);
        assert!(create_job_dir(&jobs_root(root), None).is_err());
        assert!(storage::delete_job(&jobs_root(root), "job-1").is_err());
        assert!(job.join(SEALED_AUDIO_FILE).is_file());
        assert_eq!(fs::read_dir(jobs_root(root)).unwrap().count(), 1);
    }

    /// Intent: a panel opened after the tray's failed Start or Stop still
    /// gets the reason, and only the first one does.
    #[test]
    fn a_failed_tray_action_waits_for_one_panel() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::new(tmp.path().to_path_buf());
        state.hold_tray_failure("No microphone was found.");
        assert_eq!(
            state.snapshot().tray_failure.as_deref(),
            Some("No microphone was found.")
        );
        state.drop_tray_failure();
        assert_eq!(state.snapshot().tray_failure, None);
    }

    /// Intent, from the approved recovery flow: a model that fails its hash on
    /// use stops counting as ready, so a replacement is offered, not Go on.
    #[cfg(windows)]
    #[test]
    fn a_model_that_fails_its_hash_on_use_stops_counting_as_ready() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::new(tmp.path().to_path_buf());
        let spec = find_model("Tiny").unwrap();
        let models = models_root(tmp.path());
        fs::create_dir_all(&models).unwrap();
        fs::File::create(models.join(spec.file))
            .unwrap()
            .set_len(spec.size)
            .unwrap();
        let exe = tmp.path().join("whisper-cli.exe");
        fs::write(&exe, b"").unwrap();
        {
            let mut settings = state.settings.lock().unwrap();
            settings.model_name = spec.name.to_string();
            settings.whisper_cli_path = exe.to_string_lossy().into_owned();
        }
        assert!(state.speech_file(spec).is_some());

        let refused = state.engine_factory()(tmp.path()).err().unwrap();
        assert!(refused.contains("did not pass verification"), "{refused}");
        assert!(state.speech_file(spec).is_none());
        assert!(!state.snapshot().selected_speech_ready);
    }

    /// Intent, DESIGN.md: when memory alone set More accurate aside and Fast
    /// turns out damaged, the failure keeps saying so and Fast is not claimed.
    #[cfg(windows)]
    #[test]
    fn a_damaged_fast_fallback_keeps_the_low_memory_reason() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::new(tmp.path().to_path_buf());
        let models = models_root(tmp.path());
        fs::create_dir_all(&models).unwrap();
        fs::File::create(models.join(models::SMALL.file))
            .unwrap()
            .set_len(models::SMALL.size)
            .unwrap();
        let exe = tmp.path().join("whisper-cli.exe");
        fs::write(&exe, b"").unwrap();
        {
            let mut settings = state.settings.lock().unwrap();
            settings.listening_choice = ListeningChoice::Accurate;
            settings.whisper_cli_path = exe.to_string_lossy().into_owned();
        }

        let refused = state.engine_factory_with(Some(0))(tmp.path())
            .err()
            .unwrap();
        assert_eq!(
            refused,
            "Not enough free memory for More accurate. Model Small did not pass verification."
        );
        assert_eq!(
            state.snapshot().listening_notice.as_deref(),
            Some("Not enough free memory for More accurate right now.")
        );
    }

    /// Intent: repeated Stop and idle tray Quit return cleanly without deadlocking.
    #[test]
    fn idle_stop_returns_snapshot_without_deadlocking() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::new(tmp.path().to_path_buf());
        let snap = stop_recording_inner(&state, None).unwrap();
        assert!(!snap.recording.active);
        assert!(snap.recording.saved_banner.is_none());
    }

    /// Intent: TALA-59, the finish card counts only the student's corrections,
    /// so the job detail says which fixed words Talaris swapped on its own.
    #[test]
    fn build_job_detail_marks_the_words_talaris_swapped_itself() {
        let tmp = tempfile::tempdir().unwrap();
        let job_dir = tmp.path().join("job-swap");
        fs::create_dir_all(&job_dir).unwrap();
        Manifest::create(&job_dir, "INT-SWAP").unwrap();
        fs::write(job_dir.join(RAW_FILE), b"{}").unwrap();

        let mut review = Review {
            words: "sa ji kash kami"
                .split(' ')
                .zip(0u64..)
                .map(|(text, i)| talaris_core::transcript::Word {
                    text: text.into(),
                    start_ms: i * 400,
                    end_ms: i * 400 + 350,
                    segment: 0,
                    speaker: Some("S1".into()),
                    p: Some(0.95),
                    speaker_source: None,
                    speaker_unsure: false,
                })
                .collect(),
            ..Review::default()
        };
        review
            .apply_auto_word_matches(&[talaris_core::my_words::MyWordEntry {
                text: "GCash".into(),
                hidden: false,
            }])
            .unwrap();
        review.replace_words(2, 2, "kaming").unwrap();
        review.save(&job_dir).unwrap();

        let detail = build_job_detail(tmp.path(), "job-swap").unwrap();
        let lines: Vec<_> = detail
            .fixes
            .iter()
            .map(|f| (f.was_text.as_str(), f.now_text.as_str(), f.by_talaris))
            .collect();
        assert_eq!(
            lines,
            [("ji kash", "GCash", true), ("kami", "kaming", false)]
        );
        let marks: Vec<_> = detail
            .words
            .iter()
            .map(|w| (w.text.as_str(), w.fixed, w.swapped_by_talaris))
            .collect();
        assert_eq!(
            marks,
            [
                ("sa", false, false),
                ("GCash", true, true),
                ("kaming", true, false),
            ]
        );
    }

    /// Intent: build_job_detail returns masked turn and quote text and keeps
    /// all restored highlight metadata after removal, restore and reload.
    #[test]
    fn build_job_detail_masks_turn_and_quote_and_keeps_restored_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        let job_id = "job-mask-undo";
        let job_dir = tmp.path().join(job_id);
        fs::create_dir_all(&job_dir).unwrap();
        Manifest::create(&job_dir, "INT-MASK-1").unwrap();
        fs::write(job_dir.join(RAW_FILE), b"{}").unwrap();

        let mut review = Review {
            words: vec![
                talaris_core::transcript::Word {
                    text: "Met".into(),
                    start_ms: 0,
                    end_ms: 200,
                    segment: 0,
                    speaker: Some("S1".into()),
                    p: Some(0.95),
                    speaker_source: None,
                    speaker_unsure: false,
                },
                talaris_core::transcript::Word {
                    text: "Maria".into(),
                    start_ms: 200,
                    end_ms: 450,
                    segment: 0,
                    speaker: Some("S1".into()),
                    p: Some(0.95),
                    speaker_source: None,
                    speaker_unsure: false,
                },
                talaris_core::transcript::Word {
                    text: "today.".into(),
                    start_ms: 450,
                    end_ms: 700,
                    segment: 0,
                    speaker: Some("S1".into()),
                    p: Some(0.95),
                    speaker_source: None,
                    speaker_unsure: false,
                },
            ],
            ..Review::default()
        };
        let hl_idx = review.add_highlight(0, 2).unwrap();
        review.highlights[hl_idx].labels = vec!["Privacy".into()];
        review.highlights[hl_idx].note = "keep this note".into();
        review.highlights[hl_idx].heard = true;
        review.highlights[hl_idx].checked = true;
        review.set_hidden(hl_idx, vec![1]).unwrap();
        let saved = review.highlights[hl_idx].clone();
        review.remove_highlight(hl_idx).unwrap();
        review.save(&job_dir).unwrap();

        let mut reloaded = Review::load(&job_dir).unwrap();
        reloaded.restore_highlight(0, saved.clone()).unwrap();
        reloaded.save(&job_dir).unwrap();

        let detail = build_job_detail(tmp.path(), job_id).unwrap();
        assert_eq!(detail.turns.len(), 1);
        assert!(detail.turns[0].text.contains("[name]"));
        assert!(!detail.turns[0].text.contains("Maria"));
        assert_eq!(detail.highlights.len(), 1);
        let hl = &detail.highlights[0];
        assert!(hl.text.contains("[name]"));
        assert!(!hl.text.contains("Maria"));
        assert_eq!(hl.id, saved.id);
        assert_eq!((hl.first, hl.last), (0, 2));
        assert_eq!(hl.labels, vec!["Privacy"]);
        assert_eq!(hl.note, "keep this note");
        assert!(hl.heard);
        assert!(hl.checked);
        assert_eq!(hl.hidden, vec![1]);
    }

    /// Intent: a refused Start says why and leaves no empty job behind.
    #[test]
    #[ignore = "needs a computer with no microphone"]
    fn starting_without_a_microphone_is_refused_and_leaves_no_job() {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::new(tmp.path().to_path_buf());
        let error = start_recording_inner(&state, None).unwrap_err();
        assert_eq!(
            error,
            "No microphone was found. Plug one in, then try again."
        );
        assert!(!state.recording_status().active);
        let jobs = fs::read_dir(jobs_root(tmp.path())).unwrap();
        assert_eq!(jobs.count(), 0);
    }

    /// Intent: TALA-28 part 2 suggests More accurate only when 1 hour takes <= 1 hour,
    /// and falls back to Fast when accurate is damaged or memory is short.
    #[test]
    fn listening_choice_suggestion_and_memory_fallback() {
        assert_eq!(suggested_listening_choice(None), ListeningChoice::Fast);
        assert_eq!(
            suggested_listening_choice(Some(3600)),
            ListeningChoice::Accurate
        );
        assert_eq!(
            suggested_listening_choice(Some(3601)),
            ListeningChoice::Fast
        );
        assert_eq!(
            suggested_listening_choice(Some(5640)),
            ListeningChoice::Fast
        );

        let mut settings = Settings {
            listening_choice: ListeningChoice::Accurate,
            ..Settings::default()
        };
        let min = storage::ACCURATE_MODEL_MIN_FREE_MEMORY_BYTES;

        let (spec, notice) = select_model_for_settings(&settings, false, Some(min));
        assert_eq!(spec.file, models::LARGE_V3_TURBO_Q5_0.file);
        assert!(notice.is_none());

        let (spec, notice) = select_model_for_settings(&settings, false, Some(min - 1));
        assert_eq!(spec.file, models::SMALL.file);
        assert!(notice.is_some());

        let (spec, notice) = select_model_for_settings(&settings, true, Some(min * 2));
        assert_eq!(spec.file, models::SMALL.file);
        assert!(notice.is_some());

        // Explicit Tiny/Base/Medium selection is respected unchanged.
        settings.model_name = "Base".to_string();
        let (spec, notice) = select_model_for_settings(&settings, false, Some(min - 1));
        assert_eq!(spec.file, models::BASE.file);
        assert!(notice.is_none());
    }

    /// Intent: TALA-24 — 12 interviews with 60 locked labelled quotes load into
    /// the theme table in under a second, and unlocked labelled quotes appear in
    /// the left-out count.
    #[test]
    fn build_theme_table_handles_12_interviews_60_quotes_and_left_out() {
        let tmp = tempfile::tempdir().unwrap();
        let themes = ["Cost", "Time lost", "Safety", "Trust", "Routes", "Comfort"];
        for i in 0..12 {
            let job_id = format!("job-{i:02}");
            let dir = tmp.path().join(&job_id);
            fs::create_dir_all(&dir).unwrap();
            let mut manifest = Manifest::create(&dir, &format!("INT-{i:02}")).unwrap();
            manifest.display_name = Some(format!("Interview {:02}", i + 1));
            manifest
                .participant_codes
                .insert("S1".into(), format!("P{:02}", i + 1));
            manifest.save(&dir).unwrap();
            fs::write(dir.join(RAW_FILE), b"{}").unwrap();

            let mut review = Review::default();
            let mut cursor = 0usize;
            for q in 0..5 {
                for w in ["Um", "sample", "quote", "words", "here"] {
                    review.words.push(talaris_core::transcript::Word {
                        text: w.into(),
                        start_ms: (cursor as u64) * 200,
                        end_ms: (cursor as u64) * 200 + 180,
                        segment: 0,
                        speaker: Some("S1".into()),
                        speaker_source: None,
                        speaker_unsure: false,
                        p: Some(0.95),
                    });
                    cursor += 1;
                }
                let hl_idx = review.add_highlight(cursor - 5, cursor - 1).unwrap();
                review.highlights[hl_idx].labels = vec![themes[(i + q) % themes.len()].into()];
                review.highlights[hl_idx].checked = true;
                review.highlights[hl_idx].heard = true;
            }
            if i == 0 {
                // Add one unlocked labelled quote to verify left-out tracking.
                let hl_idx = review.add_highlight(0, 4).unwrap();
                review.highlights[hl_idx].labels = vec!["Cost".into()];
                review.highlights[hl_idx].checked = false;
            }
            review.save(&dir).unwrap();
        }

        let start = std::time::Instant::now();
        let table = build_theme_table(tmp.path(), &[]);
        let elapsed = start.elapsed();

        assert_eq!(table.people.len(), 12);
        let total_quotes: usize = table.rows.iter().map(|r| r.quote_count).sum();
        assert_eq!(total_quotes, 60);
        assert_eq!(table.left_out_count, 1);
        assert!(table.first_left_out.is_some());
        assert!(
            elapsed.as_millis() < 1000,
            "expected build_theme_table < 1000ms, got {}ms",
            elapsed.as_millis()
        );
    }

    /// Two spoken words and, unless `sound` is false, a sound file beside them.
    fn heard_job(dir: &Path, sound: bool) -> Review {
        let word = |text: &str, start_ms, end_ms| talaris_core::transcript::Word {
            text: text.into(),
            start_ms,
            end_ms,
            segment: 0,
            speaker: Some("1".into()),
            p: Some(0.95),
            speaker_source: None,
            speaker_unsure: false,
        };
        let mut review = Review {
            words: vec![word("Mahal", 0, 400), word("talaga.", 420, 900)],
            ..Review::default()
        };
        review.mark_heard(0, 1).unwrap();
        if sound {
            write_wav(&dir.join(AUDIO_FILE), &vec![0; 16_000 * 4]).unwrap();
        }
        review
    }

    /// Intent: a new lock or check needs the sound, while a quote may still wait.
    #[test]
    fn a_missing_sound_file_takes_no_new_lock_or_check() {
        let tmp = tempfile::tempdir().unwrap();
        let mut review = heard_job(tmp.path(), false);
        review.add_check(0, 1).unwrap();

        quote_passage(&mut review, tmp.path(), 0, 1, false).unwrap();
        assert!(!review.highlights[0].checked);
        assert!(lock_quote(&mut review, tmp.path(), 0, true).is_err());
        assert!(check_and_lock(&mut review, tmp.path(), 0, 1).is_err());
        assert!(quote_passage(&mut review, tmp.path(), 0, 0, true).is_err());

        let wav = tmp.path().join(AUDIO_FILE);
        for unfit in [None, Some(0)] {
            match unfit {
                // Not a sound file at all, then one that ends before the words.
                None => fs::write(&wav, b"sound").unwrap(),
                Some(samples) => write_wav(&wav, &vec![0; samples]).unwrap(),
            }
            assert!(lock_quote(&mut review, tmp.path(), 0, true).is_err());
            assert!(check_and_lock(&mut review, tmp.path(), 0, 1).is_err());
            assert!(quote_passage(&mut review, tmp.path(), 0, 0, true).is_err());
        }
        write_wav(&wav, &vec![0; 16_000 * 4]).unwrap();
        check_and_lock(&mut review, tmp.path(), 0, 1).unwrap();
        assert!(review.highlights[0].checked);
    }

    /// Intent: Undo puts back a quote that was taken out, lock and all, and
    /// cannot make up a locked quote over words nobody heard or that changed.
    #[test]
    fn undo_restores_only_a_quote_that_was_really_taken_out() {
        let tmp = tempfile::tempdir().unwrap();
        let mut review = heard_job(tmp.path(), true);
        quote_passage(&mut review, tmp.path(), 0, 1, true).unwrap();
        let id = review.highlights[0].id.clone();
        assert!(restore_quote(None, &mut review, "a", 0, &id).is_err());
        let taken = remove_quote(&mut review, "a", 0).unwrap();
        assert!(restore_quote(Some(&taken), &mut review, "a", 0, "made-up").is_err());
        assert!(restore_quote(Some(&taken), &mut review, "b", 0, &id).is_err());

        review.replace_words(0, 0, "Mura").unwrap();
        assert!(restore_quote(Some(&taken), &mut review, "a", 0, &id).is_err());
        review.undo_fix(0).unwrap();

        restore_quote(Some(&taken), &mut review, "a", 0, &id).unwrap();
        assert!(review.highlights[0].checked);
        assert!(restore_quote(Some(&taken), &mut review, "a", 0, &id).is_err());
    }
}
