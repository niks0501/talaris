// Intent for every test here: a student adds and copies only the passage they
// checked, and each mark stays findable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAskState } from "../src/ask-ai.ts";
import { studyJudgement, studyTarget } from "../src/check-quotes.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import {
  renderStudyList,
  renderStudyPreview,
  renderWaitingMarks,
  studyDoneHint,
  type StudyUiState,
} from "../src/study-view.ts";
import type { JobDetailDto, SecondListenWindowDto, StudyDto, TurnDto } from "../src/types.ts";
import { makeSnapshot } from "./panel-fixtures.ts";

const turn: TurnDto = {
  speaker_unsure: false, speaker_guessed: false,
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
    second_listen_warning: null, display_name: null, words: [], key_moments: [], queue: [], checks: [],
    heard: [], fixes: [], last_word: null, resume_word: null, has_locked_labelled_quote: false,
    speakers_guessed: false, speaker_samples: {}, word_matches: [], applied_word_matches: [],
    second_listen: null,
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
        labels: [], note: "", heard: false, hidden: [],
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
    speakers: ["Participant 1"],
    last_export_format: null,
  } satisfies JobDetailDto;
}

const study: StudyDto = {
  times_stamp: "", stamp: "",
  contexts: [{ past_sound: false, mark_ms: 1_122_000, start_ms: 1_112_000, end_ms: 1_127_000 }],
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

function secondListenWindow(
  id: number,
  word: number,
  first_text: string,
  second_text: string,
): SecondListenWindowDto {
  return {
    id,
    start_ms: 18_000,
    end_ms: 24_000,
    turn_indices: [0],
    has_live_mark: true,
    first_word: 0,
    last_word: 3,
    status: "done",
    first_text,
    second_text,
    outcome: "diff",
    decision: "none",
    heard_first: false,
    heard_second: false,
    diffs: [{ same: false, first_word_index: word, first_text, second_text }],
  };
}

/** The Study cues page as Review draws it, with `selectedWordRange` in hand. */
function studyPage(from: JobDetailDto, selectedWordRange: { first: number; last: number } | null): string {
  const snapshot = makeSnapshot({ jobs: [] });
  const reviewState = {
    view: "detail",
    detail: { ...from, speakers: ["Participant 1"] },
    selectedJobId: from.job_id,
    selectedTurnIndex: 0,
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
    selectedWordRange,
    study: ui,
    studyData: study,
  } satisfies ReviewUiState;
  return renderReviewHtml(snapshot, reviewState, { light: "", dark: "" });
}

test("a cue kind is offered only once the passage is a locked quote", () => {
  const unlocked = renderStudyList(ui, study, detail(false), turn, "", options);
  assert.doesNotMatch(unlocked, /data-action="study-choose"/);
  // Q would take the quote out, so the prompt never asks for it here.
  assert.match(unlocked, /then choose Sounds right\./);
  assert.doesNotMatch(unlocked, /quote it with Q/);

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

// Approved plan: when the text arrives the times stay and the transcript is
// offered. Review may already hold the new text when it hears of it.
test("a times preview offers the transcript once the interview has one", () => {
  const times: StudyUiState = { ...ui, mode: "times", shown: study.times_text };
  const offer = /data-action="study-open-transcript"/;

  assert.match(renderStudyPreview(times, study, detail(true), []), offer);
  const waiting = { ...detail(false), has_raw_transcript: false, turns: [] };
  assert.doesNotMatch(renderStudyPreview(times, study, waiting, []), offer);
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

/** The cue kinds offered for the passage in hand, as the quotes they would add. */
function offered(
  from: JobDetailDto,
  selectedWordRange: { first: number; last: number } | null,
  highlightId: string | null = null,
): string[] {
  const html = renderStudyList({ ...ui, highlightId }, study, from, turn, "", { ...options, selectedWordRange });
  return [...new Set([...html.matchAll(/data-highlight-id="([^"]*)" data-kind/g)].map((m) => m[1]!))];
}

test("a cue names the quote of the passage in hand, never a guess", () => {
  const two = twoQuotes();

  assert.deepEqual(offered(two, { first: 2, last: 3 }), ["q-2"]);
  assert.deepEqual(offered(two, { first: 2, last: 3 }, "q-2"), ["q-2"]);
  assert.deepEqual(offered(two, null), []);
  assert.match(renderStudyList(ui, study, two, turn, "", options), /Select the words you mean first/);
  // Words selected in another turn do not travel to this one.
  assert.deepEqual(offered(detail(true), { first: 8, last: 9 }), ["q-1"]);
});

test("words that cross a quote ask for the whole quote, and unquoted words ask for Q", () => {
  const note = (from: JobDetailDto) =>
    renderStudyList(ui, study, from, turn, "", { ...options, selectedWordRange: { first: 2, last: 3 } });

  assert.match(note(detail(true)), /cross a quote/);
  assert.match(note({ ...detail(true), highlights: [] }), /quote it with Q/);
  // While the passage shows its own hint, the line under it would repeat it.
  const hinted = renderStudyList(ui, study, detail(true), turn, "", {
    ...options,
    hinted: true,
    selectedWordRange: { first: 2, last: 3 },
  });
  assert.doesNotMatch(hinted, /study-note">These words/);
});

test("Sounds right in Study cues locks only its own quote", () => {
  const two = twoQuotes();
  two.highlights = two.highlights.map((h) => ({ ...h, checked: false }));
  const judged = (from: JobDetailDto, range: { first: number; last: number } | null, id: string | null = null) =>
    studyJudgement(from, studyTarget(from, 0, id, range)!);

  assert.equal(judged(two, { first: 0, last: 1 }), "judge");
  assert.equal(judged(two, { first: 0, last: 3 }), "other-quote");
  const twins = { ...two, highlights: two.highlights.map((h) => ({ ...h, first: 0, last: 3 })) };
  assert.equal(judged(twins, null, "q-2"), "other-quote");
});

// Another open quote waits in the queue, which Q must not reach from here.
test("a checked passage with no quote stays, and asks for Q", () => {
  const settled: JobDetailDto = {
    ...detail(false),
    highlights: [{ ...detail(false).highlights[0]!, first: 0, last: 1 }],
    checks: [{ first: 2, last: 3 }],
    queue: [{ kind: "quote", turn_index: 0, first: 0, last: 1, start_ms: 18_000, end_ms: 21_000 }],
  } satisfies JobDetailDto;
  const range = { first: 2, last: 3 };

  assert.equal(studyJudgement(settled, studyTarget(settled, 0, null, range)!), "done");
  const html = renderStudyList(ui, study, settled, turn, "", { ...options, selectedWordRange: range });
  assert.match(html, /already checked\. Press Q to quote it/);
});

test("a second listen waits only on the words of the passage in hand", () => {
  const listened: JobDetailDto = {
    ...detail(true),
    second_listen: {
      enabled: true,
      windows: [secondListenWindow(1, 3, "oxygen", "nitrogen")],
    },
  } satisfies JobDetailDto;

  assert.doesNotMatch(studyPage(listened, { first: 0, last: 1 }), /Choose between the two listens first/);
  assert.match(studyPage(listened, { first: 2, last: 3 }), /Choose between the two listens first/);
});

// Two turns joined by a speaker edit keep a second listen each.
test("only the second listen of the selected words takes the reading buttons", () => {
  const joined: JobDetailDto = {
    ...twoQuotes(),
    heard: [{ first: 0, last: 3 }],
    second_listen: {
      enabled: true,
      windows: [
        secondListenWindow(1, 0, "Cold", "Gold"),
        secondListenWindow(2, 3, "oxygen", "nitrogen"),
      ],
    },
  } satisfies JobDetailDto;
  const readings = (range: { first: number; last: number } | null) =>
    [...studyPage(joined, range).matchAll(/data-action="pick-reading"[^>]*>([^<]*)/g)].map((m) => m[1]);

  assert.deepEqual(readings({ first: 2, last: 3 }), ["nitrogen", "oxygen"]);
  // With neither quote selected there is nothing to answer, by button or hint.
  assert.deepEqual(readings(null), []);
  assert.doesNotMatch(studyPage(joined, null), /Which did you hear|Choose between the two listens/);
  assert.match(studyPage(joined, null), /Select the words you mean first/);
});

test("words crossing a quote are not told to press Q", () => {
  const crossing = studyTarget(detail(true), 0, null, { first: 2, last: 3 })!;
  assert.equal(studyJudgement(detail(true), crossing), "done");
  assert.equal(studyDoneHint(crossing), "These words cross a quote. Select the whole quote first.");
});

test("a selection that is not exactly one quote adds nothing", () => {
  const whole = detail(true);
  assert.deepEqual(offered(whole, { first: 2, last: 3 }), []);
  assert.deepEqual(offered(twoQuotes(), { first: 0, last: 3 }, "q-1"), []);

  whole.highlights.push({ ...whole.highlights[0]!, index: 1, id: "q-2" });
  assert.deepEqual(offered(whole, { first: 0, last: 3 }), []);
  assert.deepEqual(offered(whole, { first: 0, last: 3 }, "q-2"), ["q-2"]);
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

test("lines that could not be compared are not offered for copying by hand", () => {
  const preview: StudyUiState = { ...ui, mode: "preview", shown: "\u2022 0:18 \u00b7 Revisit", copyFailed: "Copy did not work." };
  const same = { ...study, text: preview.shown };

  assert.match(renderStudyPreview(preview, same, detail(true), []), /copy them yourself/);

  const html = renderStudyPreview({ ...preview, unchecked: true }, same, detail(true), []);
  assert.match(html, /data-action="study-refresh"/);
  assert.doesNotMatch(html, /data-action="study-copy"|copy them yourself|0:18/);
});

// Two quotes in one passage with neither selected: the passage is not "not a quote".
test("a passage Study cues cannot act on claims no state of its own", () => {
  const page = studyPage(twoQuotes(), null);

  assert.match(page, /Select the words you mean first/);
  assert.doesNotMatch(page, /Checked, not a quote|<span>Checked<\/span>/);
});

test("a list that could not be read back offers a refresh, not old membership", () => {
  const listed: StudyDto = {
    ...study,
    cues: [{ highlight: "q-1", kind: "revisit", current: true, first: 0, start_ms: 18_000 }],
    text: "\u2022 0:18 \u00b7 Revisit",
  };
  const html = renderStudyList(ui, { ...listed, stale: true }, detail(true), turn, "", options);
  assert.match(html, /The list needs refreshing/);
  assert.match(html, /data-action="study-reload"/);
  assert.doesNotMatch(html, /data-action="study-(open-cue|remove|choose|preview)"|included/);

  // An open preview shows the same lines the unread list held.
  const preview: StudyUiState = { ...ui, mode: "preview", shown: listed.text };
  const unread = renderStudyPreview(preview, { ...listed, stale: true }, detail(true), []);
  assert.match(unread, /need checking again/);
  assert.match(unread, /data-action="study-refresh"/);
  assert.doesNotMatch(unread, /data-action="study-copy"|class="study-lines"/);

  // A damaged cue file answers with an error and no lines.
  const damaged = renderStudyPreview({ ...ui, mode: "preview" }, { ...study, error: "unreadable" }, detail(true), []);
  assert.match(damaged, /data-action="study-refresh"/);
  assert.doesNotMatch(damaged, /Nothing to copy/);
});
