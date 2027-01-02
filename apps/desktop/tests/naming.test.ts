import assert from "node:assert/strict";
import { test } from "node:test";
import { createAskState } from "../src/ask-ai.ts";
import { renderPanelHtml } from "../src/panel-view.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import { createInitialThemeTableUiState } from "../src/theme-table-view.ts";
import { SUPPORTED_AUDIO_EXTENSIONS } from "../src/voice-notes.ts";
import { failure, makeSnapshot, makeUi } from "./panel-fixtures.ts";

function makeReviewUi(overrides: Partial<ReviewUiState> = {}): ReviewUiState {
  return {
    view: "detail",
    selectedJobId: "job-1",
    detail: {
      second_listen_warning: null,
      job_id: "job-1",
      interview_id: "INT-01",
      display_name: "Recording 04",
      duration_ms: 724_000,
      has_audio: true,
      has_raw_transcript: true,
      marks: [],
      words: [],
      key_moments: [],
      queue: [],
      checks: [],
      heard: [],
      fixes: [],
      last_word: null,
      resume_word: null,
      has_locked_labelled_quote: false,
      turns: [],
      highlights: [],
      participant_codes: {},
      speakers: [],
      speakers_guessed: false,
      speaker_samples: {},
      last_export_format: "docx",
      word_matches: [],
      applied_word_matches: [],
      second_listen: null,
    },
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
    themeTable: createInitialThemeTableUiState(1280),
    ...overrides,
  };
}

test("post-recording inline naming notice shows duration, input, Save, and Keep while hiding Latest chip", () => {
  const snap = makeSnapshot({
    jobs: [
      {
        ...makeSnapshot().jobs[0]!,
        display_name: "Recording 04",
        duration_ms: 724_000,
      },
    ],
    recording: {
      active: false,
      job_id: null,
      interview_id: null,
      duration_ms: 0,
      input_level: 0,
      saved_banner: "Saved Recording 04 (12:04).",
      saved_job_id: "job-1",
      problem: null,
    },
  });
  const html = renderPanelHtml(snap, makeUi({ tab: "rec" }));
  assert.match(html, /Saved as Recording 04/);
  assert.match(html, /12:04/);
  assert.match(html, /id="saved-name-input"/);
  assert.match(html, /data-action="saved-name-save"/);
  assert.match(html, /Keep Recording 04/);
  assert.doesNotMatch(html, /chip-latest/);
});

test("single-file import notice offers one-click cleaned chip and urgent notices outrank it", () => {
  const snap = makeSnapshot({
    jobs: [{ ...makeSnapshot().jobs[0]!, display_name: "Recording 05" }],
  });
  const importNotice = { jobId: "job-1", kind: "imported" as const, suggestedName: "Biology lecture week 4" };
  const html = renderPanelHtml(snap, makeUi({ tab: "rec", savedNotice: importNotice }));
  assert.match(html, /Imported as Recording 05/);
  assert.match(html, /data-action="saved-name-use-chip"/);
  assert.match(html, /Use Biology lecture week 4/);
  assert.doesNotMatch(html, /chip-latest/);

  const urgent = renderPanelHtml(
    snap,
    makeUi({ tab: "rec", savedNotice: importNotice, problemMessage: failure("The microphone stopped.") }),
  );
  assert.doesNotMatch(urgent, /id="saved-name-input"/);
  assert.match(urgent, /notice-problem/);
});

test("Voice Notes sheet includes optional recording name input", () => {
  const html = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      sub: ["voice-notes"],
      voiceNotesOrderedByName: true,
      voiceNotesNameDraft: "Clinic morning",
      voiceNotes: [
        {
          path: "PTT-20260412-WA0003.opus",
          fileName: "PTT-20260412-WA0003.opus",
          source: "WhatsApp",
          dateLabel: "Apr 12",
          durationMs: 42_000,
          nameTimestampMs: 1,
          nameSequence: 3,
          mtimeMs: null,
          hasTimeInName: true,
          sender: "participant",
        },
      ],
    }),
  );
  assert.match(html, /id="voice-notes-name-input"/);
  assert.match(html, /value="Clinic morning"/);
});

test("Panel item sheet offers quiet pencil rename button and inline rename bar", () => {
  const snap = makeSnapshot({ jobs: [{ ...makeSnapshot().jobs[0]!, display_name: "Recording 04" }] });
  const resting = renderPanelHtml(snap, makeUi({ tab: "list", sub: ["item"], selectedJobId: "job-1" }));
  assert.match(resting, /data-action="panel-rename-start"/);
  assert.doesNotMatch(resting, /id="panel-rename-input"/);

  const editing = renderPanelHtml(
    snap,
    makeUi({
      tab: "list",
      sub: ["item"],
      selectedJobId: "job-1",
      panelRenamingJobId: "job-1",
      panelRenameDraft: "Market visit",
    }),
  );
  assert.match(editing, /id="panel-rename-input"/);
  assert.match(editing, /data-action="panel-rename-save"/);
  assert.match(editing, /data-action="panel-rename-cancel"/);
  assert.match(editing, /value="Market visit"/);
});

test("Review title shows pencil rename button, inline editor, More menu field, and drop overlay", () => {
  const snap = makeSnapshot({ jobs: [{ ...makeSnapshot().jobs[0]!, display_name: "Recording 04" }] });
  const resting = renderReviewHtml(snap, makeReviewUi());
  assert.match(resting, /<h1 class="rev-display">Recording 04<\/h1>/);
  assert.match(resting, /data-action="review-rename-start"/);

  const editing = renderReviewHtml(
    snap,
    makeReviewUi({ renamingJobId: "job-1", renameDraft: "Dean interview" }),
  );
  assert.match(editing, /id="rev-title-rename-input"/);
  assert.match(editing, /data-action="review-rename-save"/);
  assert.match(editing, /data-action="review-rename-cancel"/);
  assert.match(editing, /value="Dean interview"/);

  const moreOpen = renderReviewHtml(snap, makeReviewUi({ menu: { type: "more" } }));
  assert.match(moreOpen, /id="rev-rename-input"/);

  const practice = renderReviewHtml(snap, makeReviewUi({ isPractice: true }));
  assert.doesNotMatch(practice, /data-action="review-rename-start"/);

  const dropping = renderReviewHtml(snap, makeReviewUi({ dropping: true }));
  assert.match(dropping, /Drop to import/);
  assert.equal(SUPPORTED_AUDIO_EXTENSIONS.length, 9);
});
