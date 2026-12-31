import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_MY_WORDS,
  myWordsSummaryText,
  parseMyWordsText,
  startsWithTitle,
} from "../src/my-words.ts";
import { isFirstRun } from "../src/panel-settings.ts";
import { renderPanelHtml, type PanelUiState } from "../src/panel-view.ts";
import { createAskState } from "../src/ask-ai.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import type { AppSnapshotDto, JobDetailDto, SettingsDto } from "../src/types.ts";

function baseSettings(overrides: Partial<SettingsDto> = {}): SettingsDto {
  return {
    input_device: null, tips_seen: [], listening_choice: "fast", first_open_listening: "minutes",
    measured_fast_seconds_per_hour: null, measured_accurate_seconds_per_hour: null,
    speech_files_setup_done: false, table_shape: "auto", second_listen_enabled: true,
    recovery_reminder_dismissed: false,
    wake_shortcut: "Ctrl+Shift+Space",
    mark_shortcut: "Ctrl+Shift+M",
    mode: "quiet",
    whisper_cli_path: "",
    model_name: "Small",
    language: "taglish",
    notes_folder: "",
    last_export_format: "docx",
    desktop_glass: true,
    mic_setup_done: false,
    listening_setup_done: false,
    my_words_setup_done: false,
    my_words: [],
    word_match_mode: "auto",
    ...overrides,
  };
}

function baseSnapshot(settings: SettingsDto, bundledBothReady = true): AppSnapshotDto {
  return {
    passage_extra_ms: 5000, jobs_bytes: 0, tray_failure: null,
    protection: {locked: false, can_unlock: false, recovery_key: false, preparing: null, unsealed: 0, locked_interviews: 0, set_aside_interviews: 0},
    engine_ready: true, listening_notice: null, damaged_model_files: [], speech_files_checking: false,
    selected_model: "Small", selected_speech_ready: true, timing_in_progress: false, timing_failed: false,
    settings,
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
      last_error: null,
    },
    recovery: [],
    jobs: [],
    jobs_root: "jobs",
    models_root: "models",
    jobs_root_sync_warning: null,
    last_error: null,
    bundled_speech_ready: true,
    bundled_both_ready: bundledBothReady,
    fast_file_added: true,
    accurate_file_added: bundledBothReady,
  };
}

function basePanelUi(overrides: Partial<PanelUiState> = {}): PanelUiState {
  return {
    tab: "rec",
    sub: [],
    selectedJobId: null,
    selectedDetail: null,
    copyFailedMessage: null,
    copyFailedText: "",
    pendingCopyQuoteIndex: null,
    models: [],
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

// Intent: My words parser enforces 60-entry & 60-char caps, dedups ignoring case,
// auto-hides entries starting with titles, and preserves manual overrides.
test("parseMyWordsText handles limits, deduplication, and title hiding", () => {
  assert.equal(startsWithTitle("Ate Liwayway"), true);
  assert.equal(startsWithTitle("Prof. Dimaculangan"), true);
  assert.equal(startsWithTitle("GCash"), false);

  const long = "B".repeat(72);
  const parsed = parseMyWordsText(`GCash, gcash\nAte Liwayway; ${long}`);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], { text: "GCash", hidden: false });
  assert.deepEqual(parsed[1], { text: "Ate Liwayway", hidden: true });
  assert.equal(parsed[2].text.length, 60);

  const overridden = parseMyWordsText("Ate Liwayway", { "ate liwayway": false });
  assert.equal(overridden[0].hidden, false);

  const many = Array.from({ length: 80 }, (_, i) => `Word${i + 1}`).join(", ");
  assert.equal(parseMyWordsText(many).length, MAX_MY_WORDS);
});

// Intent: First open shows My words after the listening choice (when both speech
// files are here), and after Later on Speech files when one is missing.
test("first open orders My words after listening picker or mic test", () => {
  const afterMicBoth = baseSnapshot(
    baseSettings({ mic_setup_done: true, listening_setup_done: false, my_words_setup_done: false }),
    true,
  );
  assert.equal(isFirstRun(afterMicBoth, basePanelUi()), true);
  const htmlListening = renderPanelHtml(afterMicBoth, basePanelUi());
  assert.match(htmlListening, /How should Talaris listen\?/);

  const afterListening = baseSnapshot(
    baseSettings({ mic_setup_done: true, listening_setup_done: true, my_words_setup_done: false }),
    true,
  );
  const htmlMyWords = renderPanelHtml(afterListening, basePanelUi());
  assert.match(htmlMyWords, /<h1>My words<\/h1>/);
  assert.match(htmlMyWords, /data-action="skip-my-words"/);

  const afterMicSingle = baseSnapshot(
    baseSettings({
      mic_setup_done: true,
      listening_setup_done: false,
      my_words_setup_done: false,
      speech_files_setup_done: true,
    }),
    false,
  );
  const htmlSingleMyWords = renderPanelHtml(afterMicSingle, basePanelUi());
  assert.match(htmlSingleMyWords, /<h1>My words<\/h1>/);

  const settingsSnap = baseSnapshot(
    baseSettings({
      mic_setup_done: true,
      listening_setup_done: true,
      my_words_setup_done: true,
      my_words: [
        { text: "GCash", hidden: false },
        { text: "Ate Liwayway", hidden: true },
      ],
    }),
  );
  assert.equal(myWordsSummaryText(settingsSnap.settings), "2 words, 1 name hidden");
  const htmlSettings = renderPanelHtml(settingsSnap, basePanelUi({ tab: "set" }));
  assert.match(htmlSettings, /data-action="go-my-words"/);
  assert.match(htmlSettings, /2 words, 1 name hidden/);
});

// Intent: Hear each one mode disables Yes/No until played; Auto mode lists changes
// with Undo and leaves look-alike words unchanged under Check these yourself.
test("word match aside gates Yes/No on play in hear mode and lists Undo in auto mode", () => {
  const detail: JobDetailDto = {
    second_listen_warning: null, display_name: null, words: [], key_moments: [], queue: [], checks: [],
    heard: [], fixes: [], last_word: null, resume_word: null, has_locked_labelled_quote: false,
    speakers_guessed: false, speaker_samples: {}, second_listen: null,
    job_id: "j1",
    interview_id: "INT-04",
    duration_ms: 10_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [],
    turns: [],
    highlights: [],
    participant_codes: {},
    speakers: [],
    last_export_format: null,
    word_matches: [
      {
        entry: "GCash",
        first: 2,
        last: 3,
        text: "ji kash",
        start_ms: 1200,
        end_ms: 1700,
        speaker: "P04",
        before: "pwede pala",
        after: "yung bayad",
        distance: 0.2,
        auto_safe: true,
      },
    ],
    applied_word_matches: [
      {
        id: "wm-1",
        entry: "GCash",
        original_text: "ji kash",
        first: 2,
        last: 2,
        start_ms: 1200,
        end_ms: 1700,
        undone: false,
      },
    ],
  };

  const reviewUi: ReviewUiState = {
    view: "detail",
    selectedJobId: "j1",
    detail,
    selectedTurnIndex: null,
    fixingBoundary: false,
    isListening: false,
    activePlayMs: 0,
    activeTurnIndex: null,
    showMarkedOnly: false,
    aiOpen: false,
    ask: createAskState(),
    copyRefusal: null,
    menu: null,
    menuStyle: "",
    deleteDialogOpen: false,
    toast: null,
    errorMessage: null,
    matchAsideOpen: true,
    matchIndex: 0,
    matchHeard: {},
  };

  const hearSnap = baseSnapshot(baseSettings({ word_match_mode: "hear" }));
  const hearHtml = renderReviewHtml(hearSnap, reviewUi);
  assert.match(hearHtml, /Is this GCash\?/);
  assert.match(hearHtml, /data-action="accept-current-match" disabled/);
  assert.match(hearHtml, /data-action="refuse-current-match" disabled/);

  const heardHtml = renderReviewHtml(hearSnap, {
    ...reviewUi,
    matchHeard: { "gcash:2-3": true },
  });
  assert.doesNotMatch(heardHtml, /data-action="accept-current-match" disabled/);
  assert.doesNotMatch(heardHtml, /data-action="refuse-current-match" disabled/);

  const autoSnap = baseSnapshot(baseSettings({ word_match_mode: "auto" }));
  const autoHtml = renderReviewHtml(autoSnap, reviewUi);
  assert.match(autoHtml, /1 word changed/);
  assert.match(autoHtml, /ji kash is now GCash/);
  assert.match(autoHtml, /data-action="undo-word-match" data-match-id="wm-1"/);
  assert.match(autoHtml, /Check these yourself/);
});
