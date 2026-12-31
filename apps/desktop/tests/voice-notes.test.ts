import assert from "node:assert/strict";
import { test } from "node:test";
import { type PanelUiState, renderPanelHtml } from "../src/panel-view.ts";
import type { AppSnapshotDto } from "../src/types.ts";
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  describeVoiceNoteFailure,
  moveVoiceNote,
  parseVoiceNoteFileName,
  shouldOpenVoiceNotesSheet,
  sortVoiceNotes,
} from "../src/voice-notes.ts";

function makeSnapshot(): AppSnapshotDto {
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
      whisper_cli_path: "C:\\tools\\whisper-cli.exe",
      model_name: "Small",
      language: "taglish",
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
    jobs_root: "C:\\Users\\test\\Talaris\\jobs",
    models_root: "C:\\Users\\test\\Talaris\\models",
    jobs_root_sync_warning: null,
    last_error: null,
  };
}

function makeUi(overrides: Partial<PanelUiState> = {}): PanelUiState {
  return {
    tab: "rec",
    sub: ["voice-notes"],
    selectedJobId: null,
    selectedDetail: null,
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
    ],
    modelsLoaded: true,
    firstRunDismissed: true,
    micTested: true,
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

// Intent: TALA-28 part 1 — picker lists opus, oga, mp4, and aac alongside existing formats.
test("supported extensions include opus, oga, mp4, and aac", () => {
  for (const ext of ["wav", "m4a", "mp3", "flac", "ogg", "opus", "oga", "mp4", "aac"]) {
    assert.ok(
      (SUPPORTED_AUDIO_EXTENSIONS as readonly string[]).includes(ext),
      `missing extension ${ext}`,
    );
  }
});

// Intent: TALA-28 part 1 — two or more voice notes open the sheet; one file imports as before.
test("shouldOpenVoiceNotesSheet opens only for two or more voice-note-like files", () => {
  assert.equal(shouldOpenVoiceNotesSheet(["PTT-20261220-WA0004.opus"]), false);
  assert.equal(shouldOpenVoiceNotesSheet(["long-a.wav", "long-b.wav"]), false);
  assert.equal(shouldOpenVoiceNotesSheet(["notes.txt", "readme.md"]), false);
  assert.equal(
    shouldOpenVoiceNotesSheet(["PTT-20261220-WA0004.opus", "PTT-20261220-WA0005.opus"]),
    true,
  );
  assert.equal(
    shouldOpenVoiceNotesSheet(["audioclip-1797840000000-125000.mp4", "clip2.m4a"]),
    true,
  );
});

// Intent: TALA-28 part 1 — order PTT-YYYYMMDD-WA####, WhatsApp Audio/Ptt, and audioclip-<ms>-<len>.
test("sortVoiceNotes orders each naming style and reports whether all names held a time", () => {
  const inputs = [
    parseVoiceNoteFileName("PTT-20261220-WA0009.opus"),
    parseVoiceNoteFileName("audioclip-1797840000000-125000.mp4"),
    parseVoiceNoteFileName("PTT-20261220-WA0004.opus"),
    parseVoiceNoteFileName("WhatsApp Ptt 2026-12-20 at 9.15.02 AM.ogg"),
    parseVoiceNoteFileName("WhatsApp Audio 2026-12-20 at 8.00.00 AM.m4a"),
  ];
  const { notes, allOrderedByName } = sortVoiceNotes(inputs);
  assert.equal(allOrderedByName, true);
  assert.deepEqual(
    notes.map((n) => n.fileName),
    [
      "PTT-20261220-WA0004.opus",
      "PTT-20261220-WA0009.opus",
      "WhatsApp Audio 2026-12-20 at 8.00.00 AM.m4a",
      "WhatsApp Ptt 2026-12-20 at 9.15.02 AM.ogg",
      "audioclip-1797840000000-125000.mp4",
    ],
  );
  assert.equal(notes[4].source, "Messenger");
  assert.equal(notes[4].durationMs, 125000);
});

test("unknown file name falls back to file time and clears allOrderedByName", () => {
  const { notes, allOrderedByName } = sortVoiceNotes([
    parseVoiceNoteFileName("second.m4a", { mtimeMs: 2_000 }),
    parseVoiceNoteFileName("first.m4a", { mtimeMs: 1_000 }),
  ]);
  assert.equal(allOrderedByName, false);
  assert.deepEqual(
    notes.map((n) => n.fileName),
    ["first.m4a", "second.m4a"],
  );
});

test("moveVoiceNote reorders immutably", () => {
  const original = [
    parseVoiceNoteFileName("a.opus"),
    parseVoiceNoteFileName("b.opus"),
    parseVoiceNoteFileName("c.opus"),
  ];
  const moved = moveVoiceNote(original, 2, 0);
  assert.deepEqual(
    moved.map((n) => n.fileName),
    ["c.opus", "a.opus", "b.opus"],
  );
  assert.deepEqual(
    original.map((n) => n.fileName),
    ["a.opus", "b.opus", "c.opus"],
  );
});

// Intent: TALA-28 part 1 — plain failure reasons with file name and one thing to try.
test("describeVoiceNoteFailure maps empty, cut-off, no-sound, and unreadable files", () => {
  const empty = describeVoiceNoteFailure("C:\\tmp\\PTT-20261220-WA0007.opus", "file is empty (0 bytes)");
  assert.equal(empty.reason, "empty");
  assert.match(empty.message, /PTT-20261220-WA0007\.opus is empty\./);
  assert.ok(!empty.message.includes("C:\\tmp\\"));

  const cutoff = describeVoiceNoteFailure("cut.mp4", "unexpected EOF while reading packet");
  assert.equal(cutoff.reason, "cut-off");
  assert.match(cutoff.message, /cut off/);

  const noSound = describeVoiceNoteFailure("silent.mp4", "no audio track in file");
  assert.equal(noSound.reason, "no-sound");
  assert.match(noSound.message, /no sound in it/);

  const bad = describeVoiceNoteFailure("weird.aac", "unknown format");
  assert.equal(bad.reason, "unreadable");
  assert.match(bad.message, /cannot read/);
});

// Intent: TALA-28 part 1 — voice notes sheet wording, single filled button, and failure notice.
test("renderPanelHtml shows ordered voice notes sheet with participant first and one filled button", () => {
  const notes = [
    parseVoiceNoteFileName("PTT-20261220-WA0004.opus", { durationMs: 42_000 }),
    parseVoiceNoteFileName("PTT-20261220-WA0005.opus", { durationMs: 78_000 }),
  ];
  notes[1].sender = "me";

  const html = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      voiceNotes: notes,
      voiceNotesOrderedByName: true,
      voiceNotesParticipantCode: "P04",
    }),
  );
  assert.match(html, /2 voice notes/);
  assert.match(html, /2:00/);
  assert.match(html, /In order, by the time in each file name/);
  assert.match(html, /Make one interview/);
  assert.match(html, /Keep 2 separate/);
  assert.equal((html.match(/btn-primary/g) ?? []).length, 1);
  assert.ok(html.indexOf('data-sender="participant"') < html.indexOf('data-sender="me"'));
  assert.ok(!html.includes("Check the order"));
});

test("renderPanelHtml shows Check the order with move controls when names lack times", () => {
  const notes = [
    parseVoiceNoteFileName("clip-b.m4a", { mtimeMs: 1_000 }),
    parseVoiceNoteFileName("clip-a.m4a", { mtimeMs: 2_000 }),
  ];
  const html = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      voiceNotes: notes,
      voiceNotesOrderedByName: false,
      voiceNotesParticipantCode: "P01",
    }),
  );
  assert.match(html, /Check the order/);
  assert.match(html, /draggable="true"/);
  assert.match(html, /voice-note-move-up/);
  assert.match(html, /voice-note-move-down/);
  assert.ok(!html.includes("In order, by the time in each file name"));
});

test("renderPanelHtml shows voice note failure notice without blocking remaining notes", () => {
  const notes = [parseVoiceNoteFileName("PTT-20261220-WA0004.opus")];
  const failure = describeVoiceNoteFailure("PTT-20261220-WA0007.opus", "empty file");
  const html = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      voiceNotes: notes,
      voiceNotesOrderedByName: true,
      voiceNoteFailures: [failure],
    }),
  );
  assert.match(html, /1 voice note did not open/);
  assert.match(html, /PTT-20261220-WA0007\.opus is empty\./);
  assert.match(html, /Use the other 1/);
  assert.match(html, /Leave it/);
});

test("drop target mentions Opus, MP4, and AAC", () => {
  const html = renderPanelHtml(makeSnapshot(), makeUi({ dropping: true }));
  assert.match(html, /Opus/);
  assert.match(html, /MP4/);
  assert.match(html, /AAC/);
});
