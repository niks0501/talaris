import { plain } from "../src/plain.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAskState } from "../src/ask-ai.ts";
import { failedTranscription, renderPanelHtml } from "../src/panel-view.ts";
import { type ReviewUiState, renderReviewHtml } from "../src/review-view.ts";
import { createInitialThemeTableUiState } from "../src/theme-table-view.ts";
import { makeSnapshot, makeUi } from "./panel-fixtures.ts";

function reviewUi(): ReviewUiState {
  return {
    view: "list", detail: null, selectedJobId: null, selectedTurnIndex: null, fixingBoundary: false,
    isListening: false, activePlayMs: 0, activeTurnIndex: null, showMarkedOnly: false, aiOpen: false,
    ask: createAskState(), copyRefusal: null, menu: null, menuStyle: "", deleteDialogOpen: false,
    toast: null, errorMessage: null,
  };
}

// Intent: the audit requires both interview lists to distinguish unreadable from unquoted.
test("an unreadable interview has no quote or ready status", () => {
  const snapshot = makeSnapshot();
  const job = snapshot.jobs[0];
  job.unreadable = plain("Not readable.");
  job.checked_highlight_count = 0;
  const ui = reviewUi();
  for (const html of [renderReviewHtml(snapshot, ui), renderPanelHtml(snapshot, makeUi({ tab: "list" }))]) {
    assert.match(html, /Not readable/);
    assert.doesNotMatch(html, /No quotes yet|0 quotes|>Ready</);
  }
});

// Intent: the approved audit keeps missing interviews visible even without a usable quote.
test("the empty table and Chapter 3 sheet each name the omitted interview", () => {
  const unreadable = [{ name: "Market & travel", reason: plain("Not readable") }];
  const html = renderReviewHtml(makeSnapshot(), {
    ...reviewUi(),
    view: "themes",
    themeTable: {
      ...createInitialThemeTableUiState(),
      table: { clip_count: 0, total_clip_ms: 0, unreadable, rows: [], people: [], left_out_count: 0, left_out: [], first_left_out: null },
    },
    chapterNote: { copyFailed: false, counts: {
      unreadable, transcribed: 0, interviews: 0, quotes: 0, corrected: 0, unclear: 0, unlocked: 0,
      outside_table: 0, ai_interviews: 0, ai_chatgpt: false, ai_claude: false, ai_antigravity: false, ai_other: false,
    } },
  });
  const [table, sheet] = html.split('aria-label="Note for Chapter 3"');
  for (const part of [table, sheet]) assert.match(part, /Not counted: Market &amp; travel. Not readable/);
});

// Intent: the audit retains old errors but a saved sharing violation is not a missing engine.
test("the panel understands a saved Windows sharing violation", () => {
  const snapshot = makeSnapshot();
  snapshot.queue.status = "failed";
  snapshot.queue.last_error_message = { plain: "Another app is using the file. The recording is safe. Close the file, then go on." };
  assert.match(failedTranscription(snapshot).reason, /Another app is using the file/);
});

// Intent: a saved quote must not conceal a failed second-listen update.
test("the second-listen warning appears with the saved quote", () => {
  const detail = makeUi().selectedDetail;
  assert.ok(detail);
  detail.second_listen_warning = plain("The quote change was saved, but Talaris could not update the second listen.");
  const html = renderReviewHtml(makeSnapshot(), {
    ...reviewUi(), view: "detail", detail, selectedJobId: detail.job_id,
  });
  assert.match(html, /role="alert"[^]*could not update the second listen/);
});
