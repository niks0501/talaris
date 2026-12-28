import { assertBarFits, assertGlassLayers, assertViewContrast, desktopPage, renderView } from "./rendered-page.ts";
import { checkControls } from "./design-controls.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";
import { api } from "../src/api.ts";
import { clampCornerRadius, placeMenu } from "../src/panel-geometry.ts";
import {
  type PanelUiState,
  classifyMicTest,
  describeSpeechFileError,
  importedMessage,
  revealSpeechFileError,
  sameControl,
  describeTranscriptionError,
  formatMeasuredDuration,
  listeningSummaryText,
  nextPartName,
  noticesAfter,
  parseStoppedPart,
  problemHeading,
  renderPanelHtml,
  suggestedListeningChoice,
} from "../src/panel-view.ts";
import { NO_PROTECTION, createProtectionUi } from "../src/protection-view.ts";
import type { AppSnapshotDto } from "../src/types.ts";

function makeSnapshot(overrides: Partial<AppSnapshotDto> = {}): AppSnapshotDto {
  return {
    settings: {
      wake_shortcut: "Ctrl+Shift+Space",
      mark_shortcut: "Ctrl+Shift+M",
      mode: "quiet",
      whisper_cli_path: "C:\\tools\\whisper-cli.exe",
      model_name: "Small",
      language: "auto",
      notes_folder: "C:\\Users\\test\\Notes",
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
        job_id: "job-1",
        interview_id: "INT-Market-02",
        recording_status: "finished",
        duration_ms: 134_000,
        has_audio: true,
        has_raw_transcript: true,
        mark_count: 2,
        highlight_count: 2,
        checked_highlight_count: 1,
        last_export_format: "docx",
        queued: false,
        transcribing: false,
        paused: false,
        chunks_done: 0,
        chunks_total: 0,
      },
    ],
    jobs_root: "C:\\Users\\test\\Talaris\\jobs",
    models_root: "C:\\Users\\test\\Talaris\\models",
    jobs_root_sync_warning: null,
    last_error: null,
    fast_file_added: true,
    accurate_file_added: true,
    selected_model: "Small",
    selected_speech_ready: true,
    ...overrides,
  };
}

function makeUi(overrides: Partial<PanelUiState> = {}): PanelUiState {
  return {
    tab: "rec",
    sub: [],
    selectedJobId: "job-1",
    selectedDetail: {
      job_id: "job-1",
      interview_id: "INT-Market-02",
      duration_ms: 134_000,
      has_audio: true,
      has_raw_transcript: true,
      marks: [{ offset_ms: 39_000, created_unix_ms: 1 }],
      turns: [],
      highlights: [
        {
          index: 0,
          first: 1,
          last: 10,
          checked: true,
          text: "The water reached our knees by six in the morning.",
          speaker: "1",
          participant_code: "P01",
          time_range: "0:09–0:18",
        },
      ],
      participant_codes: { "1": "P01" },
      speakers: ["1"],
      last_export_format: "docx",
    },
    copyFailedMessage: null,
    copyFailedText: "",
    pendingCopyQuoteIndex: null,
    models: [
      {
        name: "Small",
        file: "ggml-small.bin",
        size: 488 * 1024 * 1024,
        sha256: "abc",
        installed: true,
        installed_path: "C:\\models\\ggml-small.bin",
      },
      {
        name: "Base",
        file: "ggml-base.bin",
        size: 148 * 1024 * 1024,
        sha256: "def",
        installed: false,
        installed_path: null,
      },
    ],
    modelsLoaded: true,
    firstRunDismissed: false,
    micTested: false,
    micTestMessage: null,
    dropping: false,
    menu: null,
    toast: null,
    problemMessage: null,
    savedDismissed: false,
    capturingShortcut: null,
    shortcutError: null,
    recordTransitionInFlight: false,
    ...overrides,
  };
}

function countPrimaryButtons(html: string): number {
  // A split button counts as one primary control even though its chevron shares the fill.
  const withoutSplitChevron = html.replace(/<button class="btn btn-primary" data-action="menu-fmt"[\s\S]*?<\/button>/g, "");
  return (withoutSplitChevron.match(/btn-primary/g) ?? []).length;
}

test("recording collapses the panel into one capsule with timer, 17-bar level, Mark, and Stop", () => {
  const html = renderPanelHtml(
    makeSnapshot({
      recording: {
        active: true,
        job_id: "job-1",
        interview_id: "INT-Market-02",
        duration_ms: 754_000,
        input_level: 0.6,
        saved_banner: null,
        problem: null,
      },
    }),
    makeUi(),
  );
  checkControls(html);
  assert.match(html, /data-glass-piece="recording-island"/);
  assert.match(html, /12:34/);
  assert.equal((html.match(/<i><\/i>/g) ?? []).length, 18); // 17 level bars + 1 stop square
  assert.match(html, /data-action="mark-moment"/);
  assert.match(html, /data-action="stop-record"/);
  assert.doesNotMatch(html, /data-glass-piece="dock-tabs"/);
});

// 6ff5d05: Windows text scaling left the hour clock running under Mark at this CSS size.
test("recording island fits the hour clock, Mark and Stop at 339px", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 339, height: 565 });
  const snapshot = makeSnapshot();
  snapshot.recording = {
    ...snapshot.recording, active: true, job_id: "job-2", interview_id: "INT-Market-03", duration_ms: 3_754_000,
  };
  await renderView(page, renderPanelHtml(snapshot, makeUi()), "panel-body");
  await assertBarFits(page, ".island", { timer: /^1:02:34$/, "mark-moment": null, "stop-record": null });
});

test("a recording that stops keeping sound says so and offers to stop and save", () => {
  const recording = {
    active: true,
    job_id: "job-1",
    interview_id: "INT-Market-02",
    duration_ms: 15_000,
    input_level: 0,
    saved_banner: null,
  };
  const render = (problem: "microphone_lost" | "not_saved") =>
    renderPanelHtml(makeSnapshot({ recording: { ...recording, problem } }), makeUi({ problemMessage: "Mark failed" }));

  const lost = render("microphone_lost");
  assert.match(lost, /role="alert"/);
  assert.match(lost, /The microphone stopped at 0:15/);
  assert.match(lost, /class="btn btn-sm btn-primary" data-action="stop-record">Stop and save</);
  assert.match(lost, /class="glass island is-stopped"/);
  assert.match(lost, /<button class="btn mark" disabled/);
  assert.doesNotMatch(lost, /data-action="start-record"/);
  assert.equal(countPrimaryButtons(lost), 1);

  const unsaved = render("not_saved");
  assert.match(unsaved, /Saving stopped at 0:15/);
  assert.match(unsaved, /free space/);
});

test("a missing microphone is said once as the heading, then what to do", () => {
  const exact = "No microphone was found. Plug one in, then try again.";
  const html = renderPanelHtml(
    makeSnapshot({
      recording: {
        active: false,
        job_id: null,
        interview_id: null,
        duration_ms: 0,
        input_level: 0,
        saved_banner: null,
        problem: null,
      },
    }),
    makeUi({ problemMessage: exact }),
  );
  assert.match(html, /No microphone was found/);
  assert.match(html, /<p class="notice-copy">Plug one in, then try again\.<\/p>/);
  assert.equal(countPrimaryButtons(html), 1);
});

// Intent: the microphone is checked before any speech file exists, and the
// installers that carry no speech file say what is added next.
test("first open with no speech file still tests the microphone", () => {
  const html = renderPanelHtml(
    makeSnapshot({ jobs: [], fast_file_added: false, accurate_file_added: false, selected_speech_ready: false }),
    makeUi({
      models: [
        {
          name: "Small",
          file: "ggml-small.bin",
          size: 488 * 1024 * 1024,
          sha256: "abc",
          installed: false,
          installed_path: null,
        },
      ],
    }),
    { light: "/light.svg", dark: "/dark.svg" },
  );
  assert.match(html, /Welcome to Talaris/);
  assert.match(html, /welcome-logo-light/);
  assert.match(html, /welcome-logo-dark/);
  assert.match(html, /Add it after the microphone check/);
  assert.match(html, /data-action="first-run-mic">Test<\/button>/);
  assert.doesNotMatch(html, /Choose file/);
  assert.equal(countPrimaryButtons(html), 1);
});

// Intent: setup after the microphone, and the same page in Settings, shows each
// missing file's cost and capability, opens the browser only on request, and
// lets the person add a file or leave it for later.
test("Speech files offers each missing file, Add file and Later, on first open and in Settings", () => {
  const none = makeSnapshot({ jobs: [], fast_file_added: false, accurate_file_added: false });
  none.settings.mic_setup_done = true;
  const first = renderPanelHtml(none, makeUi());
  assert.match(first, /<h1>Speech files<\/h1>/);
  assert.match(first, /Recording works without one/);
  assert.match(first, /488 MB · Not added/);
  assert.match(first, /574 MB · Not added/);
  assert.match(first, /data-action="open-web-page" data-page="fast-speech-file"/);
  assert.match(first, /data-action="open-web-page" data-page="accurate-speech-file"/);
  assert.match(first, /data-action="import-model">Add file</);
  assert.match(first, /data-action="skip-speech-files">Later</);
  assert.equal(countPrimaryButtons(first), 1);

  const settings = renderPanelHtml(none, makeUi({ tab: "set", sub: ["speech-files"] }));
  assert.match(settings, /data-action="import-model">Add file</);
  assert.doesNotMatch(settings, /skip-speech-files/);
  assert.match(renderPanelHtml(none, makeUi({ tab: "set" })), /data-action="go-speech-files"[^]*Not added/);

  const fastOnly = renderPanelHtml(
    makeSnapshot({
      accurate_file_added: false,
      damaged_model_files: ["ggml-large-v3-turbo-q5_0.bin"],
    }),
    makeUi({ tab: "set", sub: ["speech-files"] }),
  );
  assert.match(fastOnly, /488 MB · Added/);
  assert.match(fastOnly, /574 MB · Damaged, add it again/);
  assert.doesNotMatch(fastOnly, /data-page="fast-speech-file"/);

  const both = renderPanelHtml(makeSnapshot(), makeUi({ tab: "set", sub: ["speech-files"] }));
  assert.match(both, /data-action="close-speech-files">Done</);
  assert.doesNotMatch(both, /open-web-page/);

  // Later is final: the page does not come back as a setup step.
  none.settings.speech_files_setup_done = true;
  assert.doesNotMatch(renderPanelHtml(none, makeUi()), /<h1>Speech files<\/h1>/);
});

// Intent: a way whose speech file is missing is said so, not offered as ready.
test("Listening sends a way with no speech file to Speech files and never suggests it", () => {
  const snap = makeSnapshot({ accurate_file_added: false });
  snap.settings.measured_fast_seconds_per_hour = 600;
  snap.settings.measured_accurate_seconds_per_hour = 1800;
  const html = renderPanelHtml(snap, makeUi({ tab: "set", sub: ["listening"] }));
  assert.match(html, /data-action="go-speech-files">\s*<b>More accurate<\/b>\s*<span class="listen-way-min">Not added/);
  assert.doesNotMatch(html, /data-choice="accurate"/);
  assert.doesNotMatch(html, /Suggested for this PC/);
  // No second listen is promised without the file that does it.
  assert.doesNotMatch(html, /listens again/);
});

const MISSING_FAST = {
  active_job_id: null,
  active_interview_id: "Interview 02",
  paused_job_id: "job-1",
  status: "failed" as const,
  mode: "quiet" as const,
  done_chunks: 0,
  total_chunks: 4,
  queued_job_ids: [],
  last_error: "Model Small is not installed.",
  last_error_message: null,
};

// Intent, from the approved plan: with only the other file added, say which
// file the next interview needs and offer the added one, never swap it in.
test("Record and Speech files name the selected file that is missing and offer the added one", () => {
  const onlyAccurate = makeSnapshot({ fast_file_added: false, selected_speech_ready: false });
  const record = renderPanelHtml(onlyAccurate, makeUi());
  assert.match(record, /The Fast speech file is not added/);
  const page = renderPanelHtml(onlyAccurate, makeUi({ tab: "set", sub: ["speech-files"] }));
  assert.match(page, /set to Fast, whose file is not added/);
  assert.match(page, /class="btn btn-sm" data-action="use-speech-way" data-choice="accurate">Use More accurate</);
  assert.equal(countPrimaryButtons(page), 1);

  const custom = makeSnapshot({ selected_model: "Base", selected_speech_ready: false });
  assert.match(renderPanelHtml(custom, makeUi()), /The Base speech model is not added[^]*data-action="go-models"/);
});

// Intent: the files are read before use, and are not called missing meanwhile.
test("nothing is called missing while the speech files are still being read", () => {
  const reading = makeSnapshot({
    jobs: [],
    fast_file_added: false,
    accurate_file_added: false,
    selected_speech_ready: false,
    speech_files_checking: true,
  });
  reading.settings.mic_setup_done = true;
  reading.settings.my_words_setup_done = true;
  assert.doesNotMatch(renderPanelHtml(reading, makeUi()), /<h1>Speech files<\/h1>|No speech file yet/);
  const page = renderPanelHtml(reading, makeUi({ tab: "set", sub: ["speech-files"] }));
  assert.match(page, /488 MB · Checking/);
  assert.doesNotMatch(page, /Not added|open-web-page/);
});

// Intent: a transcription stopped for a missing file has one next step, the
// page that adds it, and offers Go on once the file is ready. DESIGN.md: one
// filled button.
test("a missing speech file leads to the page that adds it, then to Go on", () => {
  const missing = makeSnapshot({ queue: MISSING_FAST, fast_file_added: false, selected_speech_ready: false });
  for (const ui of [makeUi(), makeUi({ tab: "list" })]) {
    const html = renderPanelHtml(missing, ui);
    assert.match(html, /The Fast speech file is missing/);
    assert.match(html, /data-action="go-speech-files">Speech files</);
    assert.doesNotMatch(html, /data-action="queue-resume"/);
    assert.equal(countPrimaryButtons(html), 1);
  }
  const onPage = renderPanelHtml(missing, makeUi({ tab: "set", sub: ["speech-files"] }));
  assert.doesNotMatch(onPage, /data-action="queue-resume"/);
  assert.equal(countPrimaryButtons(onPage), 1);

  const repaired = makeSnapshot({ queue: MISSING_FAST });
  const list = renderPanelHtml(repaired, makeUi({ tab: "list" }));
  assert.match(list, /The speech file is ready/);
  assert.doesNotMatch(list, /is missing/);
  assert.match(list, /data-action="queue-resume">Go on</);
  const added = renderPanelHtml(repaired, makeUi({ tab: "set", sub: ["speech-files"] }));
  assert.match(added, /data-action="queue-resume">Go on</);
  assert.equal(countPrimaryButtons(added), 1);
});

// Intent: when memory, not the person, chose Fast and Fast is not added, the
// failure says how to go on instead of calling everything ready.
test("a transcription short of memory for More accurate says so until Fast is added", () => {
  const queue = { ...MISSING_FAST, last_error: "Not enough free memory for More accurate. Model Small is not installed." };
  const short = makeSnapshot({ queue, fast_file_added: false, selected_model: "Large v3 Turbo" });
  const html = renderPanelHtml(short, makeUi({ tab: "list" }));
  assert.match(html, /Not enough memory for More accurate/);
  assert.match(html, /Close other apps and go on, or add Fast under Speech files/);
  assert.doesNotMatch(html, /speech file is ready/);
  assert.match(html, /data-action="queue-resume">Go on</);

  // A Fast file that fails its check is no better than one never added.
  const damaged = makeSnapshot({
    queue: { ...queue, last_error: "Not enough free memory for More accurate. Model Small did not pass verification." },
    fast_file_added: false,
    selected_model: "Large v3 Turbo",
  });
  const retry = renderPanelHtml(damaged, makeUi({ tab: "list" }));
  assert.match(retry, /Fast speech file is not added or is damaged/);
  assert.doesNotMatch(retry, /speech file is ready/);

  const added = renderPanelHtml(makeSnapshot({ queue, selected_model: "Large v3 Turbo" }), makeUi({ tab: "list" }));
  assert.match(added, /The speech file is ready/);
});

// Intent, DESIGN.md: a file still being read is not asked for again.
test("Speech model shows Checking, not Add file, for a speech file still being read", () => {
  const models = ["Small", "Base"].map((name) => ({
    name,
    file: "",
    size: 1,
    sha256: "",
    installed: false,
    installed_path: null,
  }));
  const ui = () => makeUi({ tab: "set", sub: ["models"], modelsLoaded: true, models });
  const reading = renderPanelHtml(makeSnapshot({ speech_files_checking: true }), ui());
  assert.equal(reading.match(/data-action="import-model"/g)?.length, 1);
  assert.match(reading, /Checking/);
  assert.equal(renderPanelHtml(makeSnapshot(), ui()).match(/data-action="import-model"/g)?.length, 2);
});

// Intent, DESIGN.md: while the files are being read nothing is called missing.
test("Listening and Speech files ask for no file while Talaris is still reading them", () => {
  const reading = makeSnapshot({ speech_files_checking: true, fast_file_added: false, accurate_file_added: false });
  for (const sub of ["listening", "speech-files"] as const) {
    const html = renderPanelHtml(reading, makeUi({ tab: "set", sub: [sub] }));
    assert.match(html, /Checking/);
    assert.doesNotMatch(html, /missing speech file|Add More accurate|Download opens/);
  }
});

// Intent: the Speech files row only reports the two files its page can repair.
test("a damaged custom model does not send anyone to Speech files", () => {
  const row = (file: string) =>
    renderPanelHtml(makeSnapshot({ damaged_model_files: [file] }), makeUi({ tab: "set" }));
  assert.doesNotMatch(row("ggml-base.bin"), /Check a file/);
  assert.match(row("ggml-small.bin"), /Check a file/);
});

// Intent: a redraw keeps the keyboard on the same download, so Enter cannot
// fetch the other file.
test("focus returns to the same Download after Speech files redraws", async (t) => {
  const page = await desktopPage(t);
  const none = makeSnapshot({ fast_file_added: false, accurate_file_added: false, selected_speech_ready: false });
  await renderView(page, renderPanelHtml(none, makeUi({ tab: "set", sub: ["speech-files"] })), "panel-body");
  const downloads = page.locator('[data-action="open-web-page"]');
  const second = await downloads.nth(1).evaluate((el) => ({ ...(el as HTMLElement).dataset }));
  assert.equal(
    await page.locator(sameControl(second)).first().getAttribute("aria-label"),
    "Download the More accurate file in your browser",
  );
});

// Intent: the person's ask for a setup that offers Add file and Later: both are in
// sight on first open, at the panel size a Windows PC at 110% scaling gives.
test("Add file and Later stay in sight while the speech files page scrolls", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 339, height: 565 });
  const none = makeSnapshot({ jobs: [], fast_file_added: false, accurate_file_added: false, selected_speech_ready: false });
  none.settings.mic_setup_done = true;
  await renderView(page, renderPanelHtml(none, makeUi()), "panel-body");
  await assertBarFits(page, ".sheet-footer", { "skip-speech-files": /^Later$/, "import-model": /^Add file$/ });
});

// Intent: a refused file says what happened where the person can see it.
test("a refused speech file's reason is brought into sight", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 339, height: 565 });
  const none = makeSnapshot({ jobs: [], fast_file_added: false, accurate_file_added: false, selected_speech_ready: false });
  const refused = describeSpeechFileError("small.bin is not a multilingual model, or it is incomplete");
  await renderView(page, renderPanelHtml(none, makeUi({ tab: "set", sub: ["speech-files"], speechFileError: refused })), "panel-body");
  await page.evaluate(revealSpeechFileError);
  assert.equal(await page.locator('.sheet-inner [role="alert"]').evaluate((alert) => {
    const inner = alert.closest(".sheet-inner")!.getBoundingClientRect();
    const box = alert.getBoundingClientRect();
    return box.top >= inner.top && box.bottom <= inner.bottom;
  }), true);
});

// Intent: an import claims to be transcribing only when the work can start.
test("an import says it is transcribing only when its work can start", () => {
  const said = (more: Parameters<typeof makeSnapshot>[0], status = "idle") => {
    const snapshot = makeSnapshot(more);
    return importedMessage({ ...snapshot, queue: { ...snapshot.queue, status } } as typeof snapshot);
  };
  assert.equal(said({ selected_speech_ready: true }), "Imported. Transcribing now");
  assert.equal(said({ selected_speech_ready: false }), "Imported");
  assert.equal(said({ selected_speech_ready: false, speech_files_checking: true }), "Imported");
  assert.equal(said({ selected_speech_ready: true }, "failed"), "Imported");
  assert.equal(said({ selected_speech_ready: true }, "paused"), "Imported");
});

// Intent: recording before setup stays possible and says what is missing.
test("Record with no speech file records and links to Speech files", () => {
  const none = makeSnapshot({
    fast_file_added: false,
    accurate_file_added: false,
    selected_speech_ready: false,
  });
  const html = renderPanelHtml(none, makeUi({ modelsLoaded: true, models: [] }));
  assert.match(html, /data-action="start-record"/);
  assert.match(html, /Recordings are kept/);
  assert.match(html, /data-action="go-speech-files"/);
  assert.doesNotMatch(renderPanelHtml(makeSnapshot(), makeUi({ modelsLoaded: true })), /Recordings are kept/);
});

// Intent: a refused file says what happened and what to do, in plain words.
test("a refused speech file is explained without the path or system code", () => {
  const cut = describeSpeechFileError(
    "C:\\Users\\mara\\Downloads\\ggml-small.bin is not a multilingual Whisper Tiny, Base, Small, Large v3 Turbo or Medium model, or it is incomplete",
  );
  assert.match(cut, /did not finish downloading\. Nothing changed/);
  const full = describeSpeechFileError("C:\\x\\ggml-small.bin: There is not enough space on the disk. (os error 112)");
  assert.match(full, /not enough free space/);
  for (const words of [cut, full, describeSpeechFileError("C:\\x: Access is denied. (os error 5)")]) {
    assert.doesNotMatch(words, /C:|os error/);
  }
});

test("all panel pages keep at most one filled button and report glass pieces", async (t) => {
  const page = await desktopPage(t);
  const noFiles = makeSnapshot({
    fast_file_added: false,
    accurate_file_added: false,
    selected_speech_ready: false,
  });
  const cases: [string, AppSnapshotDto, PanelUiState][] = [
    ["ready", makeSnapshot(), makeUi({ tab: "rec" })],
    ["speech files", noFiles, makeUi({ tab: "set", sub: ["speech-files"], speechFileError: "Talaris could not add that file." })],
    ["record with no speech file", noFiles, makeUi({ modelsLoaded: true, models: [] })],
    ["listening with a file missing", noFiles, makeUi({ tab: "set", sub: ["listening"] })],
    [
      "saved",
      makeSnapshot({
        recording: {
          active: false,
          job_id: null,
          interview_id: null,
          duration_ms: 0,
          input_level: 0,
          saved_banner: "Saved",
          problem: null,
        },
      }),
      makeUi({ tab: "rec" }),
    ],
    [
      "working",
      makeSnapshot({
        queue: {
          active_job_id: "job-1",
          active_interview_id: "INT-Market-02",
          paused_job_id: null,
          status: "running",
          mode: "quiet",
          done_chunks: 3,
          total_chunks: 10,
          queued_job_ids: [],
          last_error: null,
        },
      }),
      makeUi({ tab: "rec" }),
    ],
    ["list", makeSnapshot(), makeUi({ tab: "list" })],
    ["item", makeSnapshot(), makeUi({ tab: "list", sub: ["item"] })],
    ["quotes", makeSnapshot(), makeUi({ tab: "list", sub: ["item", "quotes"] })],
    [
      "copyfail",
      makeSnapshot(),
      makeUi({
        tab: "list",
        sub: ["item", "quotes"],
        copyFailedMessage: "Clipboard busy",
        copyFailedText: "Kept text",
      }),
    ],
    ["settings", makeSnapshot(), makeUi({ tab: "set" })],
    ["models", makeSnapshot(), makeUi({ tab: "set", sub: ["models"] })],
    ["storage", makeSnapshot(), makeUi({ tab: "set", sub: ["storage"] })],
    ["dropping", makeSnapshot(), makeUi({ dropping: true })],
    ["my words", makeSnapshot(), makeUi({ tab: "set", sub: ["my-words"] })],
    ["microphone heard", makeSnapshot({ jobs: [] }), makeUi({ micTestState: "heard" })],
    ["microphone silent", makeSnapshot({ jobs: [] }), makeUi({ micTestState: "silent" })],
    ...[true, false].map((ordered): [string, AppSnapshotDto, PanelUiState] => [
      ordered ? "voice notes in order" : "voice notes to order",
      makeSnapshot(),
      makeUi({
        sub: ["voice-notes"],
        voiceNotesOrderedByName: ordered,
        voiceNotes: [{ path: "a.opus", fileName: "a.opus", dateLabel: "12 May", durationMs: 42_000, source: "Messenger", sender: "me" }],
      }),
    ]),
    ["empty list", makeSnapshot({ jobs: [] }), makeUi({ tab: "list", firstRunDismissed: true })],
    ["no checked quotes", makeSnapshot(), makeUi({ tab: "list", sub: ["item", "quotes"], selectedDetail: null })],
    ["listening", makeSnapshot(), makeUi({ tab: "set", sub: ["listening"] })],
    ["listening suggested", makeSnapshot({ settings: { ...makeSnapshot().settings, measured_fast_seconds_per_hour: 600, measured_accurate_seconds_per_hour: 1800 } }), makeUi({ tab: "set", sub: ["listening"] })],
    ["help", makeSnapshot(), makeUi({ tab: "set", sub: ["help"] })],
    ["refused shortcut", makeSnapshot(), makeUi({ tab: "set", capturingShortcut: "mark", shortcutError: "Another action uses that shortcut." })],
    ["welcome", makeSnapshot({ jobs: [] }), makeUi()],
    ["first listening", makeSnapshot({ jobs: [], bundled_both_ready: true, settings: { ...makeSnapshot().settings, mic_setup_done: true, listening_setup_done: false } }), makeUi()],
    ["first my words", makeSnapshot({ jobs: [], settings: { ...makeSnapshot().settings, mic_setup_done: true, listening_setup_done: true, my_words_setup_done: false } }), makeUi()],
    ["recovery key shown", makeSnapshot(), makeUi({ tab: "set", sub: ["storage", "recovery-key"], protection: { ...createProtectionUi(), shownKey: "ABCD-EFGH-JKLM-NPQR" } })],
    ["recovery key refused", makeSnapshot({ protection: { ...NO_PROTECTION, set_aside_interviews: 2 } }), makeUi({ tab: "set", sub: ["storage", "recovery-key"], protection: { ...createProtectionUi(), error: "That recovery key is not right." } })],
    ["locked", makeSnapshot({ protection: { ...NO_PROTECTION, locked: true, can_unlock: true } }), makeUi({ protection: { ...createProtectionUi(), error: "That recovery key is not right." } })],
    ["locked, start fresh", makeSnapshot({ protection: { ...NO_PROTECTION, locked: true } }), makeUi({ protection: { ...createProtectionUi(), confirmFresh: true } })],
    ["preparing", makeSnapshot({ protection: { ...NO_PROTECTION, preparing: { done: 3, total: 8, percent: 40 } } }), makeUi()],
    ["stopped recording", makeSnapshot({ recording: { active: true, job_id: "job-1", interview_id: "INT-Market-02", duration_ms: 15_000, input_level: 0, saved_banner: null, problem: "microphone_lost" } }), makeUi()],
    ["failed notice", makeSnapshot(), makeUi({ problemMessage: "Mark failed" })],
    ...(["fmt", "job", "lang", "mic"] as const).map((menu): [string, AppSnapshotDto, PanelUiState] => [
      `${menu} menu`, makeSnapshot(), makeUi({ tab: "set", menu }),
    ]),
    [
      "recovery",
      makeSnapshot({
        recovery: [
          {
            job_id: "job-r",
            interview_id: "INT-Market-03",
            duration_ms: 1_880_000,
            error: null,
          },
        ],
      }),
      makeUi({ tab: "rec" }),
    ],
  ];

  for (const [name, snap, ui] of cases) {
    const html = renderPanelHtml(snap, ui);
    checkControls(html, name === "welcome");
    assert.ok(countPrimaryButtons(html) <= 1, `${name} had more than one primary button`);
    assert.match(html, /data-glass-piece="/, `${name} must report glass pieces`);
    await assertViewContrast(page, html, "panel-body", name);
    await assertGlassLayers(page, name);
  }
});

// Without acceleration the solid window must leave the desktop visible outside the cards.
test("solid panel reports the visible cards for native clipping without desktop glass", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 372, height: 620 });
  await page.addInitScript((snapshot) => {
    const invoke = async (command: string, args: { pieces: unknown[] }) => {
      if (command === "get_snapshot") return snapshot;
      if (command === "set_glass_pieces") Object.assign(window, { reported: args.pieces });
      return command.startsWith("list_") ? [] : null;
    };
    Object.assign(window, { __TALARIS_SOLID__: true, __TAURI_INTERNALS__: {
      invoke, transformCallback: () => 0,
      metadata: { currentWindow: { label: "panel" }, currentWebview: { label: "panel" } },
    } });
  }, makeSnapshot());
  await page.goto(server.resolvedUrls!.local[0]);
  await page.waitForFunction(() => window.__TALARIS_GLASS_PIECES__?.length);
  const cards = await page.locator("[data-glass-piece]").evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x, y, width, height };
  }));
  const reported = await page.evaluate(() => {
    const { reported } = window as Window & { reported?: typeof cards };
    return reported?.map(({ x, y, width, height }) => ({ x, y, width, height }));
  });
  assert.deepEqual(reported, cards);
});

test("shortcut fields save Space and shifted keys and explain refusals in place", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  const snapshot = makeSnapshot();
  snapshot.settings.wake_shortcut = "Ctrl+Alt+T";
  await page.addInitScript((snapshot) => {
    const invoke = async (command: string, args: { settings: typeof snapshot.settings }) => {
      if (command === "get_snapshot") return structuredClone(snapshot);
      if (command === "save_settings") {
        if (args.settings.mark_shortcut === "Ctrl+Shift+2") throw "could not register mark shortcut";
        snapshot.settings = args.settings;
        return structuredClone(snapshot);
      }
      return command.startsWith("list_") ? [] : null;
    };
    Object.assign(window, { __TAURI_INTERNALS__: { invoke, transformCallback: () => 0, metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } } });
  }, snapshot);
  await page.goto(server.resolvedUrls!.local[0]);
  await page.getByRole("tab", { name: "Settings" }).click();

  for (const [which, keys, saved] of [
    ["wake", "Control+Shift+Space", "Ctrl+Shift+Space"],
    ["mark", "Control+Alt+Space", "Ctrl+Alt+Space"],
    ["wake", "Control+Shift+Digit1", "Ctrl+Shift+1"],
    ["mark", "Alt+Shift+Slash", "Alt+Shift+/"],
    ["mark", "Control+Shift+Equal", "Ctrl+Shift+="],
  ]) {
    const field = page.locator(`[data-action="capture-shortcut"][data-which="${which}"]`);
    await field.click();
    await page.keyboard.press(keys);
    await field.filter({ hasText: saved }).waitFor({ timeout: 5000 });
  }

  const mark = page.locator('[data-action="capture-shortcut"][data-which="mark"]');
  await mark.click();
  await page.keyboard.press("Control+Shift+Digit1");
  const error = mark.locator("..").locator(".row-error");
  assert.equal(await error.innerText(), "Another action uses that shortcut.");
  await page.keyboard.press("Control+Shift+Digit2");
  await error.filter({ hasText: "Try different keys." }).waitFor({ timeout: 5000 });
  assert.equal(await error.innerText(), "Talaris couldn’t save this shortcut. Try different keys.");
  await page.keyboard.press("Escape");
  assert.equal(await mark.innerText(), "Ctrl+Shift+=");
});

test("clampCornerRadius never exceeds half the shortest side", () => {
  assert.equal(clampCornerRadius(999, 64, 64), 32);
  assert.equal(clampCornerRadius(32, 372, 200), 32);
  assert.equal(clampCornerRadius(-5, 100, 100), 0);
});

test("the interview page offers Ask AI, and Review can be asked to open with its sheet", async () => {
  // Intent: TALA-62, Ask AI in Review replaces the panel's AI chat sheet.
  const html = renderPanelHtml(makeSnapshot(), makeUi({ tab: "list", sub: ["item"] }));
  assert.match(html, /<button class="tile" data-action="go-ai">.*Ask AI<\/button>/);
  assert.match(html, /<h1 class="is-name">/);

  const calls: [string, unknown][] = [];
  const invoke = async (command: string, args: unknown) => void calls.push([command, args]);
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: { invoke } } });
  try {
    await api.openReviewWindow("job-1", true);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
  assert.deepEqual(calls, [["open_review_window", { jobId: "job-1", ask: true }]]);
});

test("Settings shows the Liquid glass switch reflecting the saved setting", () => {
  const onHtml = renderPanelHtml(makeSnapshot(), makeUi({ tab: "set" }));
  assert.match(onHtml, /Liquid glass/);
  assert.match(onHtml, /Bend the desktop behind the panel/);
  assert.match(onHtml, /data-action="set-desktop-glass" data-enabled="true" aria-pressed="true"/);

  const offSnap = makeSnapshot();
  offSnap.settings.desktop_glass = false;
  const offHtml = renderPanelHtml(offSnap, makeUi({ tab: "set" }));
  assert.match(offHtml, /Uses the frosted window instead/);
  assert.match(offHtml, /data-action="set-desktop-glass" data-enabled="false" aria-pressed="true"/);

  const solidHtml = renderPanelHtml(makeSnapshot(), makeUi({ tab: "set", solid: true }));
  assert.match(solidHtml, /Surfaces stay solid: no graphics acceleration/);
  assert.doesNotMatch(solidHtml, /Bend the desktop behind the panel/);
});

test("describeTranscriptionError maps each failure to plain words saying the recording is safe", () => {
  const cases: [string, string][] = [
    ["Set the path to local whisper-cli.exe in Settings", "speech engine is missing"],
    ["Model Small is not installed.", "The Fast speech file is missing or damaged"],
    ["Model Large v3 Turbo is not installed.", "The More accurate speech file is missing or damaged"],
    ["Model Base is not installed.", "Add it under Speech model in Settings"],
    ["out of memory allocating tensor", "out of memory"],
    ["write error: no space left on device", "out of disk space"],
    ["corrupt audio.wav header", "audio file could not be read"],
    ["something unexpected happened", "Turning this interview into text stopped"],
  ];
  for (const [raw, expected] of cases) {
    const msg = describeTranscriptionError(raw);
    assert.ok(msg.includes(expected), `raw=${raw} got=${msg}`);
    assert.ok(msg.includes("recording is safe"), `must reassure sound is safe: ${msg}`);
  }
});

test("problemHeading gives each panel problem its own heading", () => {
  assert.equal(problemHeading("No microphone was found. Plug one in, then try again."), "No microphone was found");
  assert.equal(problemHeading("The microphone stopped at 12:40. Everything up to then is saved."), "The microphone stopped at 12:40");
  assert.equal(problemHeading("This PC ran out of disk space."), "This PC ran out of disk space");
  assert.equal(problemHeading("This PC ran out of memory."), "This PC ran out of memory");
  assert.equal(problemHeading("Could not save the file."), "Could not save the file");
  assert.equal(problemHeading("Unexpected error"), "Something went wrong");
});

test("failed queue notice shows reason, says recording is safe, and offers Go on", () => {
  const html = renderPanelHtml(
    makeSnapshot({
      queue: {
        active_job_id: null,
        active_interview_id: "Interview 02",
        paused_job_id: "job-1",
        status: "failed",
        mode: "quiet",
        done_chunks: 1,
        total_chunks: 4,
        queued_job_ids: [],
        last_error: "out of memory allocating buffer",
        last_error_message: null,
      },
    }),
    makeUi({ tab: "rec" }),
  );
  checkControls(html);
  assert.match(html, /This PC ran out of memory/);
  assert.match(html, /recording is safe/);
  assert.match(html, /data-action="queue-resume">Go on<\/button>/);
  assert.equal(countPrimaryButtons(html), 1);
});

test("microphone test distinguishes silence from voice and offers other devices when silent", () => {
  assert.equal(classifyMicTest(0), "silent");
  assert.equal(classifyMicTest(0.02), "silent");
  assert.equal(classifyMicTest(0.05), "heard");

  const silentHtml = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      tab: "set",
      micTestState: "silent",
      micTestMessage: "No sound yet",
      inputDevices: [
        { name: "Laptop Mic", is_default: true },
        { name: "USB Headset", is_default: false },
      ],
    }),
  );
  assert.match(silentHtml, /No sound yet/);
  assert.match(silentHtml, /Try USB Headset/);

  const heardHtml = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      tab: "set",
      micTested: true,
      micTestState: "heard",
      micTestPeak: 0.65,
      micTestMessage: "Talaris hears you",
    }),
  );
  assert.match(heardHtml, /Talaris hears you/);
});

test("microphone stopped mid-recording offers Record part 2 and names the continuation", () => {
  assert.equal(nextPartName("Interview 02"), "Interview 02, part 2");
  assert.equal(nextPartName("Interview 02, part 2"), "Interview 02, part 3");
  const html = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      stoppedPart: {
        cause: "microphone",
        interviewName: "Interview 02",
        stoppedAtText: "12:40",
        nextName: "Interview 02, part 2",
      },
    }),
  );
  assert.match(html, /The microphone stopped at 12:40/);
  assert.match(html, /Everything up to then is saved\. The rest becomes Interview 02, part 2\./);
  assert.match(html, /Record part 2/);
  assert.match(html, /Change microphone/);
  assert.equal(countPrimaryButtons(html), 1);
});

test("a stop that fails to save says so and never blames the microphone", () => {
  const message =
    "Saving stopped at 12:40. What was saved before then is kept. Check the free space on this PC. The rest becomes Interview 02, part 2.";
  const html = renderPanelHtml(makeSnapshot(), makeUi({ stoppedPart: parseStoppedPart(message) }));
  assert.match(html, /Saving stopped at 12:40/);
  assert.match(html, /What was saved before then is kept\. Check the free space on this PC\. The rest becomes Interview 02, part 2\./);
  assert.match(html, /data-part-name="Interview 02, part 2">Record part 2</);
  assert.doesNotMatch(html, /microphone stopped|Change microphone|Everything up to then/i);
  assert.equal(countPrimaryButtons(html), 1);
  assert.equal(problemHeading(message), "Saving stopped at 12:40");
});

test("a stop that loses the microphone is still read as one", () => {
  const stoppedPart = parseStoppedPart(
    "The microphone stopped at 1:02:03. Everything up to then is saved. The rest becomes Interview 02, part 2.",
  );
  assert.deepEqual(stoppedPart, {
    cause: "microphone",
    interviewName: "Interview 02, part 2",
    stoppedAtText: "1:02:03",
    nextName: "Interview 02, part 2",
  });
  assert.equal(parseStoppedPart("Mark failed"), null);
});

test("storage displays real jobs_bytes and waiting hides minutes left before first chunk", () => {
  const snap = makeSnapshot({ jobs_bytes: 214 * 1024 * 1024 });
  const settingsHtml = renderPanelHtml(snap, makeUi({ tab: "set" }));
  assert.match(settingsHtml, /214 MB/);

  const beforeFirst = renderPanelHtml(
    makeSnapshot({
      queue: {
        active_job_id: "job-1",
        active_interview_id: "Interview 01",
        paused_job_id: null,
        status: "running",
        mode: "quiet",
        done_chunks: 0,
        total_chunks: 4,
        estimated_minutes_left: 9,
        queued_job_ids: [],
        last_error: null,
      },
    }),
    makeUi({ tab: "rec" }),
  );
  assert.doesNotMatch(beforeFirst, /minutes left/);

  const afterFirst = renderPanelHtml(
    makeSnapshot({
      queue: {
        active_job_id: "job-1",
        active_interview_id: "Interview 01",
        paused_job_id: null,
        status: "running",
        mode: "quiet",
        done_chunks: 1,
        total_chunks: 4,
        estimated_minutes_left: 9,
        queued_job_ids: [],
        last_error: null,
      },
    }),
    makeUi({ tab: "rec" }),
  );
  assert.match(afterFirst, /about 9 minutes left/);
});

test("first open stays until microphone is tested or skipped, with bundled speech ready", () => {
  const readySnap = makeSnapshot({ jobs: [], bundled_speech_ready: true });
  const welcomeHtml = renderPanelHtml(readySnap, makeUi());
  assert.match(welcomeHtml, /Ready to use/);
  assert.doesNotMatch(welcomeHtml, /Choose file/);
  assert.match(welcomeHtml, /Press Test and say a few words/);
  assert.match(welcomeHtml, /Try a practice interview/);
  assert.match(welcomeHtml, /Skip for now/);
  assert.equal(countPrimaryButtons(welcomeHtml), 1);

  const heardHtml = renderPanelHtml(
    readySnap,
    makeUi({ micTestState: "heard", micTested: true, micTestPeak: 0.5 }),
  );
  assert.match(heardHtml, /Talaris hears you/);
  assert.match(heardHtml, /data-action="finish-first-run">Done<\/button>/);

  const silentHtml = renderPanelHtml(
    readySnap,
    makeUi({ micTestState: "silent", micTested: false }),
  );
  assert.match(silentHtml, /No sound yet/);
  assert.match(silentHtml, /Open Windows sound settings/);

  const tipSeenSnap = makeSnapshot({
    jobs: [],
    bundled_speech_ready: true,
    settings: { ...makeSnapshot().settings, tips_seen: ["setup-mic"] },
  });
  const noTipHtml = renderPanelHtml(tipSeenSnap, makeUi());
  assert.doesNotMatch(noTipHtml, /Press Test and say a few words/);

  const doneSnap = makeSnapshot({
    jobs: [],
    bundled_speech_ready: true,
    settings: { ...makeSnapshot().settings, mic_setup_done: true, my_words_setup_done: true },
  });
  const afterHtml = renderPanelHtml(doneSnap, makeUi());
  assert.doesNotMatch(afterHtml, /Welcome to Talaris/);
  assert.match(afterHtml, /Start recording/);
});

test("Settings shows Help and practice and Help subpage lists next step, keys, files, and tips reset", () => {
  const settingsHtml = renderPanelHtml(makeSnapshot(), makeUi({ tab: "set" }));
  assert.match(settingsHtml, /Help and practice/);

  const helpHtml = renderPanelHtml(makeSnapshot(), makeUi({ tab: "set", sub: ["help"] }));
  assert.match(helpHtml, /Your next step/);
  assert.match(helpHtml, /Keys while checking/);
  assert.match(helpHtml, /Where things are/);
  assert.match(helpHtml, /Practice again/);
  assert.match(helpHtml, /Show the tips again/);
  // The user's ask: Help links to the live Privacy and Support pages.
  assert.match(helpHtml, /data-action="open-web-page" data-page="privacy"/);
  assert.match(helpHtml, /data-action="open-web-page" data-page="support"/);
  assert.equal(countPrimaryButtons(helpHtml), 1);
});

test("listening duration rounding and 1-hour suggestion threshold match TALA-28 part 2", () => {
  assert.equal(formatMeasuredDuration(null), null);
  assert.equal(formatMeasuredDuration(0), null);
  assert.equal(formatMeasuredDuration(60), "5 min");
  assert.equal(formatMeasuredDuration(31 * 60), "30 min");
  assert.equal(formatMeasuredDuration(88 * 60), "90 min");
  assert.equal(formatMeasuredDuration(94 * 60), "1½ hours");
  assert.equal(formatMeasuredDuration(120 * 60), "2 hours");
  assert.equal(formatMeasuredDuration(60 * 60), "60 min");

  assert.equal(suggestedListeningChoice(null), null);
  assert.equal(suggestedListeningChoice(3600), "accurate");
  assert.equal(suggestedListeningChoice(3601), "fast");
  assert.equal(suggestedListeningChoice(94 * 60), "fast");
});

test("first-open listening picker avoids guesses, model names, and sizes, and respects first_open none", () => {
  const baseSnap = makeSnapshot({
    jobs: [],
    bundled_speech_ready: true,
    bundled_both_ready: true,
    settings: {
      ...makeSnapshot().settings,
      mic_setup_done: true,
      listening_setup_done: false,
      first_open_listening: "minutes",
    },
  });

  const unmeasuredHtml = renderPanelHtml(baseSnap, makeUi());
  assert.match(unmeasuredHtml, /How should Talaris listen\?/);
  // Only a heading marked as a name is cut with an ellipsis (DESIGN.md, Panel).
  assert.match(unmeasuredHtml, /<h1>How should Talaris listen\?<\/h1>/);
  assert.match(unmeasuredHtml, /Timing this PC/);
  assert.doesNotMatch(unmeasuredHtml, /Suggested for this PC/);
  assert.doesNotMatch(unmeasuredHtml, /ggml-|MB|GB|\bengine\b/i);

  // DESIGN.md, Listening choice: a PC that could not be timed says so and
  // never looks as if timing were still under way.
  const untimedHtml = renderPanelHtml(makeSnapshot({ ...baseSnap, timing_failed: true }), makeUi());
  assert.match(untimedHtml, /Talaris could not time this PC\. You can still pick\./);
  assert.match(untimedHtml, /Not timed/);
  assert.doesNotMatch(untimedHtml, /Timing this PC|Suggested for this PC/);
  assert.match(untimedHtml, /data-action="pick-listening" data-choice="accurate"/);

  const slowPcSnap = makeSnapshot({
    ...baseSnap,
    settings: {
      ...baseSnap.settings,
      measured_fast_seconds_per_hour: 31 * 60,
      measured_accurate_seconds_per_hour: 94 * 60,
    },
  });
  const slowHtml = renderPanelHtml(slowPcSnap, makeUi());
  assert.match(slowHtml, /30 min/);
  assert.match(slowHtml, /1½ hours/);
  assert.match(slowHtml, /Suggested for this PC/);
  assert.match(slowHtml, /listen-way is-rec" data-action="pick-listening" data-choice="fast"/);

  const fastPcSnap = makeSnapshot({
    ...baseSnap,
    settings: {
      ...baseSnap.settings,
      measured_fast_seconds_per_hour: 10 * 60,
      measured_accurate_seconds_per_hour: 60 * 60,
    },
  });
  const fastHtml = renderPanelHtml(fastPcSnap, makeUi());
  assert.match(fastHtml, /listen-way is-rec" data-action="pick-listening" data-choice="accurate"/);

  const autoSkipSnap = makeSnapshot({
    ...fastPcSnap,
    settings: { ...fastPcSnap.settings, first_open_listening: "none" },
  });
  const autoHtml = renderPanelHtml(autoSkipSnap, makeUi());
  assert.match(autoHtml, /Talaris is ready/);
  assert.match(autoHtml, /It uses More accurate on this PC/);
  assert.equal(countPrimaryButtons(autoHtml), 1);
});

test("Settings shows Listening row and Listening subpage displays verification or memory notices", () => {
  const snap = makeSnapshot({
    bundled_speech_ready: true,
    bundled_both_ready: true,
    listening_notice: "Not enough free memory for More accurate right now. Using Fast for this interview.",
    settings: {
      ...makeSnapshot().settings,
      listening_choice: "fast",
      measured_fast_seconds_per_hour: 31 * 60,
    },
  });
  assert.equal(listeningSummaryText(snap.settings), "Fast, 30 min for 1 hour");

  const settingsHtml = renderPanelHtml(snap, makeUi({ tab: "set" }));
  assert.match(settingsHtml, /data-action="go-listening"/);
  assert.match(settingsHtml, /Listening/);
  assert.match(settingsHtml, /Fast, 30 min for 1 hour/);

  const listeningHtml = renderPanelHtml(snap, makeUi({ tab: "set", sub: ["listening"] }));
  checkControls(listeningHtml);
  assert.match(listeningHtml, /Not enough free memory for More accurate right now/);
  assert.match(listeningHtml, /data-action="pick-listening" data-choice="fast"/);
  assert.match(listeningHtml, /data-action="pick-listening" data-choice="accurate"/);
});

/**
 * Intent: someone with saved interviews and no recovery key is told once,
 * calmly, that a Windows reset could lock them, with a way to make the key then.
 */
test("the recovery key reminder is owed only to saved interviews with no key, until Not now", () => {
  const owed = makeSnapshot({ protection: NO_PROTECTION });
  const settings = owed.settings;
  const told = (snapshot: AppSnapshotDto, ui = makeUi()) =>
    renderPanelHtml(snapshot, ui).includes('data-action="remind-make-key"');

  assert.ok(told(owed));
  assert.ok(told(owed, makeUi({ tab: "list" })));
  assert.match(renderPanelHtml(owed, makeUi()), /data-action="dismiss-key-reminder"/);

  assert.ok(!told(makeSnapshot({ protection: NO_PROTECTION, jobs: [] })));
  assert.ok(!told(makeSnapshot({ protection: { ...NO_PROTECTION, recovery_key: true } })));
  assert.ok(!told(makeSnapshot({ protection: NO_PROTECTION, settings: { ...settings, recovery_reminder_dismissed: true } })));
});

test("the recovery key reminder waits for other notices and for the task in hand", () => {
  const owed = makeSnapshot({ protection: NO_PROTECTION });
  const reminder = /data-action="remind-make-key"/;

  assert.doesNotMatch(renderPanelHtml(owed, makeUi({ problemMessage: "The microphone stopped." })), reminder);
  const saved = { ...owed, recording: { ...owed.recording, saved_banner: "INT-Market-02" } };
  assert.doesNotMatch(renderPanelHtml(saved, makeUi()), reminder);
  assert.match(renderPanelHtml(saved, makeUi({ savedDismissed: true })), reminder);
  assert.doesNotMatch(renderPanelHtml(owed, makeUi({ tab: "set", sub: ["storage", "recovery-key"] })), reminder);
  const recording = { ...owed, recording: { ...owed.recording, active: true, job_id: "job-1" } };
  assert.doesNotMatch(renderPanelHtml(recording, makeUi()), reminder);
});

// Intent: the tray panel's menus stay inside the window (DESIGN.md, Layout, Panel).
// Buttons and menu sizes are readings taken from the panel in WebView2.
const exportMenu = { width: 220, height: 242 };
const insideWindow = (place: ReturnType<typeof placeMenu>, menu: typeof exportMenu, view: typeof exportMenu) => {
  const height = Math.min(menu.height, place.maxHeight);
  const width = Math.min(menu.width, view.width - 16);
  assert.ok(place.top >= 8 && place.top + height <= view.height - 8, `top ${place.top}, height ${height}`);
  assert.ok(place.left >= 8 && place.left + width <= view.width - 8, `left ${place.left}, width ${width}`);
};

test("a panel menu keeps its place above a low button at the panel's own size", () => {
  const place = placeMenu({ top: 552, bottom: 604, right: 344 }, exportMenu, { width: 372, height: 620 });
  assert.deepEqual({ left: place.left, top: place.top, opensUp: place.opensUp }, { left: 124, top: 302, opensUp: true });
});

test("a panel menu takes the side with more room and scrolls rather than leave a short window", () => {
  const view = { width: 320, height: 420 };
  const place = placeMenu({ top: 150, bottom: 202, right: 292 }, exportMenu, view);
  assert.equal(place.opensUp, false);
  assert.equal(place.maxHeight, 202);
  insideWindow(place, exportMenu, view);
});

test("a panel menu covers its button when neither side can show it", () => {
  const view = { width: 320, height: 420 };
  const devices = { width: 306, height: 252 };
  const place = placeMenu({ top: 196, bottom: 248, right: 292 }, devices, view);
  insideWindow(place, devices, view);
  const short = placeMenu({ top: 100, bottom: 152, right: 292 }, devices, { width: 320, height: 220 });
  insideWindow(short, devices, { width: 320, height: 220 });
  assert.ok(short.maxHeight >= 132, `only ${short.maxHeight} to choose from`);
});

test("a panel menu wider than the room left of its button moves right to stay in the window", () => {
  const view = { width: 372, height: 620 };
  const devices = { width: 356, height: 186 };
  insideWindow(placeMenu({ top: 214, bottom: 266, right: 344 }, devices, view), devices, view);
});

// Intent: a microphone that cannot start says what happened once, then what to do.
test("a microphone that cannot start is headed by what happened, on Record and on first open", () => {
  const message = "The microphone did not start. Another app is using it. Close that app, then try again.";
  const notice = renderPanelHtml(makeSnapshot(), makeUi({ firstRunDismissed: true, problemMessage: message }));
  assert.match(notice, /<\/svg>The microphone did not start<\/div>/);
  assert.match(notice, /<p class="notice-copy">Another app is using it\. Close that app, then try again\.<\/p>/);

  const firstOpen = renderPanelHtml(
    makeSnapshot({ jobs: [] }),
    makeUi({ micTestState: "failed", micTestMessage: message }),
  );
  assert.match(firstOpen, /<h1>The microphone did not start<\/h1>/);
  assert.match(firstOpen, /Another app is using it\. Close that app, then try again\.<\/p>/);
  assert.match(firstOpen, /data-action="first-run-mic">Test again/);
  assert.doesNotMatch(firstOpen, /No sound yet/);
});

// Intent: a microphone Windows blocks offers the page with the switch, not the sound page.
test("a blocked microphone offers the Windows microphone privacy page", () => {
  const message = "The microphone did not start. Windows is blocking it. In Windows Settings, open Privacy & security, then Microphone, let desktop apps use it, then try again.";
  const open = /data-action="open-microphone-settings">Open microphone settings</;

  const notice = renderPanelHtml(makeSnapshot(), makeUi({ firstRunDismissed: true, problemMessage: message }));
  assert.match(notice, open);
  assert.match(notice, /data-action="dismiss-problem"/);
  assert.doesNotMatch(notice, /Record again/);
  assert.equal(countPrimaryButtons(notice), 1);

  const failed = makeUi({ micTestState: "failed", micTestMessage: message });
  const firstOpen = renderPanelHtml(makeSnapshot({ jobs: [] }), failed);
  assert.match(firstOpen, open);
  assert.doesNotMatch(firstOpen, /open-sound-settings/);

  assert.match(renderPanelHtml(makeSnapshot(), makeUi({ ...failed, tab: "set" })), open);

  const busy = "The microphone did not start. Another app is using it. Close that app, then try again.";
  for (const html of [
    renderPanelHtml(makeSnapshot(), makeUi({ firstRunDismissed: true, problemMessage: busy })),
    renderPanelHtml(makeSnapshot({ jobs: [] }), makeUi({ micTestState: "failed", micTestMessage: busy })),
    renderPanelHtml(makeSnapshot(), makeUi({ tab: "set", micTestState: "failed", micTestMessage: busy })),
  ]) {
    assert.doesNotMatch(html, /open-microphone-settings/);
  }
});

test("a refused tray start raises the reason, and a later start takes it down", () => {
  const ui = makeUi({ stoppedPart: parseStoppedPart("Saving stopped at 0:05. The rest becomes INT-1 part 2.") });
  const reason = "No microphone was found. Plug one in, then try again.";
  const refused = makeSnapshot({ tray_failure: reason });

  assert.equal(noticesAfter(ui, refused, false), true);
  const html = renderPanelHtml(refused, ui);
  assert.match(html, /role="alert"/);
  assert.match(html, /No microphone was found/);
  assert.doesNotMatch(html, /Record part 2/);

  // Taken: the next snapshot carries no refusal and the notice stays up.
  assert.equal(noticesAfter(ui, makeSnapshot(), false), false);
  assert.equal(ui.problemMessage, reason);

  const recording = makeSnapshot({ recording: { ...makeSnapshot().recording, active: true } });
  noticesAfter(ui, recording, false);
  assert.equal(ui.problemMessage, null);
});

test("a tray stop that cannot save raises the notice the panel's Stop gives", () => {
  const message =
    "Saving stopped at 12:40. What was saved before then is kept. Check the free space on this PC. The rest becomes INT-1 part 2.";
  const ui = makeUi({ problemMessage: "An older problem." });
  const failed = makeSnapshot({ tray_failure: message });

  assert.equal(noticesAfter(ui, failed, false), true);
  assert.equal(
    renderPanelHtml(failed, ui),
    renderPanelHtml(failed, makeUi({ stoppedPart: parseStoppedPart(message), savedDismissed: true })),
  );
  assert.match(renderPanelHtml(failed, ui), /data-action="record-part-2" data-part-name="INT-1 part 2"/);
});
