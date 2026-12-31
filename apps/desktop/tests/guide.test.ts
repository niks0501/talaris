// Intent: the user's ask. The ? in Review opens a guide to the screen in front of them, only
// when they choose it, and it never names or does what that screen cannot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAskState } from "../src/ask-ai.ts";
import { createPracticeDetail } from "../src/practice.ts";
import { type ReviewUiState, renderReviewHtml } from "../src/review-view.ts";
import type { AppSnapshotDto, JobDetailDto, JobSummaryDto } from "../src/types.ts";
import { makeSnapshot } from "./panel-fixtures.ts";

// The sample interview the app ships, read as a saved one.
const interview = (over: Partial<JobDetailDto> = {}): JobDetailDto => ({
  ...createPracticeDetail(),
  job_id: "int-library",
  display_name: "Library hours",
  ...over,
});

const job = (over: Partial<JobSummaryDto> = {}): JobSummaryDto => ({
  unreadable: null, display_name: null, size_bytes: 0, has_locked_labelled_quote: false,
  total_key_moments: 0, remaining_key_moments: 0, to_check: 0, to_check_sound_ms: 0, resume_word: null,
  ask: null,
  job_id: "int-library",
  interview_id: "P00",
  recording_status: "finished",
  duration_ms: 118_000,
  has_audio: true,
  has_raw_transcript: true,
  mark_count: 2,
  highlight_count: 0,
  checked_highlight_count: 0,
  last_export_format: null,
  queued: false,
  transcribing: false,
  paused: false,
  chunks_done: 4,
  chunks_total: 4,
  ...over,
});

const snapshot = (jobs: JobSummaryDto[], queue: Partial<AppSnapshotDto["queue"]> = {}): AppSnapshotDto => {
  const base = makeSnapshot({ jobs });
  return {
    ...base,
    settings: { ...base.settings, last_export_format: "docx", tips_seen: [] },
    queue: { ...base.queue, ...queue },
  } satisfies AppSnapshotDto;
};

const review = (over: Partial<ReviewUiState> = {}): ReviewUiState => ({
  view: "list",
  selectedJobId: null,
  detail: null,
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
  ...over,
});

const reading = (detail: JobDetailDto, over: Partial<ReviewUiState> = {}) =>
  review({ view: "detail", selectedJobId: detail.job_id, detail, ...over });

const sheetOf = (html: string) => /<aside[\s\S]*?<\/aside>/.exec(html)?.[0] ?? "";

/** The guide's three steps as the reader sees them, one string each. */
function steps(snap: AppSnapshotDto, ui: ReviewUiState): string[] {
  return [0, 1, 2].map((step) =>
    sheetOf(renderReviewHtml(snap, { ...ui, helpOpen: true, guide: { step, all: false } })),
  );
}

const sample = (sheet: string) => /class="guide-sample">[\s\S]*?<span>([^<]*)<\/span>/.exec(sheet)?.[1];
const samples = (sheets: string[]) => sheets.map(sample);

test("the guide is drawn only after ? and counts its three steps", () => {
  const snap = snapshot([job()]);
  assert.doesNotMatch(renderReviewHtml(snap, reading(interview())), /rev-guide|<aside/);

  const [first, second, last] = steps(snap, reading(interview()));
  assert.match(first, /1 of 3[\s\S]*data-action="guide-next"[^>]*>Next</);
  assert.doesNotMatch(first, /data-action="guide-back"/);
  assert.match(second, /2 of 3[\s\S]*data-action="guide-back"/);
  assert.match(last, /3 of 3[\s\S]*data-action="guide-next"[^>]*>Done</);
});

test("the guide holds no control that acts on an interview", () => {
  const snap = snapshot([job()]);
  for (const ui of [review(), reading(interview()), review({ view: "themes" })]) {
    for (const sheet of steps(snap, ui)) {
      const actions = [...sheet.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(actions.filter((a) => !a.startsWith("guide-")), []);
      assert.equal(sheet.match(/btn-primary/g)?.length, 1);
    }
  }
});

test("an empty library is explained with the three buttons it draws", () => {
  const page = renderReviewHtml(snapshot([]), review());
  const shown = samples(steps(snapshot([]), review()));
  assert.deepEqual(shown, ["Start recording", "Choose audio", "Practice"]);
  for (const label of shown) assert.match(page, new RegExp(`<button[^>]*>${label}</button>`));
});

test("an interview waiting for its text offers Go on only when the toolbar does", () => {
  const waiting = interview({ has_raw_transcript: false, turns: [] });
  const transcribing = snapshot([job({ has_raw_transcript: false, transcribing: true })]);
  const stopped = snapshot([job({ has_raw_transcript: false })], {
    status: "failed",
    paused_job_id: "int-library",
  });

  assert.equal(samples(steps(transcribing, reading(waiting)))[0], "Transcribing");
  assert.doesNotMatch(steps(transcribing, reading(waiting)).join(""), /Choose (Go on|Transcribe|Sounds right)/);
  assert.equal(samples(steps(stopped, reading(waiting)))[0], "Go on");
  assert.match(renderReviewHtml(stopped, reading(waiting)), /data-action="transcribe-job">Go on</);
});

test("with the sound missing the guide never asks for a play or a check", () => {
  const silent = interview({ has_audio: false });
  const sheets = steps(snapshot([job({ has_audio: false })]), reading(silent));
  assert.equal(samples(sheets)[0], "Find sound file");
  assert.doesNotMatch(sheets.join(""), /Choose (Play|Sounds right|Fix)|press Tab/i);
});

test("practice says nothing is saved and Study cues explains its own list", () => {
  const practice = interview({ job_id: "__talaris_practice__" });
  assert.match(steps(snapshot([]), reading(practice, { isPractice: true }))[2], /Nothing here is saved/);

  const studying = reading(interview(), {
    study: { mode: "list" } as ReviewUiState["study"],
    studyData: {
      stamp: "cues-1", times_stamp: "times-1",
      contexts: [],
      times_text: "",
      cues: [],
      text: "",
      error: null,
    } satisfies NonNullable<ReviewUiState["studyData"]>,
  });
  const sheets = steps(snapshot([job()]), studying);
  assert.match(sheets[0], /<h2>Study cues<\/h2>/);
  assert.deepEqual(samples(sheets), ["Play", "Sounds right", "Revisit"]);
});

test("All Help keeps the reference and offers the way back to the guide", () => {
  const snap = snapshot([job()]);
  const all = sheetOf(renderReviewHtml(snap, review({ helpOpen: true, guide: { step: 1, all: true } })));
  assert.match(all, /Keys while checking[\s\S]*data-page="privacy"[\s\S]*data-action="guide-return"/);
  // Help reached without the guide has no guide to go back to.
  assert.doesNotMatch(renderReviewHtml(snap, review({ helpOpen: true })), /guide-return/);
});

test("the first-visit hint sits by ? with its own close button", () => {
  const snap = snapshot([job()]);
  const html = renderReviewHtml(snap, review({ guideHint: true }));
  assert.match(html, /data-action="toggle-help"[\s\S]*?Choose \? for a guide\.[\s\S]*?data-action="dismiss-guide-hint"/);
  assert.doesNotMatch(renderReviewHtml(snap, review()), /Choose \? for a guide/);
});
