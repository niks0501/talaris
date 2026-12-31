import assert from "node:assert/strict";
import { test } from "node:test";
import { chapterNoteLeftOut, chapterNoteText } from "../src/chapter-note.ts";
import { createAskState } from "../src/ask-ai.ts";
import { type ReviewUiState, renderReviewHtml } from "../src/review-view.ts";
import type { AppSnapshotDto, ChapterNoteCounts, JobDetailDto } from "../src/types.ts";
import { makeSnapshot } from "./panel-fixtures.ts";

// The counts of TALA-40's prototype note: 24 quotes from 4 interviews, 6 corrected.
const prototype: ChapterNoteCounts = {
  unreadable: [],
  transcribed: 4,
  quotes: 24,
  interviews: 4,
  corrected: 6,
  unclear: 0,
  unlocked: 0,
  outside_table: 0,
  ai_interviews: 0,
  ai_claude: false,
  ai_chatgpt: false,
  ai_antigravity: false,
  ai_other: false,
};

const opening =
  "The interviews were turned into text on the researcher’s computer with Talaris, which uses the Whisper speech recognition model without an internet connection.";
const unchecked = "The rest of the transcripts was not compared word by word with the recordings.";

/** Intent: TALA-50, "a short methods note that says only what they did", as builder-spec part 3 words it. */
test("the note reads as the spec's, with what was not compared", () => {
  assert.equal(
    chapterNoteText(prototype),
    `${opening} The researcher replayed the recording of each of the 24 quotations used, from 4 interviews, and corrected the wording of 6. ${unchecked}`,
  );
});

/** Intent: TALA-62, the Chapter 3 note says when an AI read anything, names the app and says every quote used was heard. */
test("an AI app that read an interview is named, and the quotes as heard", () => {
  const read = (over: Partial<ChapterNoteCounts>) => chapterNoteText({ ...prototype, ...over })!;
  assert.equal(
    read({ ai_interviews: 2, ai_claude: true }),
    `${opening} The researcher replayed the recording of each of the 24 quotations used, from 4 interviews, and corrected the wording of 6. Claude was also asked about text from 2 interviews, and the researcher heard every quotation used. ${unchecked}`,
  );
  assert.match(read({ ai_interviews: 1, ai_other: true }), /Another AI app was also asked about text from one interview,/);
  assert.match(read({ ai_interviews: 3, ai_claude: true, ai_other: true }), /Claude and another AI app were also asked/);
  assert.match(read({ ai_interviews: 2, ai_chatgpt: true, ai_antigravity: true }), /ChatGPT and Antigravity were also asked/);
});

/** Intent: TALA-50, "zero and one read correctly". */
test("zero and one read correctly", () => {
  const single = { ...prototype, transcribed: 1, quotes: 1, interviews: 1, corrected: 0 };
  assert.equal(
    chapterNoteText(single),
    "The interview was turned into text on the researcher’s computer with Talaris, which uses the Whisper speech recognition model without an internet connection. The researcher replayed the recording of the one quotation used, from one interview, and did not change its wording. The rest of the transcript was not compared word by word with the recording.",
  );
  assert.match(chapterNoteText({ ...single, corrected: 1, unclear: 1 })!, /and corrected its wording\. One word that could not be heard is marked \[unclear\]\./);
  assert.match(chapterNoteText({ ...prototype, corrected: 0 })!, /and corrected the wording of none of them\./);
  assert.match(chapterNoteText({ ...prototype, corrected: 1, unclear: 2 })!, /wording of one of them\. 2 words that could not be heard are marked \[unclear\]\./);
  assert.equal(chapterNoteText({ ...prototype, quotes: 0, interviews: 0, corrected: 0 }), null);
  assert.deepEqual(chapterNoteLeftOut(prototype), []);
  assert.deepEqual(chapterNoteLeftOut({ ...prototype, unlocked: 1, outside_table: 1 }), [
    "1 quote is not locked yet, so it is not counted.",
    "1 locked quote is not in the theme table, so it is not counted. A quote needs a label, one speaker and a participant code.",
  ]);
  assert.deepEqual(chapterNoteLeftOut({ ...prototype, unlocked: 2, outside_table: 3 }), [
    "2 quotes are not locked yet, so they are not counted.",
    "3 locked quotes are not in the theme table, so they are not counted. A quote needs a label, one speaker and a participant code.",
  ]);
});

/** Intent: TALA-50, "Never write verified, accurate or a percentage." */
test("no count of anything makes the note claim accuracy", () => {
  for (const quotes of [1, 2, 24]) {
    for (const corrected of [0, 1, quotes]) {
      const note = chapterNoteText({ ...prototype, quotes, corrected, unclear: corrected })!;
      assert.doesNotMatch(note, /verif|accura|%|percent/i);
    }
  }
});

const snapshot: AppSnapshotDto = makeSnapshot({
  settings: { ...makeSnapshot().settings, tips_seen: [] },
  jobs: [],
});

const detail: JobDetailDto = {
  second_listen_warning: null, display_name: null, words: [], key_moments: [], checks: [], heard: [],
  fixes: [], last_word: null, resume_word: null, has_locked_labelled_quote: false,
  speakers_guessed: false, speaker_samples: {}, word_matches: [], applied_word_matches: [],
  second_listen: null,
  job_id: "int-1",
  interview_id: "INT-1",
  duration_ms: 134_000,
  has_audio: true,
  has_raw_transcript: true,
  marks: [],
  turns: [],
  highlights: [
    {
      id: "q-1", labels: [], note: "", heard: false, hidden: [],
      index: 0,
      first: 0,
      last: 3,
      checked: true,
      text: "Hati-hati kaming tatlo sa gastos",
      speaker: null,
      participant_code: null,
      time_range: "0:00–0:04",
    },
  ],
  participant_codes: {},
  speakers: [],
  last_export_format: null,
  queue: [],
} satisfies JobDetailDto;

const ui = (overrides: Partial<ReviewUiState>) =>
  ({
    view: "detail",
    selectedJobId: "int-1",
    detail,
    selectedTurnIndex: null,
    showMarkedOnly: false,
    aiOpen: false,
    ask: createAskState(),
    menu: null,
    toast: null,
    errorMessage: null,
    ...overrides,
  }) as ReviewUiState;

/** Intent: TALA-50, "Open it from the finish card and from the Theme table's save menu." */
test("the finish card and the save menu both open the note", () => {
  const open = /data-action="open-chapter-note"/;
  assert.match(renderReviewHtml(snapshot, ui({})), open);
  assert.doesNotMatch(renderReviewHtml(snapshot, ui({ detail: { ...detail, highlights: [] } })), open);
  assert.doesNotMatch(renderReviewHtml(snapshot, ui({ isPractice: true })), open);
  assert.match(renderReviewHtml(snapshot, ui({ view: "themes", menu: { type: "tt-save" } })), open);
});

/** Intent: TALA-50, "Quotes that are not locked are named and not counted", and nothing to copy with none counted. */
test("the sheet offers Copy only when there is a note, and names what it left out", () => {
  const copy = /data-action="copy-chapter-note"/;
  const some = renderReviewHtml(snapshot, ui({ chapterNote: { counts: { ...prototype, unlocked: 2 }, copyFailed: false } }));
  assert.match(some, copy);
  assert.match(some, /2 quotes are not locked yet/);
  const none = renderReviewHtml(
    snapshot,
    ui({ view: "themes", chapterNote: { counts: { ...prototype, quotes: 0, unlocked: 2 }, copyFailed: false } }),
  );
  assert.doesNotMatch(none, copy);
  assert.match(none, /Nothing to count yet/);
  assert.match(none, /2 quotes are not locked yet/);
});
