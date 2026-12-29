import assert from "node:assert/strict";
import { test } from "node:test";
import { type PanelUiState, renderPanelHtml } from "../src/panel-view.ts";
import type { AppSnapshotDto } from "../src/types.ts";

// Settings must report the resolver's answer even when the saved choice disagrees.
test("Settings shows a bundled engine and asks for a replacement for a stale choice", () => {
  const ui: PanelUiState = {
    tab: "set", sub: [], selectedJobId: null, selectedDetail: null, copyFailedMessage: null,
    copyFailedText: "", pendingCopyQuoteIndex: null, models: [], modelsLoaded: false,
    firstRunDismissed: true, micTested: false, micTestMessage: null, dropping: false,
    menu: null, toast: null, problemMessage: null, savedDismissed: false, capturingShortcut: null,
    shortcutError: null, recordTransitionInFlight: false,
  };
  const status = (whisper_cli_path: string, engine_ready?: boolean) => {
    const snapshot: AppSnapshotDto = {
      engine_ready,
      settings: {
        wake_shortcut: "Ctrl+Shift+Space", mark_shortcut: "Ctrl+Shift+M", mode: "quiet",
        whisper_cli_path, model_name: "Small", language: "auto", notes_folder: "",
        last_export_format: "docx", desktop_glass: true,
      },
      recording: {
        active: false, job_id: null, interview_id: null, duration_ms: 0, input_level: 0,
        saved_banner: null, problem: null,
      },
      queue: {
        active_job_id: null, active_interview_id: null, paused_job_id: null, status: "idle",
        mode: "quiet", done_chunks: 0, total_chunks: 0, queued_job_ids: [], last_error: null,
      },
      jobs: [], recovery: [], jobs_root: "C:\\Talaris\\jobs", models_root: "C:\\Talaris\\models",
      jobs_root_sync_warning: null, last_error: null,
    };
    const row = renderPanelHtml(snapshot, ui).match(/data-action="pick-engine">([\s\S]*?)<\/button>/)?.[1];
    assert.ok(row);
    return row.match(/class="row-value">([^<]+)/)?.[1];
  };
  const saved = "C:\\tools\\whisper-cli.exe";
  assert.deepEqual([status("", true), status(saved, false), status(saved, true), status(saved)],
    ["Found", "Choose file", "Found", "Choose file"]);
});
