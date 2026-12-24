// Intent for every test here: the approved Study cues plan.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderStudyList, renderStudyPreview, renderWaitingMarks, type StudyUiState } from "../src/study-view.ts";
import type { JobDetailDto, StudyDto, TurnDto } from "../src/types.ts";

const turn: TurnDto = {
  index: 0,
  first_word: 0,
  last_word: 3,
  speaker: "Participant 1",
  participant_code: "P01",
  start_ms: 18_000,
  end_ms: 24_000,
  text: "Cold water holds oxygen",
  boundary_ms_after: null,
};

function detail(checked: boolean): JobDetailDto {
  return {
    job_id: "int-river",
    interview_id: "INT-River",
    duration_ms: 3_000_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [{ offset_ms: 1_122_000, created_unix_ms: 1_700_000_000_000 }],
    turns: [turn],
    participant_codes: { "Participant 1": "P01" },
    highlights: [
      {
        index: 0,
        id: "q-1",
        first: 0,
        last: 3,
        checked,
        text: turn.text,
        speaker: "Participant 1",
        participant_code: "P01",
        time_range: "0:18-0:24",
      },
    ],
  } as unknown as JobDetailDto;
}

const study: StudyDto = {
  contexts: [{ mark_ms: 1_122_000, start_ms: 1_112_000, end_ms: 1_127_000 }],
  times_text: "\u2022 18:32 \u2014 Marked at 18:42",
  cues: [],
  text: "",
  error: null,
};

const ui: StudyUiState = {
  mode: "list",
  shown: "",
  copyFailed: null,
  textReady: false,
  highlightId: null,
  back: { selectedTurnIndex: null, scrollTop: 0, playMs: 0 },
};

const options = { secondListenOpen: false, fixing: false };

test("a cue kind is offered only once the passage is locked", () => {
  const unlocked = renderStudyList(ui, study, detail(false), turn, "", options);
  assert.doesNotMatch(unlocked, /data-action="study-choose"/);
  assert.match(unlocked, /Lock also locks this quote in the transcript/);

  const locked = renderStudyList(ui, study, detail(true), turn, "", options);
  assert.match(locked, /data-kind="revisit"[^>]*>.*Revisit/);
  assert.match(locked, /data-kind="exam_hint"[^>]*>.*Exam hint/);
});

test("a changed cue is flagged, not counted and cannot be previewed", () => {
  const changed: StudyDto = {
    ...study,
    cues: [{ highlight: "q-1", kind: "revisit", current: false, first: 0, start_ms: 18_000 }],
  };

  const html = renderStudyList(ui, changed, detail(true), turn, "", options);

  assert.match(html, /Changed\. Check it again/);
  assert.match(html, />0 included/);
  assert.doesNotMatch(html, /data-action="study-preview"/);
});

test("an outdated preview offers refresh and no copy", () => {
  const preview: StudyUiState = { ...ui, mode: "preview", shown: "\u2022 0:18 \u00b7 Revisit" };

  const stale = renderStudyPreview(preview, study, detail(true), []);
  assert.match(stale, /data-action="study-refresh"/);
  assert.doesNotMatch(stale, /data-action="study-copy"/);

  const current = renderStudyPreview(preview, { ...study, text: preview.shown }, detail(true), []);
  assert.match(current, /data-action="study-copy"/);
  assert.match(current, /Other apps can read the clipboard/);
});

test("an empty preview has nothing to copy", () => {
  const html = renderStudyPreview({ ...ui, mode: "preview" }, study, detail(true), []);

  assert.doesNotMatch(html, /data-action="study-copy"|data-action="study-refresh"/);
});

test("waiting for text, each mark replays from ten seconds earlier", () => {
  const html = renderWaitingMarks(study, { ...detail(false), has_raw_transcript: false, turns: [] });

  assert.match(html, /data-start-ms="1112000" data-end-ms="1127000"/);
  assert.match(html, /From 18:32/);
  assert.match(html, /Marked at 18:42/);
  assert.match(html, /Preview times/);
  assert.equal(renderWaitingMarks({ ...study, contexts: [] }, detail(false)), "");
});
