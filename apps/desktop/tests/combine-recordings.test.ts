import assert from "node:assert/strict";
import { test } from "node:test";
import { createAskState } from "../src/ask-ai.ts";
import { renderPanelHtml } from "../src/panel-view.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import { createInitialThemeTableUiState } from "../src/theme-table-view.ts";
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  isCombinableJob,
  multiImportCombinedText,
  multiImportErrorHeading,
  multiImportLabels,
  multiImportSeparateText,
  parseVoiceNoteFileName,
  runSeparateImport,
  shouldOpenMultiImportSheet,
  sortVoiceNotes,
} from "../src/voice-notes.ts";
import { makeSnapshot, makeUi } from "./panel-fixtures.ts";

function makeReviewUi(overrides: Partial<ReviewUiState> = {}): ReviewUiState {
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
    selectMode: false,
    selectedJobIds: [],
    combineNameDraft: "",
    multiImport: null,
    toast: null,
    errorMessage: null,
    themeTable: createInitialThemeTableUiState(1280),
    ...overrides,
  };
}

function makeMultiJobSnapshot() {
  const base = makeSnapshot();
  const j0 = base.jobs[0]!;
  return {
    ...base,
    jobs: [
      { ...j0, job_id: "job-1", display_name: "Clinic morning", duration_ms: 420_000, has_audio: true, recording_status: "finished" as const },
      { ...j0, job_id: "job-2", display_name: "Phone clip 2", duration_ms: 190_000, has_audio: true, recording_status: "finished" as const },
      { ...j0, job_id: "job-3", display_name: "Active mic", duration_ms: 30_000, has_audio: true, recording_status: "recording" as const },
      { ...j0, job_id: "job-4", display_name: "No audio clip", duration_ms: 0, has_audio: false, recording_status: "finished" as const },
    ],
  };
}

test("shouldOpenMultiImportSheet accepts 2+ files of any of the 9 supported audio formats", () => {
  for (const ext of SUPPORTED_AUDIO_EXTENSIONS) {
    assert.equal(shouldOpenMultiImportSheet([`a.${ext}`]), false, `single .${ext}`);
    assert.equal(shouldOpenMultiImportSheet([`a.${ext}`, `b.${ext}`]), true, `pair .${ext}`);
  }
  assert.equal(shouldOpenMultiImportSheet(["part1.wav", "part2.flac"]), true);
  assert.equal(shouldOpenMultiImportSheet(["part1.mp3", "notes.txt"]), false);
  assert.equal(shouldOpenMultiImportSheet(["notes.txt", "readme.md"]), false);
});

test("multiImportLabels switches wording between phone voice notes and generic audio files", () => {
  const generic = [parseVoiceNoteFileName("part1.wav"), parseVoiceNoteFileName("part2.mp3")];
  const genericLabels = multiImportLabels(generic);
  assert.equal(genericLabels.heading, "2 audio files");
  assert.equal(genericLabels.combineLabel, "Combine into one recording");
  assert.equal(genericLabels.separateLabel, "Keep 2 separate");
  assert.equal(genericLabels.showSenders, false);

  const voiceNotes = [parseVoiceNoteFileName("PTT-20260412-WA0003.opus"), parseVoiceNoteFileName("part2.wav")];
  const voiceLabels = multiImportLabels(voiceNotes);
  assert.equal(voiceLabels.heading, "2 voice notes");
  assert.equal(voiceLabels.combineLabel, "Make one interview");
  assert.equal(voiceLabels.showSenders, true);
});

test("Panel unified multi-import sheet renders generic WAV/FLAC files without sender toggles", () => {
  const { notes, allOrderedByName } = sortVoiceNotes([
    parseVoiceNoteFileName("part1.wav"),
    parseVoiceNoteFileName("part2.flac"),
  ]);
  const html = renderPanelHtml(
    makeSnapshot(),
    makeUi({
      sub: ["voice-notes"],
      voiceNotes: notes,
      voiceNotesOrderedByName: allOrderedByName,
    }),
  );
  assert.match(html, /2 audio files/);
  assert.match(html, /WAV audio/);
  assert.match(html, /FLAC audio/);
  assert.match(html, /Combine into one recording/);
  assert.match(html, /Keep 2 separate/);
  assert.match(html, /voice-note-move-up/);
  assert.match(html, /id="voice-notes-name-input"/);
  assert.doesNotMatch(html, /data-sender=/);
  assert.equal((html.match(/btn-primary/g) ?? []).length, 1);
});

test("Review renders unified multi-import modal for dropped or picked 2+ audio files", () => {
  const { notes, allOrderedByName } = sortVoiceNotes([
    parseVoiceNoteFileName("interview-a.wav"),
    parseVoiceNoteFileName("interview-b.mp3"),
    parseVoiceNoteFileName("interview-c.flac"),
  ]);
  const html = renderReviewHtml(
    makeMultiJobSnapshot(),
    makeReviewUi({
      multiImport: {
        notes,
        allOrderedByName,
        participantCode: "P05",
        nameDraft: "Combined session",
      },
    }),
  );
  assert.match(html, /role="dialog"/);
  assert.match(html, /3 audio files/);
  assert.match(html, /Combine into one recording/);
  assert.match(html, /Keep 3 separate/);
  assert.match(html, /value="Combined session"/);
  assert.match(html, /data-action="rev-import-move-up"/);
  assert.match(html, /data-action="rev-import-cancel"/);
  assert.doesNotMatch(html, /data-action="rev-import-sender"/);
});

test("Review Recordings keeps Select folded at rest and hides it with fewer than 2 jobs", () => {
  const singleSnap = makeSnapshot();
  const singleHtml = renderReviewHtml(singleSnap, makeReviewUi());
  assert.doesNotMatch(singleHtml, /data-action="toggle-select-mode"/);

  const multiHtml = renderReviewHtml(makeMultiJobSnapshot(), makeReviewUi());
  assert.match(multiHtml, /data-action="toggle-select-mode"/);
  assert.match(multiHtml, />Select</);
  assert.doesNotMatch(multiHtml, /rev-select-bar/);
});

test("Review Select mode shows checkboxes, disables active and no-audio rows, and uses one filled Combine button", () => {
  const snap = makeMultiJobSnapshot();
  const emptySel = renderReviewHtml(snap, makeReviewUi({ selectMode: true, selectedJobIds: [] }));
  assert.match(emptySel, /Select 2 or more/);
  assert.match(emptySel, /data-action="combine-selected" disabled/);
  assert.match(emptySel, /data-job-id="job-3"[^>]*disabled/);
  assert.match(emptySel, /data-job-id="job-4"[^>]*disabled/);
  assert.match(emptySel, />Recording</);
  assert.match(emptySel, />No audio</);

  const twoSel = renderReviewHtml(
    snap,
    makeReviewUi({
      selectMode: true,
      selectedJobIds: ["job-2", "job-1"],
      combineNameDraft: "Clinic combined",
    }),
  );
  assert.match(twoSel, /2 selected/);
  assert.match(twoSel, /Combine 2 into one/);
  assert.match(twoSel, /value="Clinic combined"/);
  assert.doesNotMatch(twoSel, /data-action="combine-selected" disabled/);
  assert.equal((twoSel.match(/btn-primary/g) ?? []).length, 1);
});

test("wording helpers singularize count 1 and switch error headings by file type", () => {
  const generic = [parseVoiceNoteFileName("part1.wav"), parseVoiceNoteFileName("part2.mp3")];
  assert.equal(multiImportCombinedText(generic, 1), "Combined 1 recording");
  assert.equal(multiImportCombinedText(generic, 2), "Combined 2 recordings");
  assert.equal(multiImportSeparateText(generic, 1), "Imported 1 recording");
  assert.equal(multiImportSeparateText(generic, 3), "Imported 3 recordings");
  assert.equal(multiImportErrorHeading(generic), "The recordings were not combined");

  const voiceNotes = [parseVoiceNoteFileName("PTT-20260412-WA0003.opus"), parseVoiceNoteFileName("part2.wav")];
  assert.equal(multiImportCombinedText(voiceNotes, 1), "Joined 1 voice note");
  assert.equal(multiImportCombinedText(voiceNotes, 2), "Joined 2 voice notes");
  assert.equal(multiImportSeparateText(voiceNotes, 1), "Imported 1 note");
  assert.equal(multiImportSeparateText(voiceNotes, 2), "Imported 2 notes");
  assert.equal(multiImportErrorHeading(voiceNotes), "The voice notes were not joined");
});

test("runSeparateImport returns one summary string and continues past individual failures", async () => {
  const generic = [
    parseVoiceNoteFileName("a.wav"),
    parseVoiceNoteFileName("bad.flac"),
    parseVoiceNoteFileName("c.mp3"),
  ];
  const seen: string[] = [];
  const allOk = await runSeparateImport(generic, async (path) => {
    seen.push(path);
  });
  assert.deepEqual(seen, ["a.wav", "bad.flac", "c.mp3"]);
  assert.equal(allOk.imported, 3);
  assert.equal(allOk.failures.length, 0);
  assert.equal(allOk.summary, "Imported 3 recordings");

  const partial = await runSeparateImport(generic, async (path) => {
    if (path === "bad.flac" || path === "c.mp3") throw new Error("Unreadable");
  });
  assert.equal(partial.imported, 1);
  assert.equal(partial.failures.length, 2);
  assert.equal(partial.summary, "Imported 1 recording");

  const allFailed = await runSeparateImport(generic, async () => {
    throw new Error("Unreadable");
  });
  assert.equal(allFailed.imported, 0);
  assert.equal(allFailed.failures.length, 3);
  assert.equal(allFailed.summary, null);
});

test("isCombinableJob excludes active, no-audio, and unreadable jobs", () => {
  assert.equal(isCombinableJob({ recording_status: "finished", has_audio: true, unreadable: null }), true);
  assert.equal(isCombinableJob({ recording_status: "recovered", has_audio: true, unreadable: null }), true);
  assert.equal(isCombinableJob({ recording_status: "recording", has_audio: true, unreadable: null }), false);
  assert.equal(isCombinableJob({ recording_status: "finished", has_audio: false, unreadable: null }), false);
  assert.equal(isCombinableJob({ recording_status: "finished", has_audio: true, unreadable: { plain: "Not readable" } }), false);
});

test("Review and Panel guard busy state, enable drag/keyboard reorder, close on backdrop, collapse button label, and list OGA", () => {
  const { notes, allOrderedByName } = sortVoiceNotes([
    parseVoiceNoteFileName("interview-a.wav"),
    parseVoiceNoteFileName("interview-b.mp3"),
  ]);
  const modal = renderReviewHtml(
    makeMultiJobSnapshot(),
    makeReviewUi({
      multiImport: { notes, allOrderedByName, participantCode: "P05", nameDraft: "" },
    }),
  );
  assert.match(modal, /data-action="rev-import-cancel-backdrop"/);
  assert.match(modal, /data-note-index="0" draggable="true" tabindex="0"/);

  const modalBusy = renderReviewHtml(
    makeMultiJobSnapshot(),
    makeReviewUi({
      multiImportBusy: true,
      multiImport: { notes, allOrderedByName, participantCode: "P05", nameDraft: "" },
    }),
  );
  assert.match(modalBusy, /data-action="rev-import-combine" disabled/);
  assert.match(modalBusy, /data-action="rev-import-keep-separate" disabled/);
  assert.doesNotMatch(modalBusy, /draggable="true"/);

  const selectEmpty = renderReviewHtml(makeMultiJobSnapshot(), makeReviewUi({ selectMode: true, selectedJobIds: [] }));
  assert.match(selectEmpty, />Combine into one</);
  assert.doesNotMatch(selectEmpty, /Combine {2}into one/);

  const selectBusy = renderReviewHtml(
    makeMultiJobSnapshot(),
    makeReviewUi({ selectMode: true, selectedJobIds: ["job-1", "job-2"], combineBusy: true }),
  );
  assert.match(selectBusy, /data-action="combine-selected" disabled/);

  const panelBusy = renderPanelHtml(
    makeSnapshot(),
    makeUi({ sub: ["voice-notes"], voiceNotes: notes, voiceNotesOrderedByName: allOrderedByName, voiceNotesBusy: true }),
  );
  assert.match(panelBusy, /data-action="voice-notes-make-one" disabled/);
  assert.match(panelBusy, /data-action="voice-notes-keep-separate" disabled/);

  assert.match(renderReviewHtml(makeMultiJobSnapshot(), makeReviewUi({ dropping: true })), /OGA/);
  assert.match(renderPanelHtml(makeSnapshot(), makeUi({ dropping: true })), /OGA/);
});
