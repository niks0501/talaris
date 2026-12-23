import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_MY_WORDS,
  MAX_PROMPT_TOKENS,
  estimatePromptTokens,
  myWordsSummaryText,
  parseMyWordsText,
  startsWithTitle,
} from "../src/my-words.ts";
import { isFirstRun, renderPanelHtml, type PanelUiState } from "../src/panel-view.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import type { AppSnapshotDto, JobDetailDto, SettingsDto } from "../src/types.ts";

function baseSettings(overrides: Partial<SettingsDto> = {}): SettingsDto {
  return {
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
  };
}

function basePanelUi(overrides: Partial<PanelUiState> = {}): PanelUiState {
  return {
    tab: "rec",
    sub: [],
    selectedJobId: null,
    selectedDetail: null,
    selectedAiHighlights: new Set(),
    redactions: [],
    aiPreviewText: "",
    aiPreviewReady: false,
    aiPreviewStatus: "",
    aiCopyFailedMessage: null,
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
    menuStyle: "",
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
  assert.ok(estimatePromptTokens("GCash, Brgy. San Roque") <= MAX_PROMPT_TOKENS);
});

// Intent: First open shows My words after listening choice (when both models exist),
// and directly after microphone test when only one model is bundled.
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
    baseSettings({ mic_setup_done: true, listening_setup_done: false, my_words_setup_done: false }),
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
    selectedAiHighlights: new Set(),
    redactions: [],
    aiPreviewText: "",
    aiPreviewReady: false,
    aiPreviewStatus: "",
    aiCopyFailedText: null,
    copyFailedText: null,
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
