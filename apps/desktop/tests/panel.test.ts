import assert from "node:assert/strict";
import { test } from "node:test";
import { clampCornerRadius } from "../src/panel-geometry.ts";
import { type PanelUiState, renderPanelHtml } from "../src/panel-view.ts";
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
  assert.match(html, /Add a speech model first/);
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
