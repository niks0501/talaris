import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import { resumeTurnIndex, withPracticeQueue } from "./check-quotes";
import { PRACTICE_JOB_ID, createPracticeDetail } from "./practice";
import { handleAction } from "./review-actions";
import { refreshSuggestionsForTurn, showTurn, stopPlaybackTicker } from "./review-listening";
import { askMark, asking, render, showError, showToast } from "./review-screen";
import { playPositions, root, state, ui } from "./review-state";
import { refreshStudy, STUDY_READ_FAILED } from "./review-study";
import { type ExportFormat } from "./types";
import { open, save } from "@tauri-apps/plugin-dialog";

export async function selectJob(jobId: string, jumpToResume = false): Promise<void> {
  try {
    ui.errorMessage = null;
    if (ui.detail && !ui.isPractice) {
      playPositions.set(ui.detail.job_id, ui.activePlayMs);
    }
    stopPlaybackTicker();
    if (!ui.isPractice) void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
    ui.study = null;
    if (ui.selectedJobId !== jobId || jobId === PRACTICE_JOB_ID) ui.studyData = null;
    if (jobId === PRACTICE_JOB_ID) {
      ui.isPractice = true;
      ui.selectedJobId = PRACTICE_JOB_ID;
      ui.detail = createPracticeDetail();
      ui.view = "detail";
      ui.aiOpen = false;
      ui.helpOpen = false;
      ui.menu = null;
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      ui.showMarkedOnly = false;
      ui.activePlayMs = 0;
      ui.activeTurnIndex = null;
      ui.selectedWordRange = null;
      ui.checkingSpots = false;
      ui.hint = undefined;
      ui.detail = withPracticeQueue(ui.detail);
      state.landed = false;
      render();
      return;
    }
    ui.isPractice = false;
    const opening = ui.view !== "detail" || ui.selectedJobId !== jobId;
    if (ui.selectedJobId !== jobId) {
      // The sheet, its ticks and its commands belong to the interview left behind.
      ui.aiOpen = false;
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      ui.whoOpen = false;
      ui.fixTurnIndex = null;
      ui.fixDraftText = undefined;
      ui.selectedWordRange = null;
      ui.checkingSpots = false;
      ui.hint = undefined;
      ui.suggestedLabels = [];
      ui.askingWhoForTurn = null;
      ui.audioLengthWarning = null;
      ui.showMarkedOnly = false;
      ui.activePlayMs = playPositions.get(jobId) ?? 0;
      ui.activeTurnIndex = null;
    }
    let detail = await api.getJobDetail(jobId);
    if (
      state.snapshot?.settings.word_match_mode !== "hear" &&
      detail.has_raw_transcript &&
      (detail.word_matches?.some((m) => m.auto_safe) ?? false)
    ) {
      detail = await api.applyAutoWordMatches(jobId);
    }
    ui.selectedJobId = jobId;
    ui.detail = detail;
    ui.view = "detail";
    ui.menu = null;
    ui.matchIndex = 0;
    ui.matchHeard = {};
    ui.matchPlaying = false;
    ui.matchResults = [];
    // Study cues failing to load must not keep the interview from opening. With
    // text there, the list is read only once Study cues opens.
    if (detail.has_raw_transcript) ui.studyData = null;
    else await refreshStudy().catch(() => showError(STUDY_READ_FAILED));
    if (jumpToResume) {
      const targetTurn = resumeTurnIndex(detail);
      if (targetTurn !== null) {
        ui.selectedTurnIndex = targetTurn;
        ui.selectedWordRange = null;
        await refreshSuggestionsForTurn(targetTurn);
      }
    }
    // Opening with something waiting lands on it too, whichever way it was opened.
    const waiting = detail.queue?.find((q) => q.kind !== "spot");
    if (waiting && (opening || ui.selectedTurnIndex === null)) {
      ui.showMarkedOnly = false;
      ui.selectedWordRange = null;
      ui.selectedTurnIndex = waiting.turn_index;
      await refreshSuggestionsForTurn(waiting.turn_index);
    }
    state.landed = Boolean(waiting && ui.selectedTurnIndex === waiting.turn_index);
    state.tabReleased = false;
    render();
    // Keys act on the passage, not on the button that opened the interview.
    if (state.landed) (document.activeElement as HTMLElement | null)?.blur();
    if (ui.selectedTurnIndex !== null) showTurn(ui.selectedTurnIndex);
  } catch (e) {
    showError(String(e));
  }
}

export async function exportJobFormat(format: ExportFormat): Promise<void> {
  if (!ui.detail || !state.snapshot) return;
  const extMap: Record<ExportFormat, { name: string; ext: string }> = {
    docx: { name: "Word Document", ext: "docx" },
    markdown: { name: "Markdown", ext: "md" },
    txt: { name: "Plain Text", ext: "txt" },
    json: { name: "JSON", ext: "json" },
    srt: { name: "SRT Subtitles", ext: "srt" },
    vtt: { name: "WebVTT Subtitles", ext: "vtt" },
  };
  const info = extMap[format];
  const notes = state.snapshot.settings.notes_folder;
  const defaultPath =
    format === "markdown" && notes
      ? `${notes}\\${ui.detail.job_id}.${info.ext}`
      : `${ui.detail.job_id}.${info.ext}`;
  const dest = await save({
    defaultPath,
    filters: [{ name: info.name, extensions: [info.ext] }],
  });
  if (!dest) return;
  try {
    const msg = await api.exportJob(ui.detail.job_id, format, dest);
    ui.detail.last_export_format = format;
    state.snapshot = await api.getSnapshot();
    showToast({ message: msg, iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
}

export async function pickNotesFolder(): Promise<void> {
  if (!state.snapshot) return;
  const picked = await open({ directory: true });
  if (typeof picked !== "string") return;
  try {
    state.snapshot = await api.saveSettings({ ...state.snapshot.settings, notes_folder: picked });
    showToast({ message: "Notes folder updated.", iconName: "folder" });
  } catch (e) {
    showError(String(e));
  }
}

export function focusAskButton(): void {
  root.querySelector<HTMLElement>('.rev-cap-btn[data-action="toggle-ai"]')?.focus();
}

/** The panel's Ask AI lands on the interview with the sheet open. */
export async function openAsk(jobId: string): Promise<void> {
  await selectJob(jobId);
  // A failed selection leaves the interview before it, which was not asked about.
  if (ui.detail?.job_id !== jobId) return;
  const open = root.querySelector<HTMLElement>('[data-action="toggle-ai"]');
  if (!open) return;
  if (ui.aiOpen) await asking.open(askMark(jobId));
  else await handleAction("toggle-ai", open);
}
