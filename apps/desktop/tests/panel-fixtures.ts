import { plain, type Literal } from "../src/plain.ts";
import type { PanelUiState } from "../src/panel-view.ts";
import { NO_PROTECTION, createProtectionUi } from "../src/protection-view.ts";
import type { AppSnapshotDto } from "../src/types.ts";

/** A panel notice under the fallback heading, so the words name their own. */
export function failure<T extends string>(words: Literal<T>) {
  return { heading: plain("Something went wrong"), message: plain<T>(words) };
}

export function makeSnapshot(overrides: Partial<AppSnapshotDto> = {}): AppSnapshotDto {
  return {
    passage_extra_ms: 5000, jobs_bytes: 0, tray_failure: null,
    protection: {locked: false, can_unlock: false, recovery_key: false, preparing: null, unsealed: 0, locked_interviews: 0, set_aside_interviews: 0},
    bundled_speech_ready: false, bundled_both_ready: false, engine_ready: true, listening_notice: null,
    damaged_model_files: [], speech_files_checking: false, timing_in_progress: false, timing_failed: false,
    settings: {
      input_device: null, mic_setup_done: false, tips_seen: [], listening_choice: "fast",
      listening_setup_done: false, first_open_listening: "minutes", measured_fast_seconds_per_hour: null,
      measured_accurate_seconds_per_hour: null, my_words: [], my_words_setup_done: false,
      speech_files_setup_done: false, word_match_mode: "auto", table_shape: "auto",
      second_listen_enabled: true, recovery_reminder_dismissed: false,
      wake_shortcut: "Ctrl+Shift+Space",
      mark_shortcut: "Ctrl+Shift+M",
      mode: "quiet",
      whisper_cli_path: "C:\\tools\\whisper-cli.exe",
      model_name: "Small",
      language: "auto",
      notes_folder: "C:\\Users\\test\\Notes",
      last_export_format: "docx",
      desktop_glass: true,
    },
    recording: {
      active: false,
      job_id: null,
      interview_id: null,
      duration_ms: 0,
      input_level: 0,
      saved_banner: null,
      problem: null,
    },
    queue: {
      estimated_minutes_left: null, last_error_message: null,
      active_job_id: null,
      active_interview_id: null,
      paused_job_id: null,
      status: "idle",
      mode: "quiet",
      done_chunks: 0,
      total_chunks: 0,
      queued_job_ids: [],
    },
    recovery: [],
    jobs: [
      {
        unreadable: null, display_name: null, size_bytes: 0, has_locked_labelled_quote: false,
        total_key_moments: 0, remaining_key_moments: 0, to_check: 0, to_check_sound_ms: 0, resume_word: null,
        ask: null,
        job_id: "job-1",
        interview_id: "INT-Market-02",
        recording_status: "finished",
        duration_ms: 134_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 2,
        highlight_count: 2,
        checked_highlight_count: 1,
        last_export_format: "docx",
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 0,
        chunks_total: 0,
      },
    ],
    jobs_root: "C:\\Users\\test\\Talaris\\jobs",
    models_root: "C:\\Users\\test\\Talaris\\models",
    jobs_root_sync_warning: null,
    last_error: null,
    fast_file_added: true,
    accurate_file_added: true,
    selected_model: "Small",
    selected_speech_ready: true,
    ...overrides,
  };
}

export function makeUi(overrides: Partial<PanelUiState> = {}): PanelUiState {
  return {
    tab: "rec",
    sub: [],
    selectedJobId: "job-1",
    selectedDetail: {
      second_listen_warning: null, display_name: null, words: [], key_moments: [], queue: [], checks: [],
      heard: [], fixes: [], last_word: null, resume_word: null, has_locked_labelled_quote: false,
      speakers_guessed: false, speaker_samples: {}, word_matches: [], applied_word_matches: [],
      second_listen: null,
      job_id: "job-1",
      interview_id: "INT-Market-02",
      duration_ms: 134_000,
      has_audio: true,
      has_raw_transcript: true,
      marks: [{ offset_ms: 39_000, created_unix_ms: 1 }],
      turns: [],
      highlights: [
        {
          id: "q-1", labels: [], note: "", heard: false, hidden: [],
          index: 0,
          first: 1,
          last: 10,
          checked: true,
          text: "The water reached our knees by six in the morning.",
          speaker: "1",
          participant_code: "P01",
          time_range: "0:09–0:18",
        },
      ],
      participant_codes: { "1": "P01" },
      speakers: ["1"],
      last_export_format: "docx",
    },
    copyFailedMessage: null,
    copyFailedText: "",
    pendingCopyQuoteIndex: null,
    models: [
      {
        name: "Small",
        file: "ggml-small.bin",
        size: 488 * 1024 * 1024,
        sha256: "abc",
        installed: true,
        installed_path: "C:\\models\\ggml-small.bin",
      },
      {
        name: "Base",
        file: "ggml-base.bin",
        size: 148 * 1024 * 1024,
        sha256: "def",
        installed: false,
        installed_path: null,
      },
    ],
    modelsLoaded: true,
    firstRunDismissed: false,
    micTested: false,
    micTestMessage: null,
    dropping: false,
    menu: null,
    toast: null,
    problemMessage: null,
    savedDismissed: false,
    capturingShortcut: null,
    shortcutError: null,
    recordTransitionInFlight: false,
    ...overrides,
  };
}

export const MISSING_FAST = {
  estimated_minutes_left: null,
  active_job_id: null,
  active_interview_id: "Interview 02",
  paused_job_id: "job-1",
  status: "failed" as const,
  mode: "quiet" as const,
  done_chunks: 0,
  total_chunks: 4,
  queued_job_ids: [],
  last_error_message: { plain: "The Fast speech file is missing or damaged. The recording is safe. Add it under Speech files in Settings, then go on." },
};

export function transcribing(doneChunks: number): AppSnapshotDto {
  return makeSnapshot({
    queue: {
      last_error_message: null,
      active_job_id: "job-1",
      active_interview_id: "Interview 01",
      paused_job_id: null,
      status: "running",
      mode: "quiet",
      done_chunks: doneChunks,
      total_chunks: 4,
      estimated_minutes_left: 9,
      queued_job_ids: [],
    },
  });
}

export function panelCases(): [string, AppSnapshotDto, PanelUiState][] {
  const noFiles = makeSnapshot({
    fast_file_added: false,
    accurate_file_added: false,
    selected_speech_ready: false,
  });
  return [
    ["ready", makeSnapshot(), makeUi({ tab: "rec" })],
    ["speech files", noFiles, makeUi({ tab: "set", sub: ["speech-files"], speechFileError: plain("Talaris could not add that file.") })],
    ["record with no speech file", noFiles, makeUi({ modelsLoaded: true, models: [] })],
    ["listening with a file missing", noFiles, makeUi({ tab: "set", sub: ["listening"] })],
    [
      "saved",
      makeSnapshot({
        recording: {
          active: false,
          job_id: null,
          interview_id: null,
          duration_ms: 0,
          input_level: 0,
          saved_banner: "Saved",
          problem: null,
        },
      }),
      makeUi({ tab: "rec" }),
    ],
    [
      "working",
      makeSnapshot({
        queue: {
          estimated_minutes_left: null, last_error_message: null,
          active_job_id: "job-1",
          active_interview_id: "INT-Market-02",
          paused_job_id: null,
          status: "running",
          mode: "quiet",
          done_chunks: 3,
          total_chunks: 10,
          queued_job_ids: [],
        },
      }),
      makeUi({ tab: "rec" }),
    ],
    ["list", makeSnapshot(), makeUi({ tab: "list" })],
    ["item", makeSnapshot(), makeUi({ tab: "list", sub: ["item"] })],
    ["quotes", makeSnapshot(), makeUi({ tab: "list", sub: ["item", "quotes"] })],
    [
      "copyfail",
      makeSnapshot(),
      makeUi({
        tab: "list",
        sub: ["item", "quotes"],
        copyFailedMessage: plain("Clipboard busy"),
        copyFailedText: "Kept text",
      }),
    ],
    ["settings", makeSnapshot(), makeUi({ tab: "set" })],
    ["models", makeSnapshot(), makeUi({ tab: "set", sub: ["models"] })],
    ["storage", makeSnapshot(), makeUi({ tab: "set", sub: ["storage"] })],
    ["dropping", makeSnapshot(), makeUi({ dropping: true })],
    ["my words", makeSnapshot(), makeUi({ tab: "set", sub: ["my-words"] })],
    ["microphone heard", makeSnapshot({ jobs: [] }), makeUi({ micTestState: "heard" })],
    ["microphone silent", makeSnapshot({ jobs: [] }), makeUi({ micTestState: "silent" })],
    ...[true, false].map((ordered): [string, AppSnapshotDto, PanelUiState] => [
      ordered ? "voice notes in order" : "voice notes to order",
      makeSnapshot(),
      makeUi({
        sub: ["voice-notes"],
        voiceNotesOrderedByName: ordered,
        voiceNotes: [{
          path: "a.opus", fileName: "a.opus", dateLabel: "12 May", durationMs: 42_000,
          source: "Messenger", sender: "me", nameTimestampMs: null, nameSequence: null,
          mtimeMs: Date.UTC(2025, 4, 12, 10), hasTimeInName: false,
        }],
      }),
    ]),
    ["empty list", makeSnapshot({ jobs: [] }), makeUi({ tab: "list", firstRunDismissed: true })],
    ["no checked quotes", makeSnapshot(), makeUi({ tab: "list", sub: ["item", "quotes"], selectedDetail: null })],
    ["listening", makeSnapshot(), makeUi({ tab: "set", sub: ["listening"] })],
    ["listening suggested", makeSnapshot({ settings: { ...makeSnapshot().settings, measured_fast_seconds_per_hour: 600, measured_accurate_seconds_per_hour: 1800 } }), makeUi({ tab: "set", sub: ["listening"] })],
    ["help", makeSnapshot(), makeUi({ tab: "set", sub: ["help"] })],
    ["refused shortcut", makeSnapshot(), makeUi({ tab: "set", capturingShortcut: "mark", shortcutError: plain("Another action uses that shortcut.") })],
    ["welcome", makeSnapshot({ jobs: [] }), makeUi()],
    ["first listening", makeSnapshot({ jobs: [], bundled_both_ready: true, settings: { ...makeSnapshot().settings, mic_setup_done: true, listening_setup_done: false } }), makeUi()],
    ["first my words", makeSnapshot({ jobs: [], settings: { ...makeSnapshot().settings, mic_setup_done: true, listening_setup_done: true, my_words_setup_done: false } }), makeUi()],
    ["recovery key shown", makeSnapshot(), makeUi({ tab: "set", sub: ["storage", "recovery-key"], protection: { ...createProtectionUi(), shownKey: "ABCD-EFGH-JKLM-NPQR" } })],
    ["recovery key refused", makeSnapshot({ protection: { ...NO_PROTECTION, set_aside_interviews: 2 } }), makeUi({ tab: "set", sub: ["storage", "recovery-key"], protection: { ...createProtectionUi(), error: plain("That recovery key is not right.") } })],
    ["locked", makeSnapshot({ protection: { ...NO_PROTECTION, locked: true, can_unlock: true } }), makeUi({ protection: { ...createProtectionUi(), error: plain("That recovery key is not right.") } })],
    ["locked, start fresh", makeSnapshot({ protection: { ...NO_PROTECTION, locked: true } }), makeUi({ protection: { ...createProtectionUi(), confirmFresh: true } })],
    ["preparing", makeSnapshot({ protection: { ...NO_PROTECTION, preparing: { done: 3, total: 8, percent: 40 } } }), makeUi()],
    ["stopped recording", makeSnapshot({ recording: { active: true, job_id: "job-1", interview_id: "INT-Market-02", duration_ms: 15_000, input_level: 0, saved_banner: null, problem: "microphone_lost" } }), makeUi()],
    ["failed notice", makeSnapshot(), makeUi({ problemMessage: failure("Mark failed") })],
    ...(["fmt", "job", "lang", "mic"] as const).map((menu): [string, AppSnapshotDto, PanelUiState] => [
      `${menu} menu`, makeSnapshot(), makeUi({ tab: "set", menu }),
    ]),
    [
      "recovery",
      makeSnapshot({
        recovery: [
          {
            job_id: "job-r",
            interview_id: "INT-Market-03",
            duration_ms: 1_880_000,
            error: null,
          },
        ],
      }),
      makeUi({ tab: "rec" }),
    ],
  ];
}
