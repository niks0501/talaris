import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REPLAY_PRE_ROLL_MS,
  activeWordIndexAtMs,
  clampSelectionToSameSpeaker,
  firstUnclearRangeInTurn,
  layoutPins,
  passageInHand,
  nextInQueue,
  queueTimeText,
  replayWindowMs,
  resolveCheckQuoteKey,
  resumeTurnIndex,
  rowStateText,
  timeLeftText,
  wordToRemember,
  addedFixes,
  openPairs,
  heldAfterEdit,
  unclearOver,
} from "../src/check-quotes.ts";
import { createAskState } from "../src/ask-ai.ts";
import { type ReviewUiState, renderReviewHtml } from "../src/review-view.ts";
import type { AppSnapshotDto, JobDetailDto } from "../src/types.ts";

function makeSnapshot(overrides: Partial<AppSnapshotDto> = {}): AppSnapshotDto {
  return {
    passage_extra_ms: 5000, jobs_bytes: 0, tray_failure: null,
    protection: {locked: false, can_unlock: false, recovery_key: false, preparing: null, unsealed: 0, locked_interviews: 0, set_aside_interviews: 0},
    bundled_speech_ready: false, bundled_both_ready: false, engine_ready: true, listening_notice: null,
    damaged_model_files: [], fast_file_added: true, accurate_file_added: false,
    speech_files_checking: false, selected_model: "Small", selected_speech_ready: true,
    timing_in_progress: false, timing_failed: false,
    settings: {
      input_device: null, mic_setup_done: false, listening_choice: "fast", listening_setup_done: false,
      first_open_listening: "minutes", measured_fast_seconds_per_hour: null,
      measured_accurate_seconds_per_hour: null, my_words: [], my_words_setup_done: false,
      speech_files_setup_done: false, word_match_mode: "auto", table_shape: "auto",
      second_listen_enabled: true, recovery_reminder_dismissed: false,
      wake_shortcut: "Ctrl+Shift+Space",
      mark_shortcut: "Ctrl+Shift+M",
      mode: "quiet",
      whisper_cli_path: "whisper-cli.exe",
      model_name: "Small",
      language: "taglish",
      notes_folder: "C:\\Users\\Demo\\Notes",
      last_export_format: "docx",
      desktop_glass: true,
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
        unreadable: null, size_bytes: 0, has_locked_labelled_quote: false, to_check: 0, to_check_sound_ms: 0,
        ask: null,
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
    second_listen_warning: null, checks: [], heard: [], speakers_guessed: false, speaker_samples: {},
    word_matches: [], applied_word_matches: [], second_listen: null,
    job_id: "job-1",
    interview_id: "INT-01",
    display_name: "Interview 01",
    duration_ms: 120_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [{ offset_ms: 12_000, created_unix_ms: 12_000 }],
    words: [
      { index: 0, text: "How", start_ms: 0, end_ms: 500, speaker: "Interviewer", p: 0.99, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
      { index: 1, text: "long?", start_ms: 500, end_ms: 1_000, speaker: "Interviewer", p: 0.98, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
      { index: 2, text: "About", start_ms: 10_000, end_ms: 10_400, speaker: "Participant 1", p: 0.95, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
      { index: 3, text: "top", start_ms: 10_400, end_ms: 10_800, speaker: "Participant 1", p: 0.32, hidden: false, unclear: true, fixed: false, swapped_by_talaris: false },
      { index: 4, text: "us", start_ms: 10_800, end_ms: 11_200, speaker: "Participant 1", p: 0.28, hidden: false, unclear: true, fixed: false, swapped_by_talaris: false },
      { index: 5, text: "hours.", start_ms: 11_200, end_ms: 12_000, speaker: "Participant 1", p: 0.92, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
      { index: 6, text: "Yes", start_ms: 12_500, end_ms: 13_000, speaker: null, p: 0.9, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
      { index: 7, text: "really.", start_ms: 13_000, end_ms: 13_800, speaker: null, p: 0.89, hidden: false, unclear: false, fixed: false, swapped_by_talaris: false },
    ],
    key_moments: [
      { turn_index: 1, first_word: 2, last_word: 5, time_ms: 12_000, source: "marked", locked: false },
      { turn_index: 2, first_word: 6, last_word: 7, time_ms: 12_600, source: "unclear", locked: false },
    ],
    fixes: [
      { picked: false, index: 0, first: 3, last: 4, was_text: "top us", now_text: "tapos", by_talaris: false },
    ],
    last_word: 2,
    resume_word: 2,
    has_locked_labelled_quote: false,
    turns: [
      { speaker_unsure: false, speaker_guessed: false, index: 0, first_word: 0, last_word: 1, speaker: "Interviewer", participant_code: "INT", start_ms: 0, end_ms: 1_000, text: "How long?", boundary_ms_after: 5_000 },
      { speaker_unsure: false, speaker_guessed: false, index: 1, first_word: 2, last_word: 5, speaker: "Participant 1", participant_code: "P01", start_ms: 10_000, end_ms: 12_000, text: "About top us hours.", boundary_ms_after: 12_250 },
      { speaker_unsure: false, speaker_guessed: false, index: 2, first_word: 6, last_word: 7, speaker: null, participant_code: null, start_ms: 12_500, end_ms: 13_800, text: "Yes really.", boundary_ms_after: null },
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
    queue: [
      { turn_index: 1, first: 2, last: 5, start_ms: 10_000, end_ms: 12_000, kind: "quote" },
      { turn_index: 2, first: 6, last: 7, start_ms: 12_500, end_ms: 13_800, kind: "spot" },
    ],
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
    ask: createAskState(),
    helpOpen: false,
    whoOpen: false,
    fixWordsEnabled: true,
    fixTurnIndex: null,
    selectedWordRange: null,
    suggestedLabels: ["Cost", "Waiting"],
    askingWhoForTurn: null,
    audioLengthWarning: null,
    copyRefusal: null,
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
    hasNext: true,
    isLocked: false,
    hasAudio: true,
  };
  assert.deepEqual(resolveCheckQuoteKey("Tab", base), { type: "next" });
  assert.deepEqual(resolveCheckQuoteKey(" ", base), { type: "replay" });
  assert.deepEqual(resolveCheckQuoteKey("Enter", base), { type: "sounds_right" });
  assert.deepEqual(resolveCheckQuoteKey("q", base), { type: "quote" });
  assert.deepEqual(resolveCheckQuoteKey("3", base), { type: "cant_tell" });
  assert.deepEqual(resolveCheckQuoteKey("q", { ...base, inInput: true }), { type: "none" });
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
  assert.deepEqual(resolveCheckQuoteKey("Tab", { ...base, hasNext: false }), { type: "none" });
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

  const unclear = firstUnclearRangeInTurn(detail, detail.turns[1]);
  assert.deepEqual(unclear, { first: 3, last: 4, charStart: 6, charEnd: 12 });

  assert.deepEqual(clampSelectionToSameSpeaker(detail, 2, 5), { first: 2, last: 5 });
  assert.equal(clampSelectionToSameSpeaker(detail, 1, 3), null);
});

// Intent: TALA-60, a swap Talaris made from My words is not called the student's typing.
test("The line under a passage says Talaris made its own word swap", () => {
  const detail = makeDetail({
    fixes: [
      { picked: false, index: 0, first: 3, last: 4, was_text: "ji kash", now_text: "GCash", by_talaris: true },
      { picked: false, index: 1, first: 5, last: 5, was_text: "ours", now_text: "hours.", by_talaris: false },
    ],
  });
  const html = renderReviewHtml(makeSnapshot(), makeUi({ detail }));
  assert.match(html, /Talaris heard “ji kash” and changed it to “GCash” from My words\./);
  assert.doesNotMatch(html, /You typed “GCash”/);
  assert.match(html, /Talaris heard “ours”\. You typed “hours\.”\./);
  assert.equal(html.match(/data-action="undo-fix"/g)?.length, 2);
});

// Intent: the passage in hand offers the two keys, and the top bar counts only quotes and marks.
test("Check quotes view renders pill, bubble, margin card, fix diff, pins, and states", () => {
  const html = renderReviewHtml(makeSnapshot(), makeUi());
  assert.match(html, /<span>1 to check, about 10 seconds<\/span><kbd>Tab<\/kbd>/);
  assert.match(html, /Then 1 hard-to-hear spot, if you have time/);
  assert.match(html, /You marked this/);
  assert.match(html, /<span>Play<\/span><kbd>Space<\/kbd>/);
  assert.match(html, /<span>Sounds right<\/span><kbd>Enter<\/kbd>/);
  assert.match(html, /aria-pressed="true"><svg[^\n]*?<span>Quoted<\/span><kbd>Q<\/kbd>/);
  assert.match(html, /<span>Fix<\/span><kbd>F<\/kbd>/);
  assert.match(html, /Quote, listen to lock/);
  assert.match(html, /Talaris heard “top us”\. You typed “tapos”\./);
  assert.match(html, /Put back/);
  assert.match(html, /Time lost/);
  assert.match(html, /\+ Cost/);
  assert.match(html, /rev-pin is-marked/);
  assert.match(html, /rev-pin is-unclear/);

  const missingSound = renderReviewHtml(
    makeSnapshot(),
    makeUi({ detail: makeDetail({ has_audio: false }) }),
  );
  assert.match(missingSound, /Sound file missing/);
  assert.match(missingSound, /Find sound file/);
  assert.match(missingSound, /data-action="open-fix-words"[^>]*disabled/);
  assert.doesNotMatch(missingSound, /data-action="sounds-right"/);
});

// Intent: each of the six passage states says its own words.
test("The margin card says where a passage stands", () => {
  const card = (detail: Partial<JobDetailDto>) =>
    renderReviewHtml(makeSnapshot(), makeUi({ detail: makeDetail(detail) })).match(
      /<div class="rev-card-head"><span class="rev-card-lock[^"]*">.*?<span>([^<]*)<\/span>/,
    )?.[1];
  const quote = makeDetail().highlights[0];
  assert.equal(card({ highlights: [] }), "Not heard yet");
  assert.equal(card({ highlights: [], heard: [{ first: 2, last: 5 }] }), "Heard. Do the words match?");
  assert.equal(card({ highlights: [], checks: [{ first: 2, last: 5 }] }), "Checked, not a quote");
  assert.equal(card({ highlights: [quote] }), "Quote, listen to lock");
  // A quote flagged as heard by the previous release was never proven to play.
  assert.equal(card({ highlights: [{ ...quote, heard: true }] }), "Quote, listen to lock");
  assert.equal(card({ highlights: [quote], heard: [{ first: 2, last: 5 }] }), "Quote, not locked yet");
  assert.equal(card({ highlights: [{ ...quote, checked: true }] }), "Quote, locked");
});

// Intent: a finish card once no quote or mark is left, with one filled button.
test("The finish card counts quotes and corrected words and offers the next interview", () => {
  const locked = { ...makeDetail().highlights[0], checked: true, heard: true };
  // "tapos" was typed over "top".
  const words = makeDetail().words!.map((w) => (w.index === 3 ? { ...w, text: "tapos", fixed: true } : w));
  const detail = makeDetail({
    words,
    highlights: [locked],
    queue: [makeDetail().queue![1]],
    heard: [{ first: 2, last: 5 }],
  });
  const snapshot = makeSnapshot();
  const waiting = { ...snapshot.jobs[0], job_id: "job-2", to_check: 2 };
  const done = renderReviewHtml(
    makeSnapshot({ jobs: [snapshot.jobs[0], waiting] }),
    makeUi({ detail }),
  );
  assert.match(done, /The quote from this interview is ready/);
  assert.match(done, /You heard it to the end\. You corrected 1 word\./);
  assert.match(done, /1 hard-to-hear spot left, about 10 seconds\. It matters only if you quote it\./);
  assert.match(done, /data-action="continue-job" data-job-id="job-2">Next interview/);
  assert.match(done, /Check it too<kbd>Tab<\/kbd>/);
  assert.doesNotMatch(done, /to check, about/);

  // A lock kept from the previous release is ready, but nothing says it was played.
  const kept = renderReviewHtml(snapshot, makeUi({ detail: { ...detail, heard: [] } }));
  assert.match(kept, /The quote from this interview is ready/);
  assert.doesNotMatch(kept, /You heard/);

  // Overlapping quotes count each word once; a fix outside them counts nowhere.
  const marked = words.map((w) =>
    w.index === 4 ? { ...w, text: "[unclear]" } : w.index === 6 ? { ...w, fixed: true } : w,
  );
  const both = [{ ...locked, first: 2, last: 4 }, { ...locked, index: 1, id: "q-2", first: 3, last: 5 }];
  const counted = renderReviewHtml(snapshot, makeUi({ detail: { ...detail, words: marked, highlights: both } }));
  assert.match(counted, /You corrected 1 word\. 1 word stays as \[unclear\]\./);

  // Talaris's own My words swap is marked as fixed, but the student did not make it.
  const swap = words.map((w) => (w.index === 5 ? { ...w, fixed: true, swapped_by_talaris: true } : w));
  const own = renderReviewHtml(snapshot, makeUi({ detail: { ...detail, words: swap } }));
  assert.match(own, /You corrected 1 word\./);

  const nothing = renderReviewHtml(snapshot, makeUi({ detail: makeDetail({ highlights: [], queue: [] }) }));
  assert.match(nothing, /Nothing left to check/);
  assert.match(nothing, /Quote a line with Q when you find one\./);
  assert.doesNotMatch(nothing.match(/<section class="rev-done[\s\S]*?<\/section>/)![0], /btn-primary/);
});

// Intent: Interviews rows say what is left, with minutes, or what is ready.
test("Interviews rows say what is left and Continue stays while something is", () => {
  const job = makeSnapshot().jobs[0];
  assert.deepEqual(rowStateText({ ...job, to_check: 3, to_check_sound_ms: 45_000 }), {
    text: "3 to check, about 1 min",
    ready: false,
  });
  assert.deepEqual(rowStateText({ ...job, to_check: 0, checked_highlight_count: 9 }), {
    text: "9 quotes ready",
    ready: true,
  });
  assert.deepEqual(rowStateText({ ...job, to_check: 0, checked_highlight_count: 0 }), {
    text: "No quotes yet",
    ready: false,
  });

  const open = renderReviewHtml(
    makeSnapshot({ jobs: [{ ...job, to_check: 2, to_check_sound_ms: 8_000 }] }),
    makeUi({ view: "list" }),
  );
  assert.match(open, /2 to check, about 20 seconds/);
  assert.match(open, /data-action="continue-job"/);
  const ready = renderReviewHtml(
    makeSnapshot({ jobs: [{ ...job, to_check: 0, checked_highlight_count: 1 }] }),
    makeUi({ view: "list" }),
  );
  assert.match(ready, /1 quote ready/);
  assert.doesNotMatch(ready, /data-action="continue-job"/);
});

// Intent: time is the sound plus five seconds a passage, to ten seconds, then whole minutes.
test("Time left is always an estimate, in tens of seconds or whole minutes", () => {
  assert.equal(timeLeftText(17_000, 2), "about 30 seconds");
  assert.equal(timeLeftText(100_000, 4), "about 2 min");
  assert.equal(timeLeftText(17_000, 2, 20_000), "about 1 min");
  assert.equal(queueTimeText(makeDetail().queue!), "about 10 seconds");
});

// Intent: Tab goes to the next passage, and a settled one hands on to the one after it.
test("The queue hands on in quote, mark, spot order and wraps", () => {
  const item = (first: number, kind: "quote" | "marked" | "spot") => ({
    turn_index: first,
    first,
    last: first + 1,
    start_ms: 0,
    end_ms: 1_000,
    kind,
  });
  const queue = [item(10, "quote"), item(2, "marked"), item(6, "spot")];
  assert.equal(nextInQueue(queue, null)?.first, 10);
  assert.equal(nextInQueue(queue, queue[0])?.first, 2);
  assert.equal(nextInQueue(queue, queue[2])?.first, 10);
  assert.equal(nextInQueue(queue.slice(1), queue[0])?.first, 2);
  assert.equal(nextInQueue([], queue[0]), null);
});

// Intent: offer a fixed name to My words, never a number or a "not" word.
test("Only a new name or term of up to three words is offered to My words", () => {
  const offer = (before: string, after: string, listed: string[] = [], max = 60) =>
    wordToRemember(before, after, listed.map((text) => ({ text })), max);
  assert.equal(offer("We asked Lorna first.", "We asked Ate Lorna first."), "Ate");
  assert.equal(offer("Sa barang guy hall.", "Sa barangay hall."), "barangay");
  assert.equal(offer("It was fine.", "It was not."), null);
  assert.equal(offer("We paid fifty.", "We paid 500."), null);
  assert.equal(offer("We paid fifty.", "We paid fifteen."), null);
  assert.equal(offer("Mga dalawa.", "Mga twenty-five."), null);
  assert.equal(offer("Sa barang guy hall.", "Sa barangay hall.", ["Barangay"]), null);
  assert.equal(offer("Sa barang guy hall.", "Sa barangay hall.", ["Lorna"], 1), null);
  assert.equal(offer("a b c d e", "v w x y z"), null);
});

test("Who is in this interview screen and Who said this prompt render cleanly", () => {
  const whoHtml = renderReviewHtml(makeSnapshot(), makeUi({ whoOpen: true }));
  assert.match(whoHtml, /Who is in .+\?/);
  assert.match(whoHtml, /data-action="save-who"/);

  const askHtml = renderReviewHtml(
    makeSnapshot(),
    makeUi({ selectedTurnIndex: 2, askingWhoForTurn: 2 }),
  );
  assert.match(askHtml, /Who said this\?/);
});

// Intent: a short locked quote does not speak for the longer passage around it,
// and the words in hand decide which of two quotes a note goes to.
test("The passage in hand, not the first quote in the turn, decides what the card says", () => {
  const first = { ...makeDetail().highlights[0], first: 2, last: 2, checked: true, note: "about" };
  const second = { ...first, index: 1, id: "q-2", first: 5, last: 5, checked: false, note: "hours" };
  const whole = { turn_index: 1, first: 2, last: 5, start_ms: 10_000, end_ms: 12_000, kind: "marked" as const };

  const marked = renderReviewHtml(
    makeSnapshot(),
    makeUi({ detail: makeDetail({ highlights: [first], queue: [whole] }) }),
  );
  assert.match(marked, /<span>Sounds right<\/span><kbd>Enter<\/kbd>/);
  assert.match(marked, /aria-pressed="false"><svg[^\n]*?<span>Quote<\/span><kbd>Q<\/kbd>/);

  const picked = renderReviewHtml(
    makeSnapshot(),
    makeUi({ detail: makeDetail({ highlights: [first, second] }), selectedWordRange: { first: 5, last: 5 } }),
  );
  assert.match(picked, /data-note-highlight="1" type="text" value="hours"/);
  assert.match(picked, /data-action="remove-highlight" data-highlight-index="1"/);
  assert.doesNotMatch(picked, /data-action="remove-highlight" data-highlight-index="0"/);
});

// Intent: an answer belongs to the line it is pressed on, and an unrelated
// difference keeps Enter waiting.
test("A second listen over two lines is answered line by line", () => {
  const diff = (first_word_index: number, first_text: string, second_text: string) => ({
    first_word_index,
    first_text,
    second_text,
    same: false,
  });
  const window = {
    id: 1,
    status: "done" as const,
    diffs: [diff(3, "top", "tapos"), diff(7, "really.", "rarely."), diff(3, "", "so")],
    decision: "none" as const,
  };
  const over = (diffs: (typeof window)["diffs"]) =>
    makeDetail({
      second_listen: {
        enabled: true,
        windows: [
          {
            ...window,
            start_ms: 0,
            end_ms: 4_000,
            turn_indices: [0, 1],
            has_live_mark: false,
            first_word: 2,
            last_word: 7,
            first_text: "top really.",
            second_text: "tapos rarely. so",
            outcome: "diff",
            heard_first: false,
            heard_second: false,
            diffs,
          },
        ],
      } satisfies JobDetailDto["second_listen"],
    });
  const lineOne = { first: 2, last: 4 };
  const lineTwo = { first: 5, last: 7 };
  const asked = (detail: JobDetailDto, range: { first: number; last: number }) =>
    openPairs(detail, range).map((p) => [p.words, p.first, p.second]);

  assert.deepEqual(asked(over(window.diffs.slice(0, 2)), lineOne), [[[3], "top", "tapos"]]);
  assert.deepEqual(asked(over(window.diffs.slice(0, 2)), lineTwo), [[[7], "really.", "rarely."]]);

  // A word only the second listen heard is asked about on the line it follows,
  // and keeps that line waiting once its other difference is answered.
  const answered = over([{ ...window.diffs[0], same: true }, window.diffs[1], window.diffs[2]]);
  assert.deepEqual(asked(answered, lineOne), [[[], "", "so"]]);
});

// Intent: after an edit moves the words, Q and Enter still act on the quote in
// hand, on whatever line it now stands, and never on its neighbours.
test("A quote in hand is found again after an edit moves it", () => {
  const quote = (id: string, first: number, last: number) =>
    ({ index: 0, id, first, last, checked: false }) as JobDetailDto["highlights"][number];
  const turns = (...spans: number[][]) =>
    spans.map(([first_word, last_word], index) => ({ index, first_word, last_word })) as JobDetailDto["turns"];
  const words = (...starts: number[]) =>
    starts.map((start_ms, index) => ({ index, start_ms })) as NonNullable<JobDetailDto["words"]>;
  // The first speaker's whole line, words 0 and 1, is then deleted.
  const before = makeDetail({
    highlights: [quote("a", 4, 5)],
    turns: turns([0, 1], [2, 5], [6, 7]),
    words: words(0, 1, 2, 3, 4, 5, 6, 7),
    queue: [],
  });
  const after = makeDetail({
    highlights: [quote("a", 2, 3)],
    turns: turns([0, 3], [4, 5]),
    words: words(2, 3, 4, 5, 6, 7),
    queue: [],
  });

  assert.deepEqual(heldAfterEdit(before, after, 1, { first: 4, last: 5 }), { turnIndex: 0, range: { first: 2, last: 3 } });
  // With nothing picked the line's quote is in hand all the same.
  assert.deepEqual(heldAfterEdit(before, after, 1, null), { turnIndex: 0, range: { first: 2, last: 3 } });
  // Words that are no quote are not kept, though their line is followed.
  assert.deepEqual(heldAfterEdit(before, after, 2, { first: 6, last: 7 }), { turnIndex: 1, range: null });
});

// Intent: Can't tell writes [unclear] over the selected words and keeps the other edits.
test("Can't tell marks the selected words of an edited line", () => {
  const draft = "Mga tapos na hours.";
  assert.equal(unclearOver(draft, 6, 8), "Mga [unclear] na hours.");
  assert.equal(unclearOver(draft, 1, 1), "[unclear] tapos na hours.");
  assert.equal(unclearOver(draft, 4, 12), "Mga [unclear] [unclear] hours.");
});

// Intent: Undo takes back what this edit did and no earlier fix.
test("Undo covers only the fixes an edit added", () => {
  const fix = (index: number, was_text: string, now_text: string) => ({ index, first: index, last: index, was_text, now_text, by_talaris: false, picked: false });
  const old = fix(0, "top us", "tapos");
  assert.deepEqual(addedFixes([old], [old, fix(1, "Yes", "Yeah"), fix(2, "really.", "rarely.")]), [2, 1]);
  assert.deepEqual(addedFixes([old], [old]), []);
  // Fixing the fixed word again folds into the earlier fix.
  assert.deepEqual(addedFixes([old], [fix(0, "top us", "[unclear]")]), []);
});

// Intent: offer a fixed name to My words, never a number or a "not" word, and
// never one that saving would cut short.
test("Not words, spoken numbers and overlong names are not offered", () => {
  const offer = (word: string) => wordToRemember("about hours", `about ${word}`, [], 60);
  assert.equal(offer("couldn\u2019t"), null);
  assert.equal(offer("Wouldn't"), null);
  assert.equal(offer("kinse"), null);
  assert.equal(offer("beinte"), null);
  assert.equal(offer("ayoko"), null);
  assert.equal(offer("mil"), null);
  assert.equal(offer("a".repeat(61)), null);
  assert.equal(offer("a".repeat(60)), "a".repeat(60));
});

// Intent: reopening lands on the first waiting quote as spoken, however late it
// was saved.
test("Two open quotes on one line are taken in spoken order", () => {
  const quote = makeDetail().highlights[0];
  const detail = makeDetail({
    highlights: [{ ...quote, first: 4, last: 5 }, { ...quote, index: 1, id: "q-2", first: 2, last: 3 }],
    queue: [
      { turn_index: 1, first: 2, last: 3, start_ms: 10_000, end_ms: 10_800, kind: "quote" },
      { turn_index: 1, first: 4, last: 5, start_ms: 10_800, end_ms: 12_000, kind: "quote" },
    ],
  });
  const held = passageInHand(detail, 1)!;
  assert.deepEqual([held.first, held.last], [2, 3]);
});

// Intent: a pin's name says whether its passage is a locked quote or only checked.
test("A checked pin is not named a locked quote", () => {
  const marked = { turn_index: 1, first_word: 2, last_word: 5, time_ms: 12_000, source: "marked" as const, locked: true };
  const label = (detail: Partial<JobDetailDto>) => layoutPins(makeDetail({ key_moments: [marked], ...detail }))[0].label;
  assert.equal(label({ highlights: [], checks: [{ first: 2, last: 5 }] }), "Checked, not a quote");
  // Checking settles a passage, so its pin shows as done.
  const checked = makeDetail({ highlights: [], checks: [{ first: 2, last: 5 }], key_moments: [marked] });
  assert.match(renderReviewHtml(makeSnapshot(), makeUi({ detail: checked })), /rev-pin is-locked/);
  assert.equal(label({ highlights: [{ ...makeDetail().highlights[0], checked: true }] }), "Locked quote");
});
