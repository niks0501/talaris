import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTO_SCROLL_START_PX,
  autoScrollDelta,
  canOpenThemeTable,
  eligibleTargetThemes,
  insertThemeKeyAfter,
  leftOutLineText,
  nextOverviewQuoteKey,
  orderThemeRows,
  pickOverviewQuote,
  resolveTableLayout,
  shouldFillThemeTableButton,
  trimFillers,
} from "../src/theme-table.ts";
import {
  createInitialThemeTableUiState,
  renderThemeTablePage,
} from "../src/theme-table-view.ts";
import { createAskState } from "../src/ask-ai.ts";
import { renderReviewHtml } from "../src/review-view.ts";
import type { AppSnapshotDto, ThemeQuoteDto, ThemeRowDto, ThemeTableDto } from "../src/types.ts";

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
      speech_files_setup_done: false, word_match_mode: "auto", second_listen_enabled: true,
      recovery_reminder_dismissed: false,
      wake_shortcut: "Ctrl+Shift+Space",
      mark_shortcut: "Ctrl+Shift+M",
      mode: "quiet",
      whisper_cli_path: "",
      model_name: "Small",
      language: "auto",
      notes_folder: "",
      last_export_format: "docx",
      desktop_glass: true,
      tips_seen: [],
      table_shape: "auto",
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
    jobs: [],
    jobs_root: "C:\\jobs",
    models_root: "C:\\models",
    jobs_root_sync_warning: null,
    last_error: null,
    ...overrides,
  };
}

function makeQuote(overrides: Partial<ThemeQuoteDto> = {}): ThemeQuoteDto {
  return {
    job_id: "job-1",
    interview_id: "INT-01",
    interview_name: "Interview 01",
    highlight_index: 0,
    highlight_id: "q-1",
    first_word: 0,
    speaker_code: "P01",
    text: "Um, the bus fare is too high, really really high.",
    start_ms: 12_000,
    end_ms: 18_000,
    note: "Morning commute",
    checked: true,
    heard: true,
    has_audio: true,
    labels: ["Cost"],
    ...overrides,
  };
}

function makeTable(): ThemeTableDto {
  const q1 = makeQuote();
  const q2 = makeQuote({
    job_id: "job-2",
    interview_id: "INT-02",
    interview_name: "Interview 02",
    highlight_id: "q-2",
    speaker_code: "P01",
    text: "Uh, jeepney costs doubled.",
    start_ms: 20_000,
    end_ms: 26_000,
    note: "Second quote",
    labels: ["Cost"],
  });
  const q3 = makeQuote({
    job_id: "job-3",
    interview_id: "INT-03",
    interview_name: "Interview 03",
    highlight_id: "q-3",
    speaker_code: "P03",
    text: "I lose an hour waiting.",
    start_ms: 30_000,
    end_ms: 36_000,
    note: "Wait time",
    labels: ["Time lost"],
  });
  const rows: ThemeRowDto[] = [
    { key: "cost", name: "Cost", people_count: 2, quote_count: 2, quotes: [q1, q2] },
    { key: "timelost", name: "Time lost", people_count: 1, quote_count: 1, quotes: [q3] },
  ];
  return {
    unreadable: [], clip_count: 0, total_clip_ms: 0,
    rows,
    people: ["P01", "P03"],
    left_out_count: 2,
    first_left_out: {
      job_id: "job-2",
      interview_id: "INT-02",
      interview_name: "Interview 02",
      highlight_index: 1,
      first_word: 5,
      speaker_code: "P02",
      text: "Not locked yet.",
      labels: ["Cost"],
    },
    left_out: [],
  };
}

// Intent: TALA-24 spec — Trimmed drops only um, uh, uhm, erm, hmm, never repeated words.
test("trimFillers removes only specified fillers and keeps repeated words", () => {
  assert.equal(
    trimFillers("Um, the bus is really really late, uh, hmm, erm very very slow, uhm yes."),
    "the bus is really really late, very very slow, yes.",
  );
  assert.equal(trimFillers("Wait wait I I know"), "Wait wait I I know");
});

// Intent: TALA-24 captain answer table_shape=auto — side by side up to 4 people at 1100px+, stacked otherwise.
test("resolveTableLayout obeys auto, stack, and side settings", () => {
  assert.equal(resolveTableLayout("auto", 4, 1100), "side");
  assert.equal(resolveTableLayout("auto", 4, 1099), "stack");
  assert.equal(resolveTableLayout("auto", 5, 1400), "stack");
  assert.equal(resolveTableLayout("stack", 2, 1400), "stack");
  assert.equal(resolveTableLayout("side", 12, 900), "side");
});

// Intent: TALA-24 spec — hidden until one labeled quote is locked. Filled only when no quote or mark is open.
test("Theme table entry visibility and filled button state", () => {
  const emptySnap = makeSnapshot({
    jobs: [
      {
        unreadable: null, display_name: null, size_bytes: 0, to_check: 0, to_check_sound_ms: 0,
        resume_word: null, ask: null,
        job_id: "j1",
        interview_id: "INT-01",
        recording_status: "finished",
        duration_ms: 60_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 1,
        highlight_count: 0,
        checked_highlight_count: 0,
        has_locked_labelled_quote: false,
        total_key_moments: 1,
        remaining_key_moments: 1,
        last_export_format: null,
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 1,
        chunks_total: 1,
      },
    ],
  });
  assert.equal(canOpenThemeTable(emptySnap), false);
  assert.equal(shouldFillThemeTableButton(emptySnap), false);

  const partialSnap = makeSnapshot({
    jobs: [{ ...emptySnap.jobs[0], has_locked_labelled_quote: true, to_check: 1 }],
  });
  assert.equal(canOpenThemeTable(partialSnap), true);
  assert.equal(shouldFillThemeTableButton(partialSnap), false);

  const doneSnap = makeSnapshot({
    jobs: [{ ...emptySnap.jobs[0], has_locked_labelled_quote: true, to_check: 0, remaining_key_moments: 1 }],
  });
  assert.equal(canOpenThemeTable(doneSnap), true);
  assert.equal(shouldFillThemeTableButton(doneSnap), true);
});

// Intent: TALA-24 spec — rows hold still while quotes move, and Put most people first detects disorder.
test("orderThemeRows freezes order and detects out-of-order rows", () => {
  const table = makeTable();
  const frozen = ["timelost", "cost"];
  const { orderedRows, isOutOfOrder } = orderThemeRows(table.rows, frozen);
  assert.deepEqual(
    orderedRows.map((r) => r.key),
    ["timelost", "cost"],
  );
  assert.equal(isOutOfOrder, true);

  const sorted = orderThemeRows(table.rows, ["cost", "timelost"]);
  assert.equal(sorted.isOutOfOrder, false);

  assert.deepEqual(insertThemeKeyAfter(["cost", "timelost"], "cost", "safety"), [
    "cost",
    "safety",
    "timelost",
  ]);
});

// Intent: TALA-24 spec — themes the quote already has are not offered in menus.
test("eligibleTargetThemes excludes current and already-assigned themes", () => {
  const table = makeTable();
  assert.deepEqual(
    eligibleTargetThemes(table.rows, ["Cost", "Time lost"], "cost").map((r) => r.key),
    [],
  );
  assert.deepEqual(
    eligibleTargetThemes(table.rows, ["Cost"], "cost").map((r) => r.key),
    ["timelost"],
  );
});

// Intent: TALA-24 spec — Overview shows one quote with N more and Show another quote.
test("pickOverviewQuote and nextOverviewQuoteKey cycle quotes in a cell", () => {
  const table = makeTable();
  const quotes = table.rows[0].quotes;
  const first = pickOverviewQuote(quotes, {}, "cost::P01");
  assert.ok(first);
  assert.equal(first.current.highlight_id, "q-1");
  assert.equal(first.moreCount, 1);

  const nextKey = nextOverviewQuoteKey(quotes, "job-1:q-1");
  assert.equal(nextKey, "job-2:q-2");
  const second = pickOverviewQuote(quotes, { "cost::P01": nextKey! }, "cost::P01");
  assert.equal(second?.current.highlight_id, "q-2");
});

// Intent: TALA-24 spec — auto-scroll starts only after pointer moves 40px.
test("autoScrollDelta waits until pointer moves 40px", () => {
  assert.equal(autoScrollDelta(10, 0, 800, AUTO_SCROLL_START_PX - 1), 0);
  assert.ok(autoScrollDelta(10, 0, 800, AUTO_SCROLL_START_PX) < 0);
  assert.ok(autoScrollDelta(790, 0, 800, AUTO_SCROLL_START_PX) > 0);
  assert.equal(autoScrollDelta(400, 0, 800, 100), 0);
});

// Intent: TALA-24 spec — full Theme table rendering includes tips, left-out line, switches, handles, and 12x60 perf.
test("renderThemeTablePage renders Overview/Detailed, As spoken/Trimmed, tips, left-out line, and handles", () => {
  const snap = makeSnapshot({
    jobs: [
      {
        unreadable: null, display_name: null, size_bytes: 0, to_check: 0, to_check_sound_ms: 0,
        resume_word: null, ask: null,
        job_id: "job-1",
        interview_id: "INT-01",
        recording_status: "finished",
        duration_ms: 60_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 1,
        highlight_count: 1,
        checked_highlight_count: 1,
        has_locked_labelled_quote: true,
        total_key_moments: 1,
        remaining_key_moments: 0,
        last_export_format: null,
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 1,
        chunks_total: 1,
      },
    ],
  });
  const ts = createInitialThemeTableUiState(1280);
  ts.table = makeTable();
  ts.frozenOrder = ["timelost", "cost"];
  ts.wordsMode = "trimmed";

  const html = renderThemeTablePage(snap, ts);
  assert.ok(html.includes(leftOutLineText(2)));
  assert.ok(html.includes("Go to them"));
  assert.ok(html.includes("Put most people first"));
  assert.ok(html.includes("Drag a quote to another theme"));
  assert.ok(html.includes("Drag a theme\u2019s handle onto another theme"));
  assert.ok(html.includes("Show another quote"));
  assert.ok(html.includes("1 more"));
  assert.ok(html.includes("the bus fare is too high, really really high."));
  assert.ok(!html.includes("Um, the bus fare"));

  // Detailed shows start-end times and notes
  ts.viewMode = "detailed";
  const detailedHtml = renderThemeTablePage(snap, ts);
  assert.ok(detailedHtml.includes("0:12\u20130:18"));
  assert.ok(detailedHtml.includes("Morning commute"));
  assert.ok(detailedHtml.includes("jeepney costs doubled."));

  // Review header hides Theme table until locked labeled quote exists, and shows menu options
  const listHtml = renderReviewHtml(snap, {
    view: "themes",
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
    menu: {
      type: "tt-quote",
      themeKey: "cost",
      themeName: "Cost",
      jobId: "job-1",
      highlightIndex: 0,
      highlightId: "q-1",
      firstWord: 0,
      person: "P01",
      mode: "menu",
    },
    menuStyle: "",
    deleteDialogOpen: false,
    toast: null,
    errorMessage: null,
    themeTable: ts,
  });
  assert.ok(listHtml.includes("Move to another theme"));
  assert.ok(listHtml.includes("Also put in another theme"));
  assert.ok(listHtml.includes("Take out of Cost"));
  assert.ok(listHtml.includes("Fix the words"));
});

// Intent: TALA-24 spec — 12 interviews with 60 quotes render well under 1 second.
test("12 interviews with 60 quotes render under 1 second", () => {
  const people = Array.from({ length: 12 }, (_, i) => `P${String(i + 1).padStart(2, "0")}`);
  const themeNames = ["Cost", "Time lost", "Safety", "Trust", "Routes", "Comfort"];
  const rows: ThemeRowDto[] = themeNames.map((name, tIdx) => {
    const quotes: ThemeQuoteDto[] = [];
    for (let i = 0; i < 10; i++) {
      const pIdx = (tIdx + i) % 12;
      quotes.push(
        makeQuote({
          job_id: `job-${pIdx}`,
          interview_id: `INT-${pIdx}`,
          interview_name: `Interview ${String(pIdx + 1).padStart(2, "0")}`,
          highlight_id: `q-${tIdx}-${i}`,
          speaker_code: people[pIdx],
          text: `Um, quote ${i} for theme ${name} from ${people[pIdx]}.`,
          labels: [name],
        }),
      );
    }
    return {
      key: name.toLowerCase().replace(/\s+/g, ""),
      name,
      people_count: new Set(quotes.map((q) => q.speaker_code)).size,
      quote_count: quotes.length,
      quotes,
    };
  });
  const ts = createInitialThemeTableUiState(1280);
  ts.table = { unreadable: [], clip_count: 0, total_clip_ms: 0, rows, people, left_out_count: 0, first_left_out: null, left_out: [] };
  ts.viewMode = "detailed";
  const snap = makeSnapshot();

  const start = performance.now();
  const html = renderThemeTablePage(snap, ts);
  const elapsedMs = performance.now() - start;

  assert.ok(html.includes("6 themes, 12 people, 60 quotes"));
  assert.ok(elapsedMs < 1000, `Expected <1000ms, got ${elapsedMs.toFixed(1)}ms`);
});

// Intent: save-files part 6 — Theme table split button, save menu with Excel (.csv) and defense proof pack using waveform seal icon.
test("Theme table save split button and menu show Excel CSV and proof pack with waveform seal icon", () => {
  const snap = makeSnapshot();
  const ts = createInitialThemeTableUiState(1280);
  ts.table = makeTable();
  const html = renderReviewHtml(snap, {
    view: "themes",
    selectedJobId: null,
    themeTable: ts,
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
    menu: { type: "tt-save" },
    menuStyle: "",
    deleteDialogOpen: false,
    toast: null,
    errorMessage: null,
  });

  assert.ok(html.includes('data-action="tt-save-word"'));
  assert.ok(html.includes("Save as Word"));
  assert.ok(html.includes('data-action="tt-menu-save"'));
  assert.ok(html.includes("Save as Excel (.csv)"));
  assert.ok(html.includes("Save defense proof pack"));
  // Waveform seal icon (audio-lines path) appears on Save defense proof pack menu item.
  assert.ok(html.includes("M2 10v3"));
});

// Intent: save-files part 6 — Defense proof pack warns that clips are real voices before saving and uses the waveform seal icon.
test("Defense proof pack sheet warns about real voices and lists Word file plus clip count", () => {
  const snap = makeSnapshot();
  const ts = createInitialThemeTableUiState(1280);
  ts.table = { ...makeTable(), clip_count: 2, total_clip_ms: 14_000 };
  ts.proofPackOpen = true;
  const html = renderReviewHtml(snap, {
    view: "themes",
    selectedJobId: null,
    themeTable: ts,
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
  });

  assert.ok(html.includes("Defense proof pack"));
  assert.ok(html.includes("real voices"));
  assert.ok(html.includes("Theme table.docx"));
  assert.ok(html.includes("2 sound clips"));
  assert.ok(html.includes("0:14 of sound, hidden names silenced"));
  assert.ok(html.includes('data-action="tt-save-pack"'));
  assert.ok(html.includes("Save proof pack"));
  assert.ok(html.includes("M2 10v3"));
});

// Intent: save-files part 6 — Open file in Word names the file and offers Try again or Save a copy.
test("Save error notice for file open in Word offers Try again and Save a copy", () => {
  const snap = makeSnapshot();
  const ts = createInitialThemeTableUiState(1280);
  ts.table = makeTable();
  ts.saveError = {
    kind: "file_open",
    format: "docx",
    destPath: "C:\\Thesis\\Theme table.docx",
    wordsMode: "spoken",
    fileName: "Theme table.docx",
    message: "Theme table.docx is open in Word. Close it there, then try again.",
  };

  const html = renderThemeTablePage(snap, ts);
  assert.ok(html.includes("Theme table.docx is open in Word"));
  assert.ok(html.includes('data-action="tt-save-retry"'));
  assert.ok(html.includes("Try again"));
  assert.ok(html.includes('data-action="tt-save-copy"'));
  assert.ok(html.includes("Save a copy"));
});
