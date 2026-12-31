export type QueueMode = "quiet" | "fast";

export type WebPage = "privacy" | "support" | "fast-speech-file" | "accurate-speech-file";

export type ListeningChoice = "fast" | "accurate";

export type FirstOpenListeningMode = "minutes" | "none";

export type WordMatchMode = "hear" | "auto";

export type TableShape = "auto" | "stack" | "side";

export interface MyWordEntryDto {
  text: string;
  hidden: boolean;
}

export interface WordMatchDto {
  entry: string;
  first: number;
  last: number;
  text: string;
  start_ms: number;
  end_ms: number;
  speaker?: string | null;
  before: string;
  after: string;
  distance: number;
  auto_safe: boolean;
}

export interface AppliedWordMatchDto {
  id: string;
  entry: string;
  original_text: string;
  first: number;
  last: number;
  start_ms: number;
  end_ms: number;
  undone?: boolean;
}

export type ExportFormat = "docx" | "markdown" | "txt" | "json" | "srt" | "vtt";

export interface SettingsDto {
  wake_shortcut: string;
  mark_shortcut: string;
  mode: QueueMode;
  whisper_cli_path: string;
  model_name: string;
  language: string;
  notes_folder: string;
  last_export_format: ExportFormat;
  desktop_glass: boolean;
  input_device?: string | null;
  mic_setup_done?: boolean;
  tips_seen?: string[];
  listening_choice?: ListeningChoice;
  listening_setup_done?: boolean;
  first_open_listening?: FirstOpenListeningMode;
  measured_fast_seconds_per_hour?: number | null;
  measured_accurate_seconds_per_hour?: number | null;
  my_words?: MyWordEntryDto[];
  my_words_setup_done?: boolean;
  speech_files_setup_done?: boolean;
  word_match_mode?: WordMatchMode;
  table_shape?: TableShape;
  second_listen_enabled?: boolean;
  recovery_reminder_dismissed?: boolean;
}

export interface InputDeviceInfoDto {
  name: string;
  is_default: boolean;
}

export interface MicTestResultDto {
  heard: boolean;
  peak: number;
  device_name: string;
  message: string;
}

export interface RecoveryItemDto {
  job_id: string;
  interview_id: string;
  duration_ms: number | null;
  error: string | null;
}

export interface QueueSnapshotDto {
  active_job_id: string | null;
  active_interview_id: string | null;
  paused_job_id: string | null;
  status: "idle" | "queued" | "running" | "paused" | "cancelled" | "failed";
  mode: QueueMode;
  done_chunks: number;
  total_chunks: number;
  estimated_minutes_left?: number | null;
  queued_job_ids: string[];
  last_error: string | null;
  last_error_message?: string | null;
}

export interface JobSummaryDto {
  unreadable?: string | null;
  job_id: string;
  interview_id: string;
  display_name?: string | null;
  size_bytes?: number;
  recording_status: "none" | "recording" | "finished" | "recovered";
  duration_ms: number;
  has_audio: boolean;
  has_raw_transcript: boolean;
  mark_count: number;
  highlight_count: number;
  checked_highlight_count: number;
  has_locked_labelled_quote?: boolean;
  /** Open quotes and marked moments, which the finish waits for. */
  to_check?: number;
  to_check_sound_ms?: number;
  total_key_moments?: number;
  remaining_key_moments?: number;
  resume_word?: number | null;
  last_export_format: ExportFormat | null;
  queued: boolean;
  transcribing: boolean;
  paused: boolean;
  chunks_done: number;
  chunks_total: number;
  /** A question asked inside Talaris that is waiting, or came and was not looked at. */
  ask?: AskMark | null;
}

export interface RecordingStatusDto {
  active: boolean;
  job_id: string | null;
  interview_id: string | null;
  duration_ms: number;
  input_level: number;
  saved_banner: string | null;
  /** Why a running recording is no longer keeping sound. */
  problem: "microphone_lost" | "not_saved" | null;
}

export interface AppSnapshotDto {
  settings: SettingsDto;
  /** What each waiting passage costs on top of its sound on this PC. */
  passage_extra_ms?: number;
  recording: RecordingStatusDto;
  queue: QueueSnapshotDto;
  recovery: RecoveryItemDto[];
  jobs: JobSummaryDto[];
  jobs_bytes?: number;
  jobs_root: string;
  models_root: string;
  jobs_root_sync_warning: string | null;
  last_error: string | null;
  /** Why the tray's Start or Stop failed, until a panel has taken it. */
  tray_failure?: string | null;
  protection?: ProtectionDto;
  bundled_speech_ready?: boolean;
  bundled_both_ready?: boolean;
  engine_ready?: boolean;
  listening_notice?: string | null;
  damaged_model_files?: string[];
  /** A speech file of this way is here and has not failed its check. */
  fast_file_added?: boolean;
  accurate_file_added?: boolean;
  /** The files are still being read, so none can be called missing yet. */
  speech_files_checking?: boolean;
  /** The model the next transcription would use, and whether it can. */
  selected_model?: string;
  selected_speech_ready?: boolean;
  timing_in_progress?: boolean;
  timing_failed?: boolean;
}

export interface ProtectionDto {
  locked: boolean;
  /** Locked, and a recovery key was made that could open it. */
  can_unlock: boolean;
  recovery_key: boolean;
  preparing: { done: number; total: number; percent: number } | null;
  /** Saved items that could not be encrypted. */
  unsealed: number;
  locked_interviews: number;
  set_aside_interviews: number;
}

export interface MarkDto {
  offset_ms: number;
  created_unix_ms: number;
}

export interface SpeakerSampleDto {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface TurnDto {
  index: number;
  first_word: number;
  last_word: number;
  speaker: string | null;
  participant_code: string | null;
  start_ms: number;
  end_ms: number;
  text: string;
  boundary_ms_after: number | null;
  speaker_unsure?: boolean;
  speaker_guessed?: boolean;
}

export interface RangeDto {
  first: number;
  last: number;
}

/** One passage waiting to be heard and judged, in the order it is asked for. */
export interface QueueItemDto {
  turn_index: number;
  first: number;
  last: number;
  start_ms: number;
  end_ms: number;
  kind: "quote" | "marked" | "spot";
}

export interface PassageResultDto {
  completed: boolean;
  detail: JobDetailDto | null;
  study_unsaved: boolean;
}

export interface HighlightDto {
  index: number;
  id?: string;
  first: number;
  last: number;
  checked: boolean;
  labels?: string[];
  note?: string;
  heard?: boolean;
  hidden?: number[];
  text: string;
  speaker: string | null;
  participant_code: string | null;
  time_range: string;
}

export interface WordDto {
  index: number;
  text: string;
  start_ms: number;
  end_ms: number;
  speaker: string | null;
  p: number | null;
  hidden: boolean;
  unclear: boolean;
  fixed: boolean;
  /** Still reads as Talaris's own My words swap left it. */
  swapped_by_talaris: boolean;
}

export interface KeyMomentDto {
  turn_index: number;
  first_word: number;
  last_word: number;
  time_ms: number;
  source: "marked" | "unclear";
  locked: boolean;
}

export interface FixDto {
  index: number;
  first: number;
  last: number;
  was_text: string;
  now_text: string;
  /** Talaris made this change from My words on its own. */
  by_talaris: boolean;
  /** The words were picked from the two readings. */
  picked?: boolean;
}

export interface ReplaceAudioResultDto {
  detail: JobDetailDto;
  length_mismatch: boolean;
  old_duration_ms: number;
  new_duration_ms: number;
}

export interface SpeakerCodeEntryDto {
  label: string;
  code: string;
}

export type CueKind = "revisit" | "exam_hint";

export interface StudyCueDto {
  highlight: string;
  kind: CueKind;
  /** False once the passage was unlocked or changed; it is then never copied. */
  current: boolean;
  first: number;
  start_ms: number;
}

export interface MarkContextDto {
  mark_ms: number;
  start_ms: number;
  end_ms: number;
  past_sound?: boolean;
}

export interface StudyDto {
  contexts: MarkContextDto[];
  times_text: string;
  times_stamp?: string;
  cues: StudyCueDto[];
  text: string;
  stamp?: string;
  error: string | null;
  /** Set by the page when a saved change could not be read back; the next read replaces it. */
  stale?: boolean;
}

export interface StudyCopyDto {
  ok: boolean;
  changed: boolean;
  message: string;
  text: string;
}

/** A removed cue, handed back unchanged by Undo. */
export interface StoredCueDto {
  list: "study";
  highlight: string;
  kind: CueKind;
  source: string;
  revision: string;
}

/** `by` is null for work no window asked for, such as the background second listen. */
export interface JobChangedDto {
  jobId: string;
  by: { window: string; command: string } | null;
}

export interface JobDetailDto {
  second_listen_warning?: string | null;
  job_id: string;
  interview_id: string;
  display_name?: string | null;
  duration_ms: number;
  has_audio: boolean;
  has_raw_transcript: boolean;
  marks: MarkDto[];
  words?: WordDto[];
  key_moments?: KeyMomentDto[];
  queue?: QueueItemDto[];
  checks?: RangeDto[];
  heard?: RangeDto[];
  fixes?: FixDto[];
  last_word?: number | null;
  resume_word?: number | null;
  has_locked_labelled_quote?: boolean;
  turns: TurnDto[];
  highlights: HighlightDto[];
  participant_codes: Record<string, string>;
  speakers: string[];
  speakers_guessed?: boolean;
  speaker_samples?: Record<string, SpeakerSampleDto>;
  last_export_format: ExportFormat | null;
  word_matches?: WordMatchDto[];
  applied_word_matches?: AppliedWordMatchDto[];
  second_listen?: SecondListenStateDto | null;
}

export interface ModelInfoDto {
  name: string;
  file: string;
  size: number;
  sha256: string;
  installed: boolean;
  installed_path: string | null;
}

export interface CopyResultDto {
  ok: boolean;
  message: string;
  text: string;
}

export interface ThemeQuoteDto {
  job_id: string;
  interview_id: string;
  interview_name: string;
  highlight_index: number;
  highlight_id: string;
  first_word: number;
  speaker_code: string;
  text: string;
  start_ms: number;
  end_ms: number;
  note: string;
  checked: boolean;
  heard: boolean;
  has_audio: boolean;
  labels: string[];
}

export interface ThemeRowDto {
  key: string;
  name: string;
  people_count: number;
  quote_count: number;
  quotes: ThemeQuoteDto[];
}

export interface LeftOutQuoteDto {
  job_id: string;
  interview_id: string;
  interview_name: string;
  highlight_index: number;
  first_word: number;
  speaker_code: string;
  text: string;
  labels: string[];
}

export interface UnreadableInterview {
  name: string;
  reason: string;
}

export interface ThemeTableDto {
  unreadable?: UnreadableInterview[];
  rows: ThemeRowDto[];
  people: string[];
  left_out_count: number;
  first_left_out: LeftOutQuoteDto | null;
  left_out: LeftOutQuoteDto[];
  clip_count?: number;
  total_clip_ms?: number;
}

/** Counted by the core over the quotes the theme table saves. */
export interface ChapterNoteCounts {
  unreadable?: UnreadableInterview[];
  transcribed: number;
  quotes: number;
  interviews: number;
  corrected: number;
  unclear: number;
  unlocked: number;
  outside_table: number;
  /** Interviews whose text an AI app read. */
  ai_interviews: number;
  ai_claude: boolean;
  ai_chatgpt: boolean;
  ai_antigravity: boolean;
  /** An AI reached by copy and paste. */
  ai_other: boolean;
}

export type SaveErrorKind = "file_open" | "disk_full" | "folder_gone" | "other";

export interface ThemeSaveResultDto {
  ok: boolean;
  path: string;
  file_name: string;
  folder_name: string;
  folder_path: string;
  clip_count: number;
  missing_audio_count: number;
  total_duration_ms: number;
  error_kind: SaveErrorKind | null;
  error_message: string | null;
}

export interface ThemeUndoEntryDto {
  job_id: string;
  interview_id: string;
  highlight_id: string;
  old_labels: string[];
}

export interface ThemeMutationResultDto {
  table: ThemeTableDto;
  undo: ThemeUndoEntryDto[];
  joined_existing: boolean;
  canonical_name: string;
}

export type SecondListenWindowStatus = "pending" | "running" | "done" | "skipped" | "failed";
export type SecondListenOutcome = "agree" | "diff" | "whole_line_diff";
export type SecondListenDecision = "none" | "first" | "second";

export interface ListenProofDto {
  model_file: string;
  model_sha256: string;
  language: string;
  threads: number;
  quiet_mode: boolean;
}

export interface WordDiffDto {
  first_text: string;
  second_text: string;
  same: boolean;
  first_word_index: number | null;
}

export interface SecondListenWindowDto {
  id: number;
  start_ms: number;
  end_ms: number;
  turn_indices: number[];
  has_live_mark: boolean;
  min_score?: number | null;
  first_word: number;
  last_word: number;
  status: SecondListenWindowStatus;
  first_text: string;
  second_text?: string | null;
  diffs: WordDiffDto[];
  outcome?: SecondListenOutcome | null;
  decision: SecondListenDecision;
  heard_first: boolean;
  heard_second: boolean;
  error?: string | null;
}

export interface SecondListenStateDto {
  enabled: boolean;
  skipped_reason?: string | null;
  paused_reason?: string | null;
  first_proof?: ListenProofDto | null;
  second_proof?: ListenProofDto | null;
  windows: SecondListenWindowDto[];
  /** Windows asked for by a quote rather than a key moment. */
  quote_windows?: number[];
}

export interface ModelInfoDto {
  name: string;
  file: string;
  size: number;
  sha256: string;
  installed: boolean;
  installed_path: string | null;
}

export interface CopyResultDto {
  ok: boolean;
  message: string;
  text: string;
}

export type AskAppKind = "claude" | "chatgpt" | "antigravity" | "other";
/** Why an answer asked for inside Talaris did not come. */
export type AskFailure =
  | "signed_out"
  | "limit"
  | "offline"
  | "refused"
  | "no_quotes"
  | "managed"
  | "outdated"
  | "unverified"
  | "too_long"
  | "stopped"
  | "other";
export type AskQuestion = "missed" | "test" | "own";
export type AskScope = "locked" | "picked" | "whole";

/** How far an answer asked for inside Talaris has come. */
export type AskStage = "reading" | "writing" | "checking";

export type AskMark = { app: string } & ({ state: "asking" } | { state: "ready"; count: number } | { state: "failed" });

export interface AskAnswerDto {
  app: string;
  at_unix_ms: number;
  share_id?: string | null;
  question?: string;
  /** The words that were hidden when it was asked. */
  hidden?: string[];
  findings: unknown[];
}

export interface AskShareRequest {
  question: AskQuestion;
  own_question: string;
  scope: AskScope;
  /** Start and end of each ticked turn. */
  picked: [number, number][];
  hidden: string[];
}

export interface AskShareDto {
  text: string;
  question: string;
  passages: number;
  hidden: number;
}

/** A pressed quote as the sheet showed it, so only that one can be credited. */
export interface AskPressedQuote {
  finding: number;
  quote: number;
  answered_at_unix_ms: number;
  text: string;
  first: number;
  last: number;
}

export interface CheckedQuoteDto {
  text: string;
  kind: "exact" | "differs" | "missing";
  first?: number;
  last?: number;
  turn?: number;
  said?: string;
}

export interface CheckedFindingDto {
  finding: string;
  quotes: CheckedQuoteDto[];
}

export interface AskShareRecordDto {
  id: string;
  app: string;
  at_unix_ms: number;
  scope: AskScope;
  passages: number;
  hidden: number;
  text: string;
  read: boolean;
  question?: string;
}

export interface AskStatusDto {
  record: {
    keep_on_pc: boolean;
    shares: AskShareRecordDto[];
    answer: AskAnswerDto | null;
    /** The answers before the newest one, newest first. */
    earlier?: AskAnswerDto[];
    found: { start_ms: number; end_ms: number; app: string }[];
  };
  findings: CheckedFindingDto[];
  /** When the answer whose findings these are came. */
  viewing: number | null;
  /** This interview's share. */
  active: { app: string; record_id: string; job_id: string; stage: AskStage } | null;
  /** The apps set up to answer inside Talaris. */
  set_up: AskAppKind[];
  /** The apps whose program is on this PC. */
  installed: AskAppKind[];
  unanswered: { app: string; kind: AskFailure; resets_unix_ms?: number | null } | null;
  /** A question asked without internet, kept until it is sent or discarded. */
  draft: { app: AskAppKind; at_unix_ms: number; text: string; hidden: string[]; changed: boolean; outdated: boolean } | null;
  sign_in: { app: AskAppKind; failed: { kind: AskFailure } | null } | null;
  /** The app asked last on this PC. */
  last_app: AskAppKind | null;
  online: boolean;
}
