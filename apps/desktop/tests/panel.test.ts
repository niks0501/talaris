import assert from "node:assert/strict";
import { test } from "node:test";
import { clampCornerRadius } from "../src/panel-geometry.ts";
import {
  type PanelUiState,
  classifyMicTest,
  describeTranscriptionError,
  nextPartName,
  problemHeading,
  renderPanelHtml,
} from "../src/panel-view.ts";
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
    selectedAiHighlights: new Set([0]),
    redactions: ["Aling Rosa"],
    aiPreviewText: "Excerpt preview",
    aiPreviewReady: true,
    aiPreviewStatus: "",
    aiCopyFailedMessage: null,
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
    menuStyle: "",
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
  assert.match(html, /data-glass-piece="recording-island"/);
  assert.match(html, /12:34/);
  assert.equal((html.match(/<i><\/i>/g) ?? []).length, 18); // 17 level bars + 1 stop square
  assert.match(html, /data-action="mark-moment"/);
  assert.match(html, /data-action="stop-record"/);
  assert.doesNotMatch(html, /data-glass-piece="dock-tabs"/);
});

test("no-microphone problem preserves TALA-7's exact error message", () => {
  const exact = "microphone or speaker: no microphone was found";
  const html = renderPanelHtml(
    makeSnapshot({
      recording: {
        active: false,
        job_id: null,
        interview_id: null,
        duration_ms: 0,
        input_level: 0,
        saved_banner: null,
        problem: exact,
      },
    }),
    makeUi(),
  );
  assert.match(html, /No microphone was found/);
  assert.ok(html.includes(exact));
  assert.equal(countPrimaryButtons(html), 1);
});

test("first run shows logo, two setup steps, and visible reason why Test is disabled", () => {
  const html = renderPanelHtml(
    makeSnapshot({ jobs: [] }),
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
  assert.match(html, /After speech to text is ready/);
  assert.equal(countPrimaryButtons(html), 1);
});

test("all panel pages keep at most one filled button and report glass pieces", () => {
  const cases: [string, AppSnapshotDto, PanelUiState][] = [
    ["ready", makeSnapshot(), makeUi({ tab: "rec" })],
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
    ["ai", makeSnapshot(), makeUi({ tab: "list", sub: ["item", "ai"] })],
    ["settings", makeSnapshot(), makeUi({ tab: "set" })],
    ["models", makeSnapshot(), makeUi({ tab: "set", sub: ["models"] })],
    ["storage", makeSnapshot(), makeUi({ tab: "set", sub: ["storage"] })],
    ["dropping", makeSnapshot(), makeUi({ dropping: true })],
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
    assert.ok(countPrimaryButtons(html) <= 1, `${name} had more than one primary button`);
    assert.match(html, /data-glass-piece="/, `${name} must report glass pieces`);
  }
});

test("clampCornerRadius never exceeds half the shortest side", () => {
  assert.equal(clampCornerRadius(999, 64, 64), 32);
  assert.equal(clampCornerRadius(32, 372, 200), 32);
  assert.equal(clampCornerRadius(-5, 100, 100), 0);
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
});

test("describeTranscriptionError maps each failure to plain words saying the recording is safe", () => {
  const cases: [string, string][] = [
    ["Set the path to local whisper-cli.exe in Settings", "speech engine is missing"],
    ["Model Small is not installed", "speech model is missing or damaged"],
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
  assert.equal(problemHeading("microphone or speaker: no microphone was found"), "No microphone was found");
  assert.equal(problemHeading("The microphone stopped at 12:40. Everything up to then is saved."), "The microphone stopped at 12:40");
  assert.equal(problemHeading("This PC ran out of disk space."), "This PC ran out of disk space");
  assert.equal(problemHeading("This PC ran out of memory."), "This PC ran out of memory");
  assert.equal(problemHeading("Could not save the file."), "Could not save the file");
  assert.equal(problemHeading("Unexpected error"), "Something went wrong");
  assert.notEqual(problemHeading("Unexpected error"), "The microphone stopped responding");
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
  assert.match(welcomeHtml, /Came with Talaris, ready to use/);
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
    settings: { ...makeSnapshot().settings, mic_setup_done: true },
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
  assert.equal(countPrimaryButtons(helpHtml), 1);
});
