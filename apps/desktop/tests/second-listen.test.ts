import assert from "node:assert/strict";
import { test } from "node:test";
import { coveredWords, openPairs, showsWholeLines, type OpenPair } from "../src/check-quotes.ts";
import { renderListenRows } from "../src/panel-view.ts";
import { createAskState } from "../src/ask-ai.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import type { AppSnapshotDto, JobDetailDto } from "../src/types.ts";

function baseSnapshot(): AppSnapshotDto {
  return {
    passage_extra_ms: 5000, jobs_bytes: 0, tray_failure: null,
    protection: {locked: false, can_unlock: false, recovery_key: false, preparing: null, unsealed: 0, locked_interviews: 0, set_aside_interviews: 0},
    bundled_speech_ready: false, bundled_both_ready: false, engine_ready: true, listening_notice: null,
    damaged_model_files: [], fast_file_added: true, accurate_file_added: false,
    speech_files_checking: false, selected_model: "Small", selected_speech_ready: true,
    timing_in_progress: false, timing_failed: false,
    settings: {
      input_device: null, mic_setup_done: false, tips_seen: [], listening_choice: "fast",
      listening_setup_done: false, first_open_listening: "minutes", measured_fast_seconds_per_hour: null,
      measured_accurate_seconds_per_hour: null, my_words: [], my_words_setup_done: false,
      speech_files_setup_done: false, word_match_mode: "auto", table_shape: "auto",
      recovery_reminder_dismissed: false,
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
      estimated_minutes_left: null, last_error_message: null,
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
        unreadable: null, display_name: null, size_bytes: 0, has_locked_labelled_quote: false,
        total_key_moments: 0, remaining_key_moments: 0, to_check: 0, to_check_sound_ms: 0, resume_word: null,
        ask: null,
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
    second_listen_warning: null, display_name: null, queue: [], checks: [], heard: [], fixes: [],
    last_word: null, resume_word: null, has_locked_labelled_quote: false, speakers_guessed: false,
    speaker_samples: {}, word_matches: [], applied_word_matches: [],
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
        speaker_unsure: false, speaker_guessed: false,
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

function baseUi(detail: JobDetailDto): ReviewUiState {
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
    ask: createAskState(),
    copyRefusal: null,
    menu: null,
    menuStyle: "",
    deleteDialogOpen: false,
    toast: null,
    errorMessage: null,
  };
}

const logos = { light: "<svg></svg>", dark: "<svg></svg>" };

type Window = NonNullable<JobDetailDto["second_listen"]>["windows"][number];

/** A finished listen of the line; `differs` maps a word index to what the second listen read there. */
function finished(firstText: string[], differs: Record<number, string>, id = 0): Window {
  return {
    id,
    start_ms: 0,
    end_ms: 3_900,
    turn_indices: [0],
    has_live_mark: true,
    first_word: 0,
    last_word: firstText.length - 1,
    status: "done",
    first_text: firstText.join(" "),
    second_text: firstText.map((w, i) => differs[i] ?? w).join(" "),
    diffs: firstText.map((w, i) => ({
      first_text: w,
      second_text: differs[i] ?? w,
      same: differs[i] === undefined,
      first_word_index: i,
    })),
    outcome: Object.keys(differs).length > 0 ? "diff" : "agree",
    decision: "none",
    heard_first: false,
    heard_second: false,
  };
}

const LINE = ["Minsan", "nakakapagod", "kasi", "orders"];
const HEARD = [{ first: 0, last: 3 }];
const page = (detail: JobDetailDto) => renderReviewHtml(baseSnapshot(), baseUi(detail), logos);

// Intent: "When both listens match it says so" (DESIGN.md, Second listen).
test("Two listens that match say so and ask nothing", () => {
  const html = page(baseDetail({ enabled: true, windows: [finished(LINE, {})] }));
  assert.match(html, /Both listens agree/);
  assert.doesNotMatch(html, /data-action="pick-reading"/);
});

// Intent, the ask: a student judges a quote by ear before seeing the words that
// can change its meaning, then picks between the readings without being told
// which listen wrote which. Covers ship off: "If covers find no more, ship them
// off", and the trial found no more.
test("A differing word stays readable, and both readings stand in the line once the clip ends", () => {
  const detail = baseDetail({ enabled: true, windows: [finished(LINE, { 1: "nakaka-guilty" })] });
  const unheard = page(detail);
  assert.match(unheard, />nakakapagod</);
  assert.doesNotMatch(unheard, /nakaka-guilty|rev-cover|covered until heard/);
  assert.match(unheard, /Listen first\. Then both readings appear\./);
  assert.doesNotMatch(unheard, /data-action="pick-reading"/);

  detail.heard = HEARD;
  const heard = page(detail);
  const readings = [...heard.matchAll(/data-action="pick-reading"[^>]*data-side="(\w+)">([^<]+)<kbd>(\d)/g)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(readings, [
    ["second", "nakaka-guilty", "1"],
    ["first", "nakakapagod", "2"],
  ]);
  assert.match(heard, /data-action="cant-tell"[^>]*>Can\u2019t tell<kbd>3<\/kbd>/);
  assert.doesNotMatch(heard, /First listen|Second listen/);
  assert.match(heard, /Which did you hear\? 1 word left\./);
});

// Intent: "more than four pairs show both lines whole".
test("Lines that differ too much are shown whole, without naming the listens", () => {
  const second = { 0: "Madalas", 1: "mahirap", 2: "sa", 3: "modules" };
  const detail = baseDetail({ enabled: true, windows: [finished(LINE, second)] });
  detail.heard = HEARD;
  const html = page(detail);
  const lines = [...html.matchAll(/class="sl-opt"[^>]*data-side="(\w+)">\s*<span class="sl-opt-body"><b>([^<]+)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(lines, [
    ["second", "Madalas mahirap sa modules"],
    ["first", "Minsan nakakapagod kasi orders"],
  ]);
  assert.doesNotMatch(html, /First listen|Second listen/);

  const five = Array.from({ length: 5 }, (): OpenPair => ({ words: [0], anchor: 0, first: "a", second: "b", length: 1, sources: [] }));
  assert.equal(showsWholeLines(five, { first: 0, last: 29 }), true);
  assert.equal(showsWholeLines(five.slice(1), { first: 0, last: 29 }), false);
});

// Intent: a cover keeps the room of the word under it (DESIGN.md, Covered words).
test("A cover is as wide as its word, or the longer reading of that one word", () => {
  const one = baseDetail({ enabled: true, windows: [finished(LINE, { 1: "nakaka-guilty" })] });
  assert.equal(coveredWords(one, { first: 0, last: 3 }, "until_heard").get(1), 13);
  const run = baseDetail({ enabled: true, windows: [finished(LINE, { 1: "mahirap na talagang", 2: "gawin" })] });
  assert.deepEqual([...coveredWords(run, { first: 0, last: 3 }, "until_heard")], [[1, 11], [2, 4]]);
});

// Intent: "If covers find no more, ship them off"; the trial found no more.
test("Covers ship off, so an unheard number stays readable", () => {
  const detail = baseDetail({ enabled: true, windows: [finished(LINE, { 1: "nakaka-guilty" })] });
  assert.equal(coveredWords(detail, { first: 0, last: 3 }).size, 0);
});

// Intent: "cover numbers, not-words and differing words in the passage in hand
// until the clip ends"; "With off, cover nothing."
test("Numbers, not-words and dates are covered, everyday words are not", () => {
  const words = "Hindi ako nakatulog nang tatlong gabi, may exam kami sa May 12.".split(" ");
  const detail = baseDetail(null);
  detail.words = words.map((text, index) => ({ ...detail.words![0], index, text, start_ms: index * 300, end_ms: index * 300 + 250 }));
  const all = { first: 0, last: words.length - 1 };

  // Hindi, tatlong, May (beside 12) and 12; the lower-case "may" means "there is".
  assert.deepEqual([...coveredWords(detail, all, "until_heard").keys()], [0, 4, 10, 11]);
  assert.equal(coveredWords(detail, all, "off").size, 0);
  detail.heard = [all];
  assert.equal(coveredWords(detail, all, "until_heard").size, 0);
});

// Intent: "a later difference brings the quote back into the count and never
// changes text or removes a lock."
test("A locked quote a later listen disagrees with asks to be heard again", () => {
  const detail = baseDetail({ enabled: true, windows: [finished(LINE, { 1: "nakaka-guilty" })] });
  detail.highlights = [
    {
      note: "", heard: false, hidden: [],
      index: 0,
      id: "q-1",
      first: 0,
      last: 3,
      checked: true,
      labels: [],
      text: LINE.join(" "),
      speaker: "S1",
      participant_code: "P04",
      time_range: "0:01–0:02",
    } satisfies JobDetailDto["highlights"][number],
  ];
  detail.key_moments = [];
  const html = page(detail);
  assert.match(html, /<span>Quote, one word to hear<\/span>/);
  assert.match(html, />nakakapagod</);
  assert.doesNotMatch(html, /nakaka-guilty/);
});

// Intent: two listens of the same words are answered once.
test("The same difference heard by two windows is one question for both", () => {
  const detail = baseDetail({
    enabled: true,
    windows: [finished(LINE, { 1: "nakaka-guilty" }, 0), finished(LINE, { 1: "nakaka-guilty" }, 1)],
  });
  const pairs = openPairs(detail, { first: 0, last: 3 });
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0].sources, [
    { windowId: 0, diffs: [1] },
    { windowId: 1, diffs: [1] },
  ]);
});

const rowTexts = (detail: JobDetailDto) =>
  [...renderListenRows(detail).matchAll(/<span class="row-title">([^<]*)<\/span>/g)].map((m) => m[1]);

// Intent: "two rows show the first listen ("Text is ready") and the second
// listen" (DESIGN.md, Second listen).
test("The interview sheet says where the second listen stands", () => {
  const waiting = { ...finished(LINE, {}), status: "pending" as const };
  const rows = (second: JobDetailDto["second_listen"]) => rowTexts(baseDetail(second));

  assert.deepEqual(rows({ enabled: true, windows: [finished(LINE, {})] }), ["Text is ready", "Second listen is done"]);
  assert.deepEqual(rows({ enabled: true, windows: [waiting] }), ["Text is ready", "Listening again to 1 key moment"]);
  assert.deepEqual(rows({ enabled: true, paused_reason: "low_battery", windows: [waiting] }), [
    "Text is ready",
    "The second listen waits until the battery is charged.",
  ]);
  assert.deepEqual(rows({ enabled: false, skipped_reason: "accurate_first_listen", windows: [] }), ["Text is ready"]);

  const quoted = baseDetail({ enabled: true, windows: [waiting], quote_windows: [0] });
  quoted.highlights = [{ first: 0, last: 3 } as JobDetailDto["highlights"][number]];
  assert.deepEqual(rowTexts(quoted), ["Text is ready", "Listening again to 1 quote"]);
});

// Intent: TALA-65, a line the student picked from two readings does not say they typed it.
test("The line under a passage says a picked reading was picked", () => {
  const detail = baseDetail(null);
  detail.fixes = [{ index: 0, first: 1, last: 1, was_text: "nakakapagod", now_text: "nakaka-guilty", by_talaris: false, picked: true }];
  const html = page(detail);
  assert.match(html, /Talaris heard “nakakapagod”\. You picked “nakaka-guilty”\./);
  assert.doesNotMatch(html, /You typed/);
});
