import type { Plain } from "./plain.ts";
import type { SearchResultsDto } from "./search-types.ts";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  Agreed,
  CopyWhich,
  HighlightDto,
  ListenChoice,
  SpeechPage,
  VoiceNoteInputDto,
  VoiceNotesImportResultDto,
  WordDirection,
  WordsMode,
  WebPage,
  AskAppKind,
  AskPressedQuote,
  AskShareDto,
  AskShareRequest,
  AskStatusDto,
  AppSnapshotDto,
  CopyResultDto,
  ExportFormat,
  InputDeviceInfoDto,
  JobChangedDto,
  JobDetailDto,
  PassageResultDto,
  MicTestResultDto,
  ModelInfoDto,
  QueueMode,
  RecordingStatusDto,
  ReplaceAudioResultDto,
  SettingsDto,
  SpeakerCodeEntryDto,
  ThemeMutationResultDto,
  ThemeSaveResultDto,
  ThemeTableDto,
  ChapterNoteCounts,
  FolderDto,
  ThemeUndoEntryDto,
  CueKind,
  StoredCueDto,
  StudyCopyDto,
  ExcerptsDto,
  ExcerptsRequest,
  StudyPayload,
} from "./types";

export const api = {
  getSnapshot: () => invoke<AppSnapshotDto>("get_snapshot"),
  searchRecordings: (query: string, folderId: string | null = null, limit: number | null = null) =>
    invoke<SearchResultsDto>("search_recordings", { query, folderId, limit }),
  getRecordingStatus: () => invoke<RecordingStatusDto>("get_recording_status"),
  openJobFolder: () => invoke<void>("open_job_folder"),
  openNotesFolder: () => invoke<void>("open_notes_folder"),
  openWindowsSoundSettings: () => invoke<void>("open_windows_sound_settings"),
  openWindowsMicrophoneSettings: () => invoke<void>("open_windows_microphone_settings"),
  openWebPage: (page: WebPage) => invoke<void>("open_web_page", { page }),
  dismissRecovery: () => invoke<void>("dismiss_recovery"),
  hidePanel: () => invoke<void>("hide_panel"),
  openSpeechPage: (page: SpeechPage) => invoke<void>("open_speech_page", { page }),
  takeAskedPage: () => invoke<SpeechPage | null>("take_asked_page"),
  openReviewWindow: (jobId?: string, ask = false) =>
    invoke<void>("open_review_window", { jobId: jobId ?? null, ask }),
  openReviewAtWord: (jobId: string, firstWord: number) =>
    invoke<void>("open_review_at_word", { jobId, firstWord }),

  startRecording: (interviewId?: string) =>
    invoke<AppSnapshotDto>("start_recording", { interviewId: interviewId ?? null }),
  trayFailureTaken: () => invoke<void>("tray_failure_taken"),
  stopRecording: () => invoke<AppSnapshotDto>("stop_recording"),
  markMoment: () => invoke<AppSnapshotDto>("mark_moment"),

  importAudio: (path: string, enqueue: boolean) =>
    invoke<AppSnapshotDto>("import_audio_file", { path, enqueue }),
  importAudioNamed: (path: string, enqueue: boolean) =>
    invoke<string>("import_audio_named", { path, enqueue }),
  suggestNameFromFilename: (path: string) =>
    invoke<string | null>("suggest_name_from_filename", { path }),
  importVoiceNotes: (
    notes: VoiceNoteInputDto[],
    enqueue: boolean,
    name?: string | null,
  ) =>
    invoke<VoiceNotesImportResultDto>("import_voice_notes", {
      notes,
      enqueue,
      name: name ?? null,
    }),
  combineRecordings: (jobIds: string[], enqueue: boolean, name?: string | null) =>
    invoke<AppSnapshotDto>("combine_recordings", {
      jobIds,
      enqueue,
      name: name ?? null,
    }),
  enqueueTranscription: (jobId: string) =>
    invoke<AppSnapshotDto>("enqueue_transcription", { jobId }),
  setQueueMode: (mode: QueueMode) => invoke<AppSnapshotDto>("set_queue_mode", { mode }),
  pauseQueue: () => invoke<AppSnapshotDto>("pause_queue"),
  resumeQueue: () => invoke<AppSnapshotDto>("resume_queue"),
  cancelQueue: () => invoke<AppSnapshotDto>("cancel_queue"),

  saveSettings: (settings: SettingsDto) =>
    invoke<AppSnapshotDto>("save_settings", { settings }),

  getJobDetail: (jobId: string) => invoke<JobDetailDto>("get_job_detail", { jobId }),
  applyWordMatch: (jobId: string, first: number, last: number, entry: string) =>
    invoke<JobDetailDto>("apply_word_match", { jobId, first, last, entry }),
  refuseWordMatch: (jobId: string, first: number, last: number, entry: string) =>
    invoke<JobDetailDto>("refuse_word_match", { jobId, first, last, entry }),
  applyAutoWordMatches: (jobId: string) =>
    invoke<JobDetailDto>("apply_auto_word_matches", { jobId }),
  undoAppliedWordMatch: (jobId: string, matchId: string) =>
    invoke<JobDetailDto>("undo_applied_word_match", { jobId, matchId }),
  playWordMatch: (jobId: string, startMs: number, endMs: number) =>
    invoke<void>("play_word_match", { jobId, startMs, endMs }),
  assignSpeaker: (jobId: string, first: number, last: number, label: string | null) =>
    invoke<JobDetailDto>("assign_speaker", { jobId, first, last, label }),
  setParticipantCode: (jobId: string, label: string, code: string) =>
    invoke<JobDetailDto>("set_participant_code", { jobId, label, code }),
  moveWords: (jobId: string, turn: number, direction: WordDirection, count: number) =>
    invoke<JobDetailDto>("move_words", { jobId, turn, direction, count }),
  addHighlight: (jobId: string, first: number, last: number, checked: boolean) =>
    invoke<JobDetailDto>("add_highlight", { jobId, first, last, checked }),
  setHighlightChecked: (jobId: string, index: number, checked: boolean) =>
    invoke<JobDetailDto>("set_highlight_checked", { jobId, index, checked }),
  removeHighlight: (jobId: string, index: number) =>
    invoke<JobDetailDto>("remove_highlight", { jobId, index }),
  restoreHighlight: (
    jobId: string,
    index: number,
    first: number,
    last: number,
    checked: boolean,
    meta: Pick<HighlightDto, "id" | "labels" | "note" | "heard" | "hidden">,
  ) =>
    invoke<JobDetailDto>("restore_highlight", {
      jobId,
      index,
      first,
      last,
      checked,
      id: meta.id,
      labels: meta.labels,
      note: meta.note,
      heard: meta.heard,
      hidden: meta.hidden,
    }),
  renameJob: (jobId: string, name: string) =>
    invoke<JobDetailDto>("rename_job", { jobId, name }),
  createFolder: (name: string) => invoke<FolderDto>("create_folder", { name }),
  renameFolder: (folderId: string, name: string) =>
    invoke<FolderDto>("rename_folder", { folderId, name }),
  deleteFolder: (folderId: string) =>
    invoke<string[]>("delete_folder", { folderId }),
  restoreFolder: (folder: FolderDto, jobIds: string[]) =>
    invoke<FolderDto>("restore_folder", { folder, jobIds }),
  moveJobsToFolder: (jobIds: string[], folderId: string | null) =>
    invoke<string[]>("move_jobs_to_folder", { jobIds, folderId }),
  setHighlightNote: (jobId: string, index: number, note: string) =>
    invoke<JobDetailDto>("set_highlight_note", { jobId, index, note }),
  moveQuoteLabel: (jobId: string, index: number, from: string | null, to: string | null) =>
    invoke<JobDetailDto>("move_quote_label", { jobId, index, from, to }),
  toggleHiddenWord: (jobId: string, index: number, wordIndex: number) =>
    invoke<JobDetailDto>("toggle_hidden_word", { jobId, index, wordIndex }),
  setLastWord: (jobId: string, wordIndex: number | null) =>
    invoke<void>("set_last_word", { jobId, wordIndex }),
  replaceWords: (jobId: string, first: number, last: number, text: string) =>
    invoke<JobDetailDto>("replace_words", { jobId, first, last, text }),
  chooseSecondListen: (
    jobId: string,
    windowId: number,
    diffs: number[],
    choice: ListenChoice,
    first: number,
    last: number,
  ) =>
    invoke<JobDetailDto>("choose_second_listen", { jobId, windowId, diffs, choice, first, last }),
  undoFix: (jobId: string, fixIndex: number) =>
    invoke<JobDetailDto>("undo_fix", { jobId, fixIndex }),
  suggestLabels: (quoteText: string, existing: string[]) =>
    invoke<string[]>("suggest_labels", { quoteText, existing }),
  getThemeTable: () => invoke<ThemeTableDto>("get_theme_table"),
  getChapterNote: () => invoke<ChapterNoteCounts>("get_chapter_note"),
  moveThemeQuote: (
    jobId: string,
    highlightIndex: number,
    highlightId: string | undefined,
    from: string | null,
    to: string | null,
  ) =>
    invoke<ThemeMutationResultDto>("move_theme_quote", {
      jobId,
      highlightIndex,
      highlightId: highlightId ?? null,
      from,
      to,
    }),
  combineThemeRows: (from: string, into: string) =>
    invoke<ThemeMutationResultDto>("combine_theme_rows", { from, into }),
  renameThemeRow: (oldName: string, newName: string) =>
    invoke<ThemeMutationResultDto>("rename_theme_row", { oldName, newName }),
  restoreThemeLabels: (entries: ThemeUndoEntryDto[]) =>
    invoke<ThemeTableDto>("restore_theme_labels", { entries }),
  exportThemeTableDocx: (
    destPath: string,
    wordsMode: WordsMode,
    saveAsCopy = false,
  ) =>
    invoke<ThemeSaveResultDto>("export_theme_table_docx", {
      destPath,
      wordsMode,
      saveAsCopy,
    }),
  exportThemeTableCsv: (
    destPath: string,
    wordsMode: WordsMode,
    saveAsCopy = false,
  ) =>
    invoke<ThemeSaveResultDto>("export_theme_table_csv", {
      destPath,
      wordsMode,
      saveAsCopy,
    }),
  exportDefenseProofPack: (
    destDir: string,
    wordsMode: WordsMode,
    saveAsCopy = false,
  ) =>
    invoke<ThemeSaveResultDto>("export_defense_proof_pack", {
      destDir,
      wordsMode,
      saveAsCopy,
    }),
  openSavedFolder: (folderPath: string) =>
    invoke<void>("open_saved_folder", { folderPath }),
  playPassage: (jobId: string, first: number, last: number) =>
    invoke<number>("play_passage", { jobId, first, last }),
  awaitPassage: (id: number) => invoke<PassageResultDto>("await_passage", { id }),
  checkPassage: (jobId: string, first: number, last: number) =>
    invoke<JobDetailDto>("check_passage", { jobId, first, last }),
  markUnclear: (jobId: string, first: number, last: number, words: number[]) =>
    invoke<JobDetailDto>("mark_unclear", { jobId, first, last, words }),
  playRange: (jobId: string, startMs: number, endMs: number) =>
    invoke<void>("play_range", { jobId, startMs, endMs }),
  replaceJobAudio: (jobId: string, srcPath: string) =>
    invoke<ReplaceAudioResultDto>("replace_job_audio", { jobId, srcPath }),
  saveWhoInInterview: (jobId: string, entries: SpeakerCodeEntryDto[]) =>
    invoke<JobDetailDto>("save_who_in_interview", { jobId, entries }),
  swapVoices: (jobId: string) => invoke<JobDetailDto>("swap_voices", { jobId }),
  playVoiceSample: (jobId: string, speaker: string) =>
    invoke<void>("play_voice_sample", { jobId, speaker }),

  listInputDevices: () => invoke<InputDeviceInfoDto[]>("list_input_devices"),
  startMicTest: (deviceName?: string | null) =>
    invoke<void>("start_mic_test", { deviceName: deviceName ?? null }),
  readMicTest: () => invoke<MicTestResultDto | null>("read_mic_test"),
  stopMicTest: () => invoke<void>("stop_mic_test"),

  playFrom: (jobId: string, startMs: number) =>
    invoke<void>("play_from", { jobId, startMs }),
  replayMark: (jobId: string, markMs: number) =>
    invoke<void>("replay_mark", { jobId, markMs }),
  replayBoundary: (jobId: string, turn: number) =>
    invoke<void>("replay_boundary", { jobId, turn }),
  stopPlayback: () => invoke<void>("stop_playback"),

  exportJob: (jobId: string, format: ExportFormat, destPath: string) =>
    invoke<Plain>("export_job", { jobId, format, destPath }),
  getJobTextPreview: (jobId: string, format: ExportFormat) =>
    invoke<string>("get_job_text_preview", { jobId, format }),
  getCodedQuote: (jobId: string, highlightIndex: number) =>
    invoke<string>("get_coded_quote", { jobId, highlightIndex }),
  getStudy: (jobId: string, redactions: string[]) =>
    invoke<StudyPayload>("get_study", { jobId, redactions }),
  setStudyCue: (jobId: string, highlightId: string, kind: CueKind) =>
    invoke<void>("set_study_cue", { jobId, highlightId, kind }),
  removeStudyCue: (jobId: string, highlightId: string) =>
    invoke<StoredCueDto | null>("remove_study_cue", { jobId, highlightId }),
  restoreStudyCue: (jobId: string, cue: StoredCueDto) =>
    invoke<void>("restore_study_cue", { jobId, cue }),
  copyStudyText: (jobId: string, which: CopyWhich, shown: string, stamp: string, redactions: string[]) =>
    invoke<StudyCopyDto>("copy_study_text", { jobId, which, shown, stamp, redactions }),
  getExcerpts: (jobId: string, request: ExcerptsRequest) =>
    invoke<ExcerptsDto>("get_excerpts", { jobId, request }),
  copyExcerpts: (jobId: string, request: ExcerptsRequest, { text, stamp }: ExcerptsDto) =>
    invoke<StudyCopyDto>("copy_excerpts", { jobId, request, shown: text, stamp }),
  askStatus: (jobId: string, viewing: number | null = null) =>
    invoke<AskStatusDto>("ask_status", { jobId, viewing }),
  askSendDraft: (jobId: string) => invoke<void>("ask_send_draft", { jobId }),
  askDiscardDraft: (jobId: string) => invoke<AskStatusDto>("ask_discard_draft", { jobId }),
  askSeen: (jobId: string) => invoke<void>("ask_seen", { jobId }),
  askSignIn: (jobId: string, app: AskAppKind) => invoke<void>("ask_sign_in", { jobId, app }),
  askCancelSignIn: (jobId: string) => invoke<AskStatusDto>("ask_cancel_sign_in", { jobId }),
  askPreview: (jobId: string, app: AskAppKind, request: AskShareRequest) =>
    invoke<AskShareDto>("ask_preview", { jobId, app, request }),
  askStart: (
    jobId: string,
    app: AskAppKind,
    request: AskShareRequest,
    shown: string,
    agreed: Agreed,
  ) => invoke<void>("ask_start", { jobId, app, request, shown, agreed }),
  askStop: (jobId: string) => invoke<AskStatusDto>("ask_stop", { jobId }),
  askKeep: (jobId: string, keep: boolean) => invoke<AskStatusDto>("ask_keep", { jobId, keep }),
  askPaste: (jobId: string, answer: string) => invoke<AskStatusDto>("ask_paste", { jobId, answer }),
  askFound: (jobId: string, pressed: AskPressedQuote) =>
    invoke<AskStatusDto>("ask_found", { jobId, pressed }),
  askGetProgram: (app: AskAppKind) => invoke<void>("ask_get_program", { app }),
  askReport: (app: AskAppKind) => invoke<void>("ask_report", { app }),
  askUse: (app: AskAppKind) => invoke<void>("ask_use", { app }),
  onOpenAsk: (handler: (jobId: string) => void): Promise<UnlistenFn> =>
    listen<string>("talaris://open-ask", (event) => handler(event.payload)),
  onAskChanged: (handler: (jobId: string) => void): Promise<UnlistenFn> =>
    listen<string>("talaris://ask-changed", (event) => handler(event.payload)),
  copyPrivately: (text: string) => invoke<CopyResultDto>("copy_privately", { text }),
  createRecoveryKey: () => invoke<string>("recovery_key_create"),
  showRecoveryKey: () => invoke<string | null>("recovery_key_show"),
  saveRecoveryKey: (path: string) => invoke<void>("recovery_key_save", { path }),
  unlockWithRecoveryKey: (code: string) => invoke<void>("unlock_with_recovery_key", { code }),
  startFresh: () => invoke<void>("start_fresh"),

  listModels: () => invoke<ModelInfoDto[]>("list_models"),
  importModel: (srcPath: string) => invoke<ModelInfoDto>("import_local_model", { srcPath }),

  exportPortableJob: (jobId: string, destDir: string) =>
    invoke<Plain>("export_portable_job", { jobId, destDir }),
  deleteJob: (jobId: string) => invoke<AppSnapshotDto>("delete_job", { jobId }),

  onPageAsked: (handler: () => void): Promise<UnlistenFn> => listen("talaris://open-page", () => handler()),
  onStateChanged: (handler: (snapshot: AppSnapshotDto) => void): Promise<UnlistenFn> =>
    listen<AppSnapshotDto>("talaris://state", (event) => handler(event.payload)),
  onJobChanged: (handler: (jobId: string, by: JobChangedDto["by"]) => void): Promise<UnlistenFn> =>
    listen<JobChangedDto>("talaris://job-changed", (event) => handler(event.payload.jobId, event.payload.by)),
  onSelectJob: (handler: (jobId: string) => void): Promise<UnlistenFn> =>
    listen<string>("talaris://select-job", (event) => handler(event.payload)),
  onOpenWord: (handler: (jobId: string, firstWord: number) => void): Promise<UnlistenFn> =>
    listen<[string, number]>("talaris://open-word", (event) =>
      handler(event.payload[0], event.payload[1]),
    ),
};

export function formatClock(ms: number): string {
  const sec = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${Math.round(bytes / (1024 * 1024))} MB`;
  }
  if (bytes > 0) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return "0 KB";
}
