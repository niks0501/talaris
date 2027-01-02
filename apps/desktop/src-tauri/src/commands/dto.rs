use super::*;

pub struct ActiveRecording {
    pub job_id: String,
    pub interview_id: String,
    pub job_dir: PathBuf,
    pub recorder: MicRecorder,
}

#[cfg_attr(test, derive(ts_rs::TS))]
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

#[cfg_attr(test, derive(ts_rs::TS))]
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
    pub jobs_root_sync_warning: Option<Plain>,
    pub last_error: Option<Plain>,
    /// Why the tray's Start or Stop failed, until a panel has taken it.
    pub tray_failure: Option<Plain>,
    pub protection: ProtectionDto,
    pub bundled_speech_ready: bool,
    pub bundled_both_ready: bool,
    pub engine_ready: bool,
    pub listening_notice: Option<Plain>,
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

#[cfg_attr(test, derive(ts_rs::TS))]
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

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct SpeakerSampleDto {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[cfg_attr(test, derive(ts_rs::TS))]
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

#[cfg_attr(test, derive(ts_rs::TS))]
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

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct KeyMomentDto {
    pub turn_index: usize,
    pub first_word: usize,
    pub last_word: usize,
    pub time_ms: u64,
    pub source: KeyMomentSource,
    pub locked: bool,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct RangeDto {
    pub first: usize,
    pub last: usize,
}

#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "QueueItemDto"))]
#[derive(Debug, Clone, Serialize)]
pub struct QueueDto {
    pub turn_index: usize,
    pub first: usize,
    pub last: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub kind: QueueKind,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct PassageResultDto {
    /// False when the clip was stopped or replaced before its end.
    pub completed: bool,
    pub detail: Option<JobDetailDto>,
    /// The listen counts, but Study cues could not keep its record of it.
    pub study_unsaved: bool,
}

#[cfg_attr(test, derive(ts_rs::TS))]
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

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct ReplaceAudioResultDto {
    pub detail: JobDetailDto,
    pub length_mismatch: bool,
    pub old_duration_ms: u64,
    pub new_duration_ms: u64,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, serde::Deserialize)]
pub struct SpeakerCodeEntryDto {
    pub label: String,
    pub code: String,
}

#[cfg_attr(test, derive(ts_rs::TS))]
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

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct ThemeRowDto {
    pub key: String,
    pub name: String,
    pub people_count: usize,
    pub quote_count: usize,
    pub quotes: Vec<ThemeQuoteDto>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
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
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct UnreadableInterview {
    pub name: String,
    pub reason: Plain,
}

#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "ChapterNoteCounts"))]
#[derive(Debug, Clone, Serialize)]
pub struct ChapterNoteDto {
    #[serde(flatten)]
    pub counts: NoteCounts,
    pub unreadable: Vec<UnreadableInterview>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct ThemeTableDto {
    pub unreadable: Vec<UnreadableInterview>,
    pub rows: Vec<ThemeRowDto>,
    pub people: Vec<String>,
    pub left_out_count: usize,
    pub first_left_out: Option<LeftOutQuoteDto>,
    pub left_out: Vec<LeftOutQuoteDto>,
    pub clip_count: usize,
    pub total_clip_ms: u64,
}

#[cfg_attr(test, derive(ts_rs::TS))]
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
    pub error_message: Option<Plain>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct ThemeUndoEntryDto {
    pub job_id: String,
    pub interview_id: String,
    pub highlight_id: String,
    pub old_labels: Vec<String>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct ThemeMutationResultDto {
    pub table: ThemeTableDto,
    pub undo: Vec<ThemeUndoEntryDto>,
    pub joined_existing: bool,
    pub canonical_name: String,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize)]
pub struct JobDetailDto {
    pub second_listen_warning: Option<Plain>,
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
    /// Present only while the interview has finished passages but no transcript.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub early_text: Option<EarlyTextDto>,
}

/// The text of the passages finished so far, shown read-only.
#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct EarlyTextDto {
    pub up_to_ms: u64,
    pub passages: Vec<EarlyPassageDto>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct EarlyPassageDto {
    pub start_ms: u64,
    pub text: String,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
pub struct ModelInfoDto {
    pub name: String,
    pub file: String,
    pub size: u64,
    pub sha256: String,
    pub installed: bool,
    pub installed_path: Option<String>,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SpeechPage {
    SpeechFiles,
    Models,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WordDirection {
    Next,
    Previous,
}

#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ListenChoice {
    First,
    Second,
}
