import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REPLAY_PRE_ROLL_MS,
  activeWordIndexAtMs,
  checkQuotesRemainingText,
  clampSelectionToSameSpeaker,
  firstUnclearRangeInTurn,
  layoutPins,
  nextUnlockedKeyMoment,
  replayWindowMs,
  resolveCheckQuoteKey,
  resumeTurnIndex,
} from "../src/check-quotes.ts";
import { type ReviewUiState, renderReviewHtml } from "../src/review-view.ts";
import type { AppSnapshotDto, JobDetailDto } from "../src/types.ts";

function makeSnapshot(overrides: Partial<AppSnapshotDto> = {}): AppSnapshotDto {
  return {
    settings: {
      wake_shortcut: "Ctrl+Shift+Space",
      mark_shortcut: "Ctrl+Shift+M",
      mode: "quiet",
      whisper_cli_path: "whisper-cli.exe",
      model_name: "Small",
      language: "taglish",
      notes_folder: "C:\\Users\\Demo\\Notes",
      last_export_format: "docx",
      tips_seen: ["review-quote"],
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
    jobs: [
      {
        job_id: "job-1",
        interview_id: "INT-01",
        display_name: "Interview 01",
        recording_status: "finished",
        duration_ms: 120_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 1,
        highlight_count: 1,
        checked_highlight_count: 0,
        total_key_moments: 2,
        remaining_key_moments: 2,
        resume_word: 2,
        last_export_format: "docx",
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 2,
        chunks_total: 2,
      },
    ],
    jobs_root: "C:\\Users\\Demo\\jobs",
    models_root: "C:\\Users\\Demo\\models",
    jobs_root_sync_warning: null,
    last_error: null,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<JobDetailDto> = {}): JobDetailDto {
  return {
    job_id: "job-1",
    interview_id: "INT-01",
    display_name: "Interview 01",
    duration_ms: 120_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [{ offset_ms: 12_000, created_unix_ms: 12_000 }],
    words: [
      { index: 0, text: "How", start_ms: 0, end_ms: 500, speaker: "Interviewer", p: 0.99, hidden: false, unclear: false, fixed: false },
      { index: 1, text: "long?", start_ms: 500, end_ms: 1_000, speaker: "Interviewer", p: 0.98, hidden: false, unclear: false, fixed: false },
      { index: 2, text: "About", start_ms: 10_000, end_ms: 10_400, speaker: "Participant 1", p: 0.95, hidden: false, unclear: false, fixed: false },
      { index: 3, text: "top", start_ms: 10_400, end_ms: 10_800, speaker: "Participant 1", p: 0.32, hidden: false, unclear: true, fixed: false },
      { index: 4, text: "us", start_ms: 10_800, end_ms: 11_200, speaker: "Participant 1", p: 0.28, hidden: false, unclear: true, fixed: false },
      { index: 5, text: "hours.", start_ms: 11_200, end_ms: 12_000, speaker: "Participant 1", p: 0.92, hidden: false, unclear: false, fixed: false },
      { index: 6, text: "Yes", start_ms: 12_500, end_ms: 13_000, speaker: null, p: 0.9, hidden: false, unclear: false, fixed: false },
      { index: 7, text: "really.", start_ms: 13_000, end_ms: 13_800, speaker: null, p: 0.89, hidden: false, unclear: false, fixed: false },
    ],
    key_moments: [
      { turn_index: 1, first_word: 2, last_word: 5, time_ms: 12_000, source: "marked", locked: false },
      { turn_index: 2, first_word: 6, last_word: 7, time_ms: 12_600, source: "unclear", locked: false },
    ],
    fixes: [
      { index: 0, first: 3, last: 4, was_text: "top us", now_text: "tapos" },
    ],
    last_word: 2,
    resume_word: 2,
    has_locked_labelled_quote: false,
    turns: [
      { index: 0, first_word: 0, last_word: 1, speaker: "Interviewer", participant_code: "INT", start_ms: 0, end_ms: 1_000, text: "How long?", boundary_ms_after: 5_000 },
      { index: 1, first_word: 2, last_word: 5, speaker: "Participant 1", participant_code: "P01", start_ms: 10_000, end_ms: 12_000, text: "About top us hours.", boundary_ms_after: 12_250 },
      { index: 2, first_word: 6, last_word: 7, speaker: null, participant_code: null, start_ms: 12_500, end_ms: 13_800, text: "Yes really.", boundary_ms_after: null },
    ],
    highlights: [
      {
        index: 0,
        id: "q-1",
        first: 2,
        last: 5,
        checked: false,
        labels: ["Time lost"],
        note: "Two hours waiting",
        heard: false,
        hidden: [],
        text: "About top us hours.",
        speaker: "Participant 1",
        participant_code: "P01",
        time_range: "0:10–0:12",
      },
    ],
    participant_codes: { Interviewer: "INT", "Participant 1": "P01" },
    speakers: ["Interviewer", "Participant 1"],
    last_export_format: "docx",
    ...overrides,
  };
}

function makeUi(overrides: Partial<ReviewUiState> = {}): ReviewUiState {
  return {
    view: "detail",
    selectedJobId: "job-1",
    detail: makeDetail(),
    selectedTurnIndex: 1,
    fixingBoundary: false,
    isListening: false,
    activePlayMs: 0,
    activeTurnIndex: null,
    activeWordIndex: null,
    showMarkedOnly: false,
    aiOpen: false,
    helpOpen: false,
    whoOpen: false,
    fixWordsEnabled: true,
    fixTurnIndex: null,
    selectedWordRange: null,
    heardTurns: new Set<number>(),
    suggestedLabels: ["Cost", "Waiting"],
    askingWhoForTurn: null,
    audioLengthWarning: null,
    selectedAiHighlights: new Set<number>(),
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
    ...overrides,
  };
}

test("Replay starts 500ms early and clamps to recording boundaries", () => {
  assert.equal(REPLAY_PRE_ROLL_MS, 500);
  assert.deepEqual(replayWindowMs(10_000, 12_000, 120_000), {
    startMs: 9_500,
    endMs: 12_000,
    durationMs: 2_500,
  });
  assert.deepEqual(replayWindowMs(200, 1_500, 10_000), {
    startMs: 0,
    endMs: 1_500,
    durationMs: 1_500,
  });
  assert.deepEqual(replayWindowMs(9_000, 12_000, 10_000), {
    startMs: 8_500,
    endMs: 10_000,
    durationMs: 1_500,
  });
});

test("Keyboard dispatcher covers the entire quote checking path without a mouse", () => {
  const base = {
    ctrlOrMeta: false,
    shiftKey: false,
    inInput: false,
    isFixInput: false,
    fixWordsEnabled: true,
    hasNextKeyMoment: true,
    isLocked: false,
    hasAudio: true,
  };
  assert.deepEqual(resolveCheckQuoteKey("Tab", base), { type: "next_key_moment" });
  assert.deepEqual(resolveCheckQuoteKey(" ", base), { type: "replay" });
  assert.deepEqual(resolveCheckQuoteKey("Enter", base), { type: "lock_or_play" });
  assert.deepEqual(resolveCheckQuoteKey("f", base), { type: "fix" });
  assert.deepEqual(resolveCheckQuoteKey("f", { ...base, fixWordsEnabled: false }), { type: "none" });
  assert.deepEqual(resolveCheckQuoteKey("l", base), { type: "label" });
  assert.deepEqual(resolveCheckQuoteKey("n", base), { type: "note" });
  assert.deepEqual(resolveCheckQuoteKey("ArrowRight", { ...base, shiftKey: true }), { type: "extend_end", delta: 1 });
  assert.deepEqual(resolveCheckQuoteKey("ArrowLeft", { ...base, shiftKey: true }), { type: "extend_end", delta: -1 });
  assert.deepEqual(resolveCheckQuoteKey("ArrowDown", base), { type: "move_turn", delta: 1 });
  assert.deepEqual(resolveCheckQuoteKey("ArrowUp", base), { type: "move_turn", delta: -1 });
  assert.deepEqual(resolveCheckQuoteKey("z", { ...base, ctrlOrMeta: true }), { type: "undo" });
  assert.deepEqual(resolveCheckQuoteKey("Escape", base), { type: "escape" });
  assert.deepEqual(resolveCheckQuoteKey(" ", { ...base, inInput: true, isFixInput: true, ctrlOrMeta: true }), { type: "replay" });
  assert.deepEqual(resolveCheckQuoteKey("f", { ...base, hasAudio: false }), { type: "none" });
  assert.deepEqual(resolveCheckQuoteKey("Tab", { ...base, hasNextKeyMoment: false }), { type: "none" });
});

test("Close player pins step apart while keeping each pin's true time", () => {
  const pins = layoutPins(makeDetail());
  assert.equal(pins.length, 2);
  assert.equal(pins[0].source, "marked");
  assert.equal(pins[1].source, "unclear");
  assert.equal(pins[0].timeMs, 12_000);
  assert.equal(pins[1].timeMs, 12_600);
  assert.ok(pins[1].displayLeftPct - pins[0].displayLeftPct >= 2.5);
});

test("Active word tracking, unclear pre-selection, resume turn, and same-speaker drag clamping", () => {
  const detail = makeDetail();
  assert.equal(activeWordIndexAtMs(detail, 10_500), 3);
  assert.equal(resumeTurnIndex(detail), 1);
  assert.equal(nextUnlockedKeyMoment(detail, 1, false)?.turn_index, 2);

  const unclear = firstUnclearRangeInTurn(detail, detail.turns[1]);
  assert.deepEqual(unclear, { first: 3, last: 4, charStart: 6, charEnd: 12 });

  assert.deepEqual(clampSelectionToSameSpeaker(detail, 2, 5), { first: 2, last: 5 });
  assert.equal(clampSelectionToSameSpeaker(detail, 1, 3), null);
});

test("Check quotes view renders pill, bubble, margin card, fix diff, pins, and states", () => {
  const html = renderReviewHtml(makeSnapshot(), makeUi());
  assert.match(html, /Key moment 1 of 2/);
  assert.match(html, /You marked this/);
  assert.match(html, /<span>Replay<\/span>/);
  assert.match(html, /<span>Lock<\/span>/);
  assert.match(html, /<span>Label<\/span>/);
  assert.match(html, /<span>Fix<\/span>/);
  assert.match(html, /Talaris heard “top us”\. You typed “tapos”\./);
  assert.match(html, /Put back/);
  assert.match(html, /Time lost/);
  assert.match(html, /\+ Cost/);
  assert.match(html, /rev-pin is-marked/);
  assert.match(html, /rev-pin is-unclear/);

  const noMoments = renderReviewHtml(makeSnapshot(), makeUi({ detail: makeDetail({ key_moments: [], marks: [] }) }));
  assert.match(noMoments, /No key moments in this interview/);

  const allChecked = renderReviewHtml(
    makeSnapshot(),
    makeUi({
      detail: makeDetail({
        key_moments: [
          { turn_index: 1, first_word: 2, last_word: 5, time_ms: 12_000, source: "marked", locked: true },
        ],
      }),
    }),
  );
  assert.match(allChecked, /All key moments locked/);
  assert.match(allChecked, /rev-pin is-locked/);

  const missingSound = renderReviewHtml(
    makeSnapshot(),
    makeUi({ detail: makeDetail({ has_audio: false }) }),
  );
  assert.match(missingSound, /Sound file missing/);
  assert.match(missingSound, /Find sound file/);
  assert.match(missingSound, /data-action="open-fix-words"[^>]*disabled/);
});

test("Interviews list shows key moments left and Continue opens exact resume moment", () => {
  assert.equal(checkQuotesRemainingText(2, 2), "2 key moments left");
  assert.equal(checkQuotesRemainingText(2, 1), "1 key moment left");
  assert.equal(checkQuotesRemainingText(2, 0), "All checked");
  assert.equal(checkQuotesRemainingText(0, 0), "No key moments");

  const listHtml = renderReviewHtml(makeSnapshot(), makeUi({ view: "list" }));
  assert.match(listHtml, /2 key moments left/);
  assert.match(listHtml, /data-action="continue-job"/);
  assert.match(listHtml, /Continue/);
});

test("Who is in this interview screen and Who said this prompt render cleanly", () => {
  const whoHtml = renderReviewHtml(makeSnapshot(), makeUi({ whoOpen: true }));
  assert.match(whoHtml, /Who is in this interview\?/);
  assert.match(whoHtml, /data-action="save-who"/);

  const askHtml = renderReviewHtml(
    makeSnapshot(),
    makeUi({ selectedTurnIndex: 2, askingWhoForTurn: 2 }),
  );
  assert.match(askHtml, /Who said this\?/);
});
