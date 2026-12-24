import assert from "node:assert/strict";
import { test } from "node:test";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import type { AppSnapshotDto, JobDetailDto } from "../src/types.ts";

function baseSnapshot(): AppSnapshotDto {
  return {
    settings: {
      wake_shortcut: "Ctrl+Shift+Space",
      mark_shortcut: "Ctrl+Shift+M",
      mode: "quiet",
      whisper_cli_path: "",
      model_name: "Small",
      language: "taglish",
      notes_folder: "",
      last_export_format: "docx",
      desktop_glass: true,
      second_listen_enabled: true,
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
        interview_id: "Interview 04",
        recording_status: "finished",
        duration_ms: 10_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 1,
        highlight_count: 0,
        checked_highlight_count: 0,
        last_export_format: null,
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 1,
        chunks_total: 1,
      },
    ],
    jobs_root: "C:/Talaris/jobs",
    models_root: "C:/Talaris/models",
    jobs_root_sync_warning: null,
    last_error: null,
  };
}

function baseDetail(secondListen: JobDetailDto["second_listen"]): JobDetailDto {
  return {
    job_id: "job-1",
    interview_id: "Interview 04",
    duration_ms: 10_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [{ offset_ms: 3_000, created_unix_ms: 1 }],
    words: [
      { index: 0, text: "Minsan", start_ms: 1_000, end_ms: 1_400, speaker: "S1", p: 0.9, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
      { index: 1, text: "nakakapagod", start_ms: 1_400, end_ms: 2_000, speaker: "S1", p: 0.3, hidden: false, unclear: true, fixed: false, swapped_by_talaris: false },
      { index: 2, text: "kasi", start_ms: 2_000, end_ms: 2_400, speaker: "S1", p: 0.9, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
      { index: 3, text: "orders", start_ms: 2_400, end_ms: 2_900, speaker: "S1", p: 0.9, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
    ],
    key_moments: [{ turn_index: 0, first_word: 0, last_word: 3, time_ms: 3_000, source: "marked", locked: false }],
    turns: [
      {
        index: 0,
        first_word: 0,
        last_word: 3,
        speaker: "S1",
        participant_code: "P04",
        start_ms: 1_000,
        end_ms: 2_900,
        text: "Minsan nakakapagod kasi orders",
        boundary_ms_after: null,
      },
    ],
    highlights: [],
    participant_codes: { S1: "P04" },
    speakers: ["S1"],
    last_export_format: null,
    second_listen: secondListen,
  };
}

function baseUi(detail: JobDetailDto, selection?: Record<number, "first" | "second">): ReviewUiState {
  return {
    view: "detail",
    selectedJobId: "job-1",
    detail,
    selectedTurnIndex: 0,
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
    secondListenSelection: selection,
  };
}

const logos = { light: "<svg></svg>", dark: "<svg></svg>" };

test("agree window renders Both listens agree without choice controls", () => {
  const detail = baseDetail({
    enabled: true,
    windows: [
      {
        id: 0,
        start_ms: 0,
        end_ms: 3_900,
        turn_indices: [0],
        has_live_mark: true,
        first_word: 0,
        last_word: 3,
        status: "done",
        first_text: "Minsan nakakapagod kasi orders",
        second_text: "Minsan nakakapagod kasi orders",
        diffs: [],
        outcome: "agree",
        decision: "none",
        heard_first: false,
        heard_second: false,
      },
    ],
  });
  const html = renderReviewHtml(baseSnapshot(), baseUi(detail), logos);
  assert.match(html, /Both listens agree/);
  assert.doesNotMatch(html, /data-action="sl-choose"/);
});

test("diff window shows both options, highlights differing word, and requires hearing before confirm", () => {
  const detail = baseDetail({
    enabled: true,
    windows: [
      {
        id: 0,
        start_ms: 0,
        end_ms: 3_900,
        turn_indices: [0],
        has_live_mark: true,
        first_word: 0,
        last_word: 3,
        status: "done",
        first_text: "Minsan nakakapagod kasi orders",
        second_text: "Minsan nakaka-guilty kasi orders",
        diffs: [
          { first_text: "Minsan", second_text: "Minsan", same: true, first_word_index: 0 },
          { first_text: "nakakapagod", second_text: "nakaka-guilty", same: false, first_word_index: 1 },
          { first_text: "kasi", second_text: "kasi", same: true, first_word_index: 2 },
          { first_text: "orders", second_text: "orders", same: true, first_word_index: 3 },
        ],
        outcome: "diff",
        decision: "none",
        heard_first: false,
        heard_second: false,
      },
    ],
  });
  const unheardHtml = renderReviewHtml(baseSnapshot(), baseUi(detail, { 0: "second" }), logos);
  assert.match(unheardHtml, /Two listens, two words/);
  assert.match(unheardHtml, /is-diff" data-word-index="1"/);
  assert.match(unheardHtml, /nakaka-guilty/);
  assert.match(unheardHtml, /data-action="sl-choose"[^>]*disabled/);

  detail.second_listen!.windows[0].heard_second = true;
  const heardHtml = renderReviewHtml(baseSnapshot(), baseUi(detail, { 0: "second" }), logos);
  assert.doesNotMatch(heardHtml, /data-action="sl-choose"[^>]*disabled/);
  assert.match(heardHtml, /Use second listen/);
});

test("whole-line diff shows both lines whole and chosen state keeps first-listen note", () => {
  const detail = baseDetail({
    enabled: true,
    windows: [
      {
        id: 0,
        start_ms: 0,
        end_ms: 3_900,
        turn_indices: [0],
        has_live_mark: false,
        first_word: 0,
        last_word: 3,
        status: "done",
        first_text: "Minsan nakakapagod kasi orders",
        second_text: "Madalas mahirap sa modules",
        diffs: [
          { first_text: "Minsan", second_text: "Madalas", same: false, first_word_index: 0 },
          { first_text: "nakakapagod", second_text: "mahirap", same: false, first_word_index: 1 },
          { first_text: "kasi", second_text: "sa", same: false, first_word_index: 2 },
          { first_text: "orders", second_text: "modules", same: false, first_word_index: 3 },
        ],
        outcome: "whole_line_diff",
        decision: "none",
        heard_first: false,
        heard_second: false,
      },
    ],
  });
  const wholeHtml = renderReviewHtml(baseSnapshot(), baseUi(detail), logos);
  assert.match(wholeHtml, /Two listens differ/);
  assert.match(wholeHtml, /Minsan nakakapagod kasi orders/);
  assert.match(wholeHtml, /Madalas mahirap sa modules/);

  detail.second_listen!.windows[0].decision = "second";
  const doneHtml = renderReviewHtml(baseSnapshot(), baseUi(detail), logos);
  assert.match(doneHtml, /Second listen chosen/);
  assert.match(doneHtml, /First listen kept so you can put it back/);
});
