// Intent for every test here: a student adds and copies only the passage they
// checked, and each mark stays findable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { passageFor, passageTimes } from "../src/check-quotes.ts";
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
  stamp: "",
  copyFailed: null,
  textReady: false,
  highlightId: null,
  back: {
    selectedTurnIndex: null,
    selectedWordRange: null,
    showMarkedOnly: false,
    scrollTop: 0,
    playMs: 0,
  },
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

/** "Cold water" and "holds oxygen" quoted apart inside one turn. */
function twoQuotes(): JobDetailDto {
  const base = detail(true);
  const [quote] = base.highlights;
  return {
    ...base,
    highlights: [
      { ...quote!, id: "q-1", first: 0, last: 1 },
      { ...quote!, index: 1, id: "q-2", first: 2, last: 3 },
    ],
  };
}

test("replay, lock and label act on the selected or opened quote, never on a guess", () => {
  const two = twoQuotes();
  const acted = (range: { first: number; last: number } | null, highlightId: string | null) => {
    const p = passageFor(two, turn, { selectedWordRange: range, study: { highlightId } });
    return [p.highlight?.id ?? null, p.first, p.last, p.ambiguous];
  };

  assert.deepEqual(acted({ first: 2, last: 3 }, null), ["q-2", 2, 3, false]);
  assert.deepEqual(acted(null, "q-2"), ["q-2", 2, 3, false]);
  assert.deepEqual(acted(null, null), [null, 0, 3, true]);
  assert.deepEqual(acted({ first: 1, last: 2 }, null), [null, 1, 2, false]);
  // Words selected in another turn do not travel to this one.
  assert.deepEqual(acted({ first: 8, last: 9 }, "q-1"), ["q-1", 0, 1, false]);
});

test("words selected apart from a quote are their own passage", () => {
  const one = twoQuotes();
  one.highlights.pop();

  const p = passageFor(one, turn, { selectedWordRange: { first: 2, last: 3 }, study: { highlightId: null } });

  assert.deepEqual([p.highlight, p.first, p.last, p.ambiguous], [null, 2, 3, false]);
});

test("a mark past the end of the sound keeps its own time and says so", () => {
  const html = renderWaitingMarks(
    { ...study, contexts: [{ mark_ms: 1_122_000, start_ms: 900_000, end_ms: 900_000, past_sound: true }] },
    detail(false),
  );

  assert.match(html, /Marked at 18:42\. The sound stops before this mark/);
  assert.match(html, /data-action="study-context"[^>]*disabled/);
});

test("lines that read the same but come from another cue must be previewed again", () => {
  const preview: StudyUiState = { ...ui, mode: "preview", shown: "\u2022 0:18 \u00b7 Revisit", stamp: "q-1" };

  const html = renderStudyPreview(preview, { ...study, text: preview.shown, stamp: "q-2" }, detail(true), []);

  assert.match(html, /data-action="study-refresh"/);
  assert.doesNotMatch(html, /data-action="study-copy"/);
});

test("an opened quote gives way to a selection and is never swapped for another", () => {
  const two = twoQuotes();
  const acted = (range: { first: number; last: number } | null, highlightId: string) => {
    const p = passageFor(two, turn, { selectedWordRange: range, study: { highlightId } });
    return [p.highlight?.id ?? null, p.ambiguous];
  };

  assert.deepEqual(acted({ first: 0, last: 3 }, "q-1"), [null, false]);
  two.highlights.shift();
  assert.deepEqual(acted(null, "q-1"), [null, true]);
});

test("a selection inside a quote, or matching two, never stands for either", () => {
  const whole = detail(true);
  const study = { highlightId: null };
  const inside = passageFor(whole, turn, { selectedWordRange: { first: 2, last: 3 }, study });
  assert.deepEqual([inside.highlight, inside.first, inside.last, inside.ambiguous], [null, 2, 3, false]);

  whole.highlights.push({ ...whole.highlights[0]!, index: 1, id: "q-2" });
  const twice = passageFor(whole, turn, { selectedWordRange: { first: 0, last: 3 }, study });
  assert.deepEqual([twice.highlight, twice.ambiguous], [null, true]);
});

// Approved plan: keep ordinary Review and its labels as they were.
test("outside Study cues, words selected inside or beside a quote keep the turn's quote", () => {
  const acted = (from: JobDetailDto, range: { first: number; last: number } | null) => {
    const p = passageFor(from, turn, { selectedWordRange: range });
    return [p.highlight?.id ?? null, p.first, p.last, p.ambiguous];
  };
  const whole = detail(true);
  const id = whole.highlights[0]!.id;

  assert.deepEqual(acted(whole, { first: 2, last: 3 }), [id, 0, 3, false]);
  assert.deepEqual(acted(twoQuotes(), { first: 2, last: 3 }), ["q-1", 0, 1, false]);
  assert.deepEqual(acted(twoQuotes(), null), ["q-1", 0, 1, false]);
});

test("a quote that runs into the next turn is replayed whole", () => {
  const split: JobDetailDto = {
    ...detail(true),
    turns: [
      { ...turn, last_word: 1, end_ms: 21_000, text: "Cold water" },
      { ...turn, index: 1, first_word: 2, start_ms: 21_000, text: "holds oxygen" },
    ],
  };

  assert.deepEqual(passageTimes(split, split.turns[0]!, { first: 0, last: 3 }), {
    startMs: 18_000,
    endMs: 24_000,
  });
  const timed = {
    ...split,
    words: [
      { index: 0, text: "Cold", start_ms: 18_200, end_ms: 18_600 },
      { index: 3, text: "oxygen", start_ms: 23_100, end_ms: 23_700 },
    ],
  } as unknown as JobDetailDto;
  assert.deepEqual(passageTimes(timed, split.turns[0]!, { first: 0, last: 3 }), {
    startMs: 18_200,
    endMs: 23_700,
  });
});

test("lines that could not be compared are not offered for copying by hand", () => {
  const preview: StudyUiState = { ...ui, mode: "preview", shown: "\u2022 0:18 \u00b7 Revisit", copyFailed: "Copy did not work." };
  const same = { ...study, text: preview.shown };

  assert.match(renderStudyPreview(preview, same, detail(true), []), /copy them yourself/);

  const html = renderStudyPreview({ ...preview, unchecked: true }, same, detail(true), []);
  assert.match(html, /data-action="study-refresh"/);
  assert.doesNotMatch(html, /data-action="study-copy"|copy them yourself|0:18/);
});
