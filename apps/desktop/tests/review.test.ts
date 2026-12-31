import { assertBarFits, assertGlassLayers, assertViewContrast, desktopPage, renderView } from "./rendered-page.ts";
import { checkControls } from "./design-controls.ts";
import { createAskState, forInterview } from "../src/ask-ai.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ReviewUiState,
  highlightRestoreMeta,
  renderReviewHtml,
  studyRedactions,
} from "../src/review-view.ts";
import { speakerRoleIndex } from "../src/review-detail.ts";
import type { AppSnapshotDto, AskMark, JobDetailDto } from "../src/types.ts";

function sampleSnapshot(overrides: Partial<AppSnapshotDto> = {}): AppSnapshotDto {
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
      active_job_id: "int-clinic-04",
      active_interview_id: "INT-Clinic-04",
      paused_job_id: null,
      status: "running",
      mode: "quiet",
      done_chunks: 5,
      total_chunks: 8,
      queued_job_ids: [],
      last_error: null,
    },
    recovery: [],
    jobs: [
      {
        unreadable: null, display_name: null, size_bytes: 0, has_locked_labelled_quote: false,
        total_key_moments: 0, remaining_key_moments: 0, to_check: 0, to_check_sound_ms: 0, resume_word: null,
        ask: null,
        job_id: "int-market-02",
        interview_id: "INT-Market-02",
        recording_status: "finished",
        duration_ms: 134_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 2,
        highlight_count: 3,
        checked_highlight_count: 2,
        last_export_format: "docx",
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 4,
        chunks_total: 4,
      },
      {
        unreadable: null, display_name: null, size_bytes: 0, has_locked_labelled_quote: false,
        total_key_moments: 0, remaining_key_moments: 0, to_check: 0, to_check_sound_ms: 0, resume_word: null,
        ask: null,
        job_id: "int-clinic-04",
        interview_id: "INT-Clinic-04",
        recording_status: "finished",
        duration_ms: 920_000,
        has_audio: true,
        has_raw_transcript: false,
        mark_count: 1,
        highlight_count: 0,
        checked_highlight_count: 0,
        last_export_format: null,
        queued: true,
        transcribing: true,
        paused: false,
        chunks_done: 5,
        chunks_total: 8,
      },
    ],
    jobs_root: "C:\\Users\\Demo\\jobs",
    models_root: "C:\\Users\\Demo\\models",
    jobs_root_sync_warning: null,
    last_error: null,
    ...overrides,
  };
}

function sampleDetail(overrides: Partial<JobDetailDto> = {}): JobDetailDto {
  return {
    second_listen_warning: null, display_name: null, words: [], key_moments: [{ turn_index: 2, first_word: 31, last_word: 38, time_ms: 39_000, source: "marked", locked: false }], queue: [], checks: [],
    heard: [], fixes: [], last_word: null, resume_word: null, has_locked_labelled_quote: false,
    speakers_guessed: false, speaker_samples: {}, word_matches: [], applied_word_matches: [],
    second_listen: null,
    job_id: "int-market-02",
    interview_id: "INT-Market-02",
    duration_ms: 134_000,
    has_audio: true,
    has_raw_transcript: true,
    marks: [
      { offset_ms: 39_000, created_unix_ms: 1_700_000_039_000 },
      { offset_ms: 107_000, created_unix_ms: 1_700_000_107_000 },
    ],
    turns: [
      {
        speaker_unsure: false, speaker_guessed: false,
        index: 0,
        first_word: 0,
        last_word: 16,
        speaker: "Interviewer",
        participant_code: "INT",
        start_ms: 0,
        end_ms: 8_500,
        text: "Thank you for making time today. Can you tell me what happened?",
        boundary_ms_after: 9_000,
      },
      {
        speaker_unsure: false, speaker_guessed: false,
        index: 1,
        first_word: 17,
        last_word: 30,
        speaker: "Participant 1",
        participant_code: "P01",
        start_ms: 9_000,
        end_ms: 33_500,
        text: "The water reached our knees by six in the morning. So",
        boundary_ms_after: 34_000,
      },
      {
        speaker_unsure: false, speaker_guessed: false,
        index: 2,
        first_word: 31,
        last_word: 38,
        speaker: "Interviewer",
        participant_code: "INT",
        start_ms: 34_000,
        end_ms: 38_500,
        text: "how long before you could open again?",
        boundary_ms_after: 39_000,
      },
    ],
    highlights: [
      {
        id: "q-1", labels: [], note: "", heard: false, hidden: [],
        index: 0,
        first: 17,
        last: 26,
        checked: true,
        text: "The water reached our knees by six in the morning.",
        speaker: "Participant 1",
        participant_code: "P01",
        time_range: "0:09–0:18",
      },
      {
        id: "q-2", labels: [], note: "", heard: false, hidden: [],
        index: 1,
        first: 31,
        last: 38,
        checked: false,
        text: "how long before you could open again?",
        speaker: "Interviewer",
        participant_code: "INT",
        time_range: "0:34–0:38",
      },
    ],
    participant_codes: { Interviewer: "INT", "Participant 1": "P01" },
    speakers: ["Interviewer", "Participant 1"],
    last_export_format: "docx",
    ...overrides,
  };
}

function baseUi(overrides: Partial<ReviewUiState> = {}): ReviewUiState {
  return {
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
    ...overrides,
  };
}

test("All interviews page shows logo at top left, no sidebar, and removes Local models and Storage tabs", () => {
  const html = renderReviewHtml(sampleSnapshot(), baseUi({ view: "list" }), {
    light: "/logo-light.svg",
    dark: "/logo-dark.svg",
  });
  checkControls(html, true);
  assert.match(html, /class="rev-logo rev-logo-light"/);
  assert.match(html, /class="rev-logo rev-logo-dark"/);
  assert.match(html, /<h1 class="rev-display">Interviews<\/h1>/);
  assert.match(html, /2 on this PC/);
  assert.match(html, /INT-Market-02/);
  assert.match(html, /INT-Clinic-04/);
  assert.match(html, /class="ring"/);
  assert.doesNotMatch(html, /Local models/);
  assert.doesNotMatch(html, /data-tab="storage"/);
  assert.doesNotMatch(html, /review-sidebar/);
});

test("Reading page uses quiet questions, larger answers, margin quotes, Save as Word split button and floating player", async (t) => {
  const page = await desktopPage(t);
  const html = renderReviewHtml(sampleSnapshot(), baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail() }));
  await page.setContent(html);
  await assertGlassLayers(page, "Review");
  checkControls(html);
  assert.match(html, /<h1 class="rev-display">INT-Market-02<\/h1>/);
  assert.match(html, /class="rev-turn is-ask"/);
  assert.match(html, /class="rev-text question rev-turn-words"/);
  assert.match(html, /class="rev-text answer rev-turn-words"/);
  assert.match(html, /<mark>|is-sel/);
  assert.match(html, /Quote, locked/);
  assert.match(html, /Quote, listen to lock/);
  assert.match(html, /Save as Word/);
  assert.match(html, /class="glass player rev-player"/);
  assert.match(html, /data-action="jump-pin"/);
  assert.equal(speakerRoleIndex(sampleDetail().turns[0], ["Interviewer", "Participant 1"]), 0);
  assert.equal(speakerRoleIndex(sampleDetail().turns[1], ["Interviewer", "Participant 1"]), 1);
});

// db3acc0: a pending count and the full set of actions pushed Save off screen at both widths.
test("Review reading bar fits every action with pending checks and the longest Save label", async (t) => {
  const page = await desktopPage(t);
  const detail = sampleDetail({
    last_export_format: "vtt",
    has_locked_labelled_quote: true,
    marks: [{ offset_ms: 5_000, created_unix_ms: 1_700_000_005_000 }],
    applied_word_matches: [{
      id: "wm-1", entry: "water", original_text: "Walter", first: 18, last: 18,
      start_ms: 9_300, end_ms: 9_800, undone: false,
    }],
    queue: [
      { turn_index: 2, first: 31, last: 38, start_ms: 34_000, end_ms: 38_500, kind: "quote" },
      { turn_index: 0, first: 0, last: 16, start_ms: 0, end_ms: 8_500, kind: "marked" },
    ],
  });
  const ui = baseUi({ view: "detail", selectedJobId: detail.job_id, detail });
  await renderView(page, renderReviewHtml(sampleSnapshot(), ui), "review-body");
  for (const viewport of [{ width: 760, height: 520 }, { width: 1100, height: 740 }]) {
    await t.test(`${viewport.width}px`, async () => {
      await page.setViewportSize(viewport);
      await assertBarFits(page, ".rev-bar", {
        "go-list": null, "next-passage": /^2 to check\b/, "open-study": null, "open-theme-table": null,
        "toggle-match-aside": null, "toggle-ai": null, "toggle-help": null, "menu-more": null,
        "export-primary": /^Save as Web subtitles$/, "menu-fmt": null,
      });
    });
  }
});

test("A Copy that cannot copy says why in the quote's card, and its icons keep 3:1", async (t) => {
  const page = await desktopPage(t);
  const view = (message: string, text: string | null, jobId = "int-market-02") =>
    renderReviewHtml(
      sampleSnapshot(),
      baseUi({
        view: "detail",
        selectedJobId: "int-market-02",
        detail: sampleDetail(),
        copyRefusal: { jobId, highlightIndex: 0, message, text },
      }),
    );
  const card = page.locator(".rev-card", { has: page.locator('[data-action="copy-quote"]') });

  await page.setContent(view("Give this speaker a participant code first.", null));
  assert.equal(await card.getByRole("alert").innerText(), "Give this speaker a participant code first.");
  assert.equal(await card.getByRole("textbox", { name: /copy failure/ }).count(), 0);

  const refused = view("Windows did not accept the copy. Select the text below and press Ctrl+C.", "Kept text");
  await assertViewContrast(page, refused, "review-body", "Review copy refusal");
  assert.match(await card.getByRole("alert").innerText(), /^Windows did not accept the copy/);
  assert.equal(await card.getByRole("textbox", { name: /copy failure/ }).inputValue(), "Kept text");

  await page.setContent(view("Stale.", null, "another-interview"));
  assert.equal(await page.getByRole("alert").count(), 0);
});

test("One passage bubble shows Listen, Quote and Fix the change below; fixing swaps to word shift actions", () => {
  const bubbleHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail(), selectedTurnIndex: 1 }),
  );
  assert.match(bubbleHtml, /<span>Play<\/span><kbd>Space<\/kbd>/);
  assert.match(bubbleHtml, /<span>Locked<\/span><kbd>Enter<\/kbd>/);
  assert.match(bubbleHtml, /<span>Quoted<\/span><kbd>Q<\/kbd>/);
  assert.match(bubbleHtml, /<span>Fix<\/span>/);
  assert.match(bubbleHtml, /<span>Fix the change below<\/span>/);

  const fixHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({
      view: "detail",
      selectedJobId: "int-market-02",
      detail: sampleDetail(),
      selectedTurnIndex: 1,
      fixingBoundary: true,
    }),
  );
  assert.match(fixHtml, /Give “So” to INT/);
  assert.match(fixHtml, /Hear the change/);
  assert.match(fixHtml, /Take “how” back/);
});

test("Listening dims non-active passages and marks active turn", () => {
  const html = renderReviewHtml(
    sampleSnapshot(),
    baseUi({
      view: "detail",
      selectedJobId: "int-market-02",
      detail: sampleDetail(),
      isListening: true,
      activePlayMs: 12_000,
      activeTurnIndex: 1,
    }),
  );
  assert.match(html, /class="rev-scroll is-listening"/);
  assert.match(html, /class="rev-turn is-sel|rev-turn is-now"/);
  assert.match(html, /aria-label="Pause"/);
});

test("Ask AI sheet stays beside the page and names no AI chat", () => {
  const ask = createAskState();
  forInterview(ask, "int-market-02");
  const html = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail(), aiOpen: true, ask }),
  );
  assert.match(html, /class="glass thick rev-side ask-sheet" aria-label="Ask AI"/);
  assert.match(html, /Keep this interview on this PC/);
  assert.match(html, /Nothing from this interview has left this PC/);
  assert.doesNotMatch(html, /AI chat/);
});

test("a sheet set up for another interview is not drawn over this one", () => {
  // Intent: TALA-63, nothing of one interview is shown with another.
  const ask = createAskState();
  forInterview(ask, "int-clinic-04");
  const html = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail(), aiOpen: true, ask }),
  );
  assert.doesNotMatch(html, /ask-sheet/);
});

test("Still transcribing screen shows progress percentage and Listen while you wait", () => {
  const pendingDetail = sampleDetail({
    job_id: "int-clinic-04",
    interview_id: "INT-Clinic-04",
    has_raw_transcript: false,
    turns: [],
    highlights: [],
  });
  const html = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-clinic-04", detail: pendingDetail }),
  );
  checkControls(html);
  assert.match(html, /Transcribing, 63%/);
  assert.match(html, /Listen while you wait/);
});

test("Export arrow menu includes other formats and Notes folder; More menu holds Delete opening alert dialog with Cancel filled", () => {
  const fmtHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail(), menu: { type: "fmt" } }),
  );
  assert.match(fmtHtml, /Markdown/);
  assert.match(fmtHtml, /Notes folder/);

  const moreHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail(), menu: { type: "more" } }),
  );
  assert.match(moreHtml, /Delete interview/);

  const delHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail(), deleteDialogOpen: true }),
  );
  assert.match(delHtml, /role="alertdialog"/);
  assert.match(delHtml, /Delete INT-Market-02\?/);
  assert.match(delHtml, /This cannot be undone\./);
  assert.match(delHtml, /class="btn btn-primary" data-action="cancel-delete">Cancel<\/button>/);
  assert.match(delHtml, /class="btn btn-danger" data-action="confirm-delete">Delete<\/button>/);
});

test("Review displays display_name when renamed, offers Take back on quotes, and Rename in More menu", () => {
  const detail = sampleDetail({ display_name: "Interview 01" });
  const snap = sampleSnapshot();
  snap.jobs[0].display_name = "Interview 01";

  const listHtml = renderReviewHtml(snap, baseUi({ view: "list" }));
  assert.match(listHtml, /Interview 01/);

  const detailHtml = renderReviewHtml(
    snap,
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail, menu: { type: "more" } }),
  );
  assert.match(detailHtml, /<h1 class="rev-display">Interview 01<\/h1>/);
  assert.match(detailHtml, /data-action="remove-highlight"[^>]*>.*Take back/);
  assert.match(detailHtml, /id="rev-rename-input"/);
  assert.match(detailHtml, /value="Interview 01"/);
  assert.match(detailHtml, /data-action="rename-job"/);
});

test("Review's More and speaker menus keep their fields usable beside Save", async (t) => {
  const page = await desktopPage(t);
  const detail = sampleDetail();
  for (const [menu, field, minimum] of [
    [{ type: "more" }, "#rev-rename-input", 180],
    [{ type: "speaker", turnIndex: detail.turns[0].index }, "#rev-speaker-code-input", 90],
  ] as const) {
    const ui = baseUi({ view: "detail", selectedJobId: "int-market-02", detail, menu });
    await renderView(page, renderReviewHtml(sampleSnapshot(), ui), "review-body");
    const input = (await page.locator(field).boundingBox())!;
    const save = (await page.locator(".rev-menu-field button").boundingBox())!;
    assert.ok(input.width >= minimum, `${field} is ${input.width}px wide`);
    assert.ok(save.x >= input.x + input.width && save.y < input.y + input.height, `Save sits beside ${field}`);
    assert.ok(save.width < input.width, `Save is ${save.width}px wide beside ${field}`);
  }
});

test("Failed interview in Review waiting screen shows plain reason, says sound is safe, and offers Go on", () => {
  const snap = sampleSnapshot({
    queue: {
      estimated_minutes_left: null,
      active_job_id: null,
      active_interview_id: "Interview 02",
      paused_job_id: "int-clinic-04",
      status: "failed",
      mode: "quiet",
      done_chunks: 2,
      total_chunks: 8,
      queued_job_ids: [],
      last_error: "disk full",
      last_error_message: null,
    },
  });
  const pendingDetail = sampleDetail({
    job_id: "int-clinic-04",
    interview_id: "INT-Clinic-04",
    display_name: "Interview 02",
    has_raw_transcript: false,
    turns: [],
    highlights: [],
  });
  const html = renderReviewHtml(
    snap,
    baseUi({ view: "detail", selectedJobId: "int-clinic-04", detail: pendingDetail }),
  );
  checkControls(html);
  assert.match(html, /disk space/);
  assert.match(html, /recording is safe/);
  assert.match(html, /Go on/);
});

// Intent, DESIGN.md: a transcription stopped for a missing file offers the page
// that adds it as its one next step, and Go on once the file is ready.
test("Review offers the speech file page, not a retry, until the file is added", () => {
  const snapshot = (ready: boolean) =>
    sampleSnapshot({
      selected_speech_ready: ready,
      queue: {
        estimated_minutes_left: null,
        active_job_id: null,
        active_interview_id: "Interview 02",
        paused_job_id: "int-clinic-04",
        status: "failed",
        mode: "quiet",
        done_chunks: 0,
        total_chunks: 8,
        queued_job_ids: [],
        last_error: "Model Small is not installed.",
        last_error_message: null,
      },
    });
  const detail = sampleDetail({ job_id: "int-clinic-04", has_raw_transcript: false, turns: [], highlights: [] });
  const ui = () => baseUi({ view: "detail", selectedJobId: "int-clinic-04", detail });
  const withMenu = () => ({ ...ui(), menu: { type: "more" as const } });

  for (const html of [renderReviewHtml(snapshot(false), ui()), renderReviewHtml(snapshot(false), withMenu())]) {
    assert.match(html, /data-action="open-speech-page" data-page="speech-files"/);
    assert.doesNotMatch(html, /data-action="transcribe-job"/);
  }
  const repaired = renderReviewHtml(snapshot(true), ui());
  assert.match(repaired, /data-action="transcribe-job">Go on</);
  assert.doesNotMatch(repaired, /open-speech-page/);
});

test("No interviews state shows Record, Bring in audio, and Practice first", () => {
  const emptySnap = sampleSnapshot();
  emptySnap.jobs = [];
  const html = renderReviewHtml(emptySnap, baseUi({ view: "list" }));
  assert.match(html, /None on this PC yet/);
  assert.match(html, /Record an interview/);
  assert.match(html, /Bring in audio/);
  assert.match(html, /Practice first/);
  assert.match(html, /data-action="open-practice"/);
});

test("Practice interview shows practice notice, no export controls, and Help sheet works", () => {
  const practiceDetail = sampleDetail({
    job_id: "__talaris_practice__",
    interview_id: "P00",
    display_name: "Practice interview",
    duration_ms: 118_000,
  });
  const html = renderReviewHtml(
    sampleSnapshot(),
    baseUi({
      view: "detail",
      selectedJobId: "__talaris_practice__",
      detail: practiceDetail,
      isPractice: true,
    }),
  );
  assert.match(html, /Two minutes, only for practice\. It never enters your table\./);
  assert.doesNotMatch(html, /data-action="export-primary"/);
  assert.doesNotMatch(html, /data-action="open-delete"/);

  const helpHtml = renderReviewHtml(sampleSnapshot(), baseUi({ view: "list", helpOpen: true }));
  assert.match(helpHtml, /aria-label="Help"/);
  assert.match(helpHtml, /Your next step/);
  assert.match(helpHtml, /Keys while checking/);
  assert.match(helpHtml, /Where things are/);
  assert.match(helpHtml, /Practice again/);
  assert.match(helpHtml, /Show the tips again/);
  // The user's ask: Help links to the live Privacy and Support pages.
  assert.match(helpHtml, /data-action="open-web-page" data-page="privacy"/);
  assert.match(helpHtml, /data-action="open-web-page" data-page="support"/);
});

test("api.restoreHighlight invokes Tauri with the full quote metadata payload", async () => {
  const saved = {
    index: 2,
    first: 4,
    last: 8,
    checked: true,
    id: "q-42",
    labels: ["Privacy", "Policy"],
    note: "keep this note",
    heard: true,
    hidden: [5, 7],
    text: "She met Maria at Clinic.",
    speaker: "Participant",
    participant_code: "P01",
    time_range: "0:04–0:08",
  };
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        calls.push({ cmd, args });
        return sampleDetail();
      },
    },
  };
  try {
    const { api } = await import("../src/api.ts");
    await api.restoreHighlight(
      "job-1",
      saved.index,
      saved.first,
      saved.last,
      saved.checked,
      highlightRestoreMeta(saved),
    );
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "restore_highlight");
  assert.deepEqual(calls[0].args, {
    jobId: "job-1",
    index: 2,
    first: 4,
    last: 8,
    checked: true,
    id: "q-42",
    labels: ["Privacy", "Policy"],
    note: "keep this note",
    heard: true,
    hidden: [5, 7],
  });
});

// Intent: TALA-27 soft speaker guessing shows ? marks on doubtful turns and
// offers Hear voice / Swap the voices on the Who is speaking screen, while
// falling back silently to asking when speakers were not guessed.
test("doubtful speaker code shows ? mark when unlocked and hides it when locked", () => {
  const detail = sampleDetail({ highlights: [] });
  detail.turns[1].speaker_unsure = true;
  detail.turns[1].speaker_guessed = true;
  const unlockedHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail, selectedTurnIndex: 1 }),
  );
  assert.match(unlockedHtml, />P01\?</);
  assert.match(unlockedHtml, /Speaker not certain/);

  // Mark the quote overlapping turn 1 as locked; ? should disappear.
  detail.highlights = [
    {
      id: "q-1", labels: [], note: "", heard: false, hidden: [],
      index: 0,
      first: detail.turns[1].first_word,
      last: detail.turns[1].last_word,
      checked: true,
      text: detail.turns[1].text,
      speaker: detail.turns[1].speaker,
      participant_code: detail.turns[1].participant_code,
      time_range: "0:04–0:10",
    },
  ];
  const lockedHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail, selectedTurnIndex: 1 }),
  );
  assert.doesNotMatch(lockedHtml, />P01\?</);
  assert.doesNotMatch(lockedHtml, /speaker not certain/i);
});

test("Who is speaking screen shows guessed voices with Hear and Swap, and falls back without error", () => {
  const guessedDetail = sampleDetail({
    display_name: "Interview 02",
    speakers: ["Interviewer", "Participant 1"],
    participant_codes: { Interviewer: "INT", "Participant 1": "P02" },
    speakers_guessed: true,
    speaker_samples: {
      Interviewer: { start_ms: 0, end_ms: 2500, text: "What made transcribing hard?" },
      "Participant 1": { start_ms: 3000, end_ms: 6000, text: "Campus Wi-Fi kept dropping…" },
    },
  });
  const guessedHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: guessedDetail, whoOpen: true }),
  );
  assert.match(guessedHtml, /Who is in Interview 02\?/);
  assert.match(guessedHtml, /Talaris heard two voices\. Check them once\./);
  assert.match(guessedHtml, /aria-label="Hear voice 1"/);
  assert.match(guessedHtml, /aria-label="Hear voice 2"/);
  assert.match(guessedHtml, /class="who-badge">INT</);
  assert.match(guessedHtml, /Swap the voices/);
  assert.match(guessedHtml, /Start checking/);
  assert.match(guessedHtml, /Codes go into the table and every saved file\./);

  const fallbackDetail = sampleDetail({
    display_name: "Interview 02",
    speakers: ["Interviewer", "Participant 1"],
    participant_codes: { Interviewer: "INT", "Participant 1": "P02" },
    speakers_guessed: false,
  });
  const fallbackHtml = renderReviewHtml(
    sampleSnapshot(),
    baseUi({ view: "detail", selectedJobId: "int-market-02", detail: fallbackDetail, whoOpen: true }),
  );
  assert.match(fallbackHtml, /Give each person a code\. You confirm who spoke each time you lock a quote\./);
  assert.doesNotMatch(fallbackHtml, /Swap the voices/);
  assert.doesNotMatch(fallbackHtml, /error|failed/i);
});

// Intent: TALA-58, a person picks the words of a name in a quote to hide or show.
test("Hide a name turns the quote's words into buttons, and only while it is on", () => {
  const words = ["The", "water", "[name]", "knows"].map((text, i) => ({
    index: 17 + i,
    text,
    start_ms: 9_000 + i * 500,
    end_ms: 9_400 + i * 500,
    speaker: "Participant 1",
    p: 0.9,
    hidden: text === "[name]",
    unclear: false,
    fixed: false,
    swapped_by_talaris: false,
  }));
  const detail = sampleDetail({ words });
  const render = (overrides: Partial<ReviewUiState>) =>
    renderReviewHtml(
      sampleSnapshot(),
      baseUi({ view: "detail", selectedJobId: "int-market-02", detail, selectedTurnIndex: 1, ...overrides }),
    );

  const off = render({});
  assert.match(off, /data-action="toggle-hiding" data-turn-index="1" aria-pressed="false"/);
  assert.doesNotMatch(off, /toggle-hidden-word/);

  const on = render({ hidingTurn: 1 });
  assert.match(on, /data-action="toggle-hidden-word" data-word-index="18"[^>]*data-highlight-index="0" aria-pressed="false">water</);
  assert.match(on, /data-word-index="19"[^>]*aria-pressed="true">\[name\]</);
  assert.match(on, /Press a word to hide it in saved files and clips/);
  // The words are buttons, so their line stops being one.
  assert.match(on, /role="group" aria-label="Words to hide" data-turn-index="1"/);

  assert.doesNotMatch(render({ hidingTurn: 1, isPractice: true }), /toggle-hiding/);
});

/** Intent: the approved Study cues plan adds one quiet control beside the key
 * moments and on the selected passage, keeps it out of Practice, and keeps one
 * filled button while it is open. */
test("Study cues opens from the transcript and takes the filled button", () => {
  const ui = baseUi({ view: "detail", selectedJobId: "int-market-02", detail: sampleDetail(), selectedTurnIndex: 1 });
  const html = renderReviewHtml(sampleSnapshot(), ui);
  assert.equal(html.match(/data-action="open-study"/g)?.length, 2);
  assert.match(html, /class="btn btn-primary" data-action="export-primary"/);

  const practice = renderReviewHtml(sampleSnapshot(), { ...ui, isPractice: true });
  assert.doesNotMatch(practice, /data-action="open-study"/);

  const open = renderReviewHtml(sampleSnapshot(), {
    ...ui,
    studyData: { times_stamp: "times-1", stamp: "cues-1", contexts: [], times_text: "", cues: [], text: "", error: null },
    study: {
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
    },
  });
  assert.match(open, /class="btn" data-action="export-primary"/);
  assert.equal(open.match(/class="rev-turn[ "]/g)?.length, 1);
});

/** Intent: one filled action at a time. A retry never competes with the times
 * preview, and is gone once the text is there. */
test("a paused interview with marks keeps the retry quiet beside Preview times", () => {
  const detail = sampleDetail({ has_raw_transcript: false, turns: [], highlights: [] });
  const ui = baseUi({
    view: "detail",
    selectedJobId: detail.job_id,
    detail,
    studyData: {
      times_stamp: "times-1", stamp: "cues-1",
      contexts: [{ past_sound: false, mark_ms: 30_000, start_ms: 20_000, end_ms: 35_000 }],
      times_text: "",
      cues: [],
      text: "",
      error: null,
    },
  });
  const snapshot = sampleSnapshot();
  const paused = snapshot.jobs.map((j) => ({ ...j, has_raw_transcript: false, paused: true, transcribing: false, queued: false }));

  const waiting = renderReviewHtml({ ...snapshot, jobs: paused }, ui);
  assert.match(waiting, /class="btn rev-single-primary" data-action="transcribe-job"/);

  const arrived = paused.map((j) => ({ ...j, has_raw_transcript: true }));
  assert.doesNotMatch(renderReviewHtml({ ...snapshot, jobs: arrived }, ui), /data-action="transcribe-job"/);
});

/** Ask AI's sheet, set up for `jobId` with one hidden word, beside the Study cues preview. */
function previewBesideAsk(jobId: string): ReviewUiState {
  const detail = sampleDetail();
  return baseUi({
    view: "detail",
    selectedJobId: detail.job_id,
    detail,
    aiOpen: true,
    ask: { ...createAskState(), jobId, hidden: ["Aling Rosa"], screen: "share", scope: "picked" },
    studyHidden: new Map([
      [detail.job_id, ["Barangay Uno"]],
      ["another-interview", ["Mang Ben"]],
    ]),
    studyData: { times_stamp: "times-1", stamp: "cues-1", contexts: [], times_text: "", cues: [], text: "", error: null },
    study: {
      mode: "preview",
      shown: "",
      stamp: "",
      copyFailed: null,
      textReady: false,
      highlightId: null,
      back: { selectedTurnIndex: null, selectedWordRange: null, showMarkedOnly: false, scrollTop: 0, playMs: 0 },
    },
  });
}

/** Intent: words hidden from AI are masked in the Study cues copy of the same
 * interview, while a Study cues word never changes what Ask AI shares. */
test("Study cues masks Ask AI's hidden words without listing them as its own", () => {
  const jobId = sampleDetail().job_id;
  const ui = previewBesideAsk(jobId);

  assert.deepEqual(studyRedactions(ui, jobId), ["Aling Rosa", "Barangay Uno"]);
  assert.deepEqual(studyRedactions(previewBesideAsk("another-interview"), jobId), ["Barangay Uno"]);
  assert.deepEqual(ui.ask.hidden, ["Aling Rosa"]);
  // Ask AI moving to another interview neither unhides the word here nor shows it there.
  forInterview(ui.ask, "another-interview");
  assert.deepEqual(studyRedactions(ui, jobId), ["Aling Rosa", "Barangay Uno"]);
  assert.deepEqual(studyRedactions(ui, "another-interview"), ["Mang Ben"]);
  assert.deepEqual(ui.ask.hidden, []);
  forInterview(ui.ask, jobId);
  assert.deepEqual(ui.ask.hidden, ["Aling Rosa"]);
  assert.deepEqual(studyRedactions(ui, jobId), ["Aling Rosa", "Barangay Uno"]);
  // Only the preview: the sheet beside it offers to unhide its own word.
  const preview = renderReviewHtml(sampleSnapshot(), { ...ui, aiOpen: false });
  assert.match(preview, /aria-label="Stop hiding Barangay Uno"/);
  assert.doesNotMatch(preview, /Stop hiding (Aling Rosa|Mang Ben)/);
});

test("an interview's row and the Ask AI button say what is waiting on it", () => {
  // Intent: TALA-81, "Show status in place per DESIGN.md": the row and the
  // button say it, with no separate queue.
  const snapshot = sampleSnapshot();
  const marked = (ask: AskMark) => ({
    ...snapshot,
    jobs: snapshot.jobs.map((j) => (j.job_id === sampleDetail().job_id ? { ...j, ask } : j)),
  });
  const list = (ask: AskMark) => renderReviewHtml(marked(ask), baseUi({ view: "list" }));
  assert.match(list({ app: "ChatGPT", state: "asking" }), />Asking ChatGPT</);
  assert.match(list({ app: "ChatGPT", state: "ready", count: 3 }), />3 findings ready</);
  assert.match(list({ app: "ChatGPT", state: "failed" }), />ChatGPT did not answer</);

  const detail = sampleDetail();
  const bar = (aiOpen: boolean) =>
    renderReviewHtml(
      marked({ app: "ChatGPT", state: "ready", count: 3 }),
      baseUi({ view: "detail", selectedJobId: detail.job_id, detail, aiOpen }),
    );
  assert.match(bar(false), /data-action="toggle-ai" aria-label="3 findings ready"/);
  // What it says is longer than "Ask AI", which the bar makes room for.
  assert.match(bar(false), /aria-label="3 findings ready"[^>]* data-mark/);
  assert.doesNotMatch(bar(true), /data-mark/);
  assert.match(bar(true), /data-action="toggle-ai" aria-label="Ask AI"/);
});
