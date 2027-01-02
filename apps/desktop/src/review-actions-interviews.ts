import { resetSelectMode } from "./review-actions-combine";
import { moveFind } from "./review-actions-find";
import { plainError, plain } from "./plain.ts";
import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import { importedMessage, jobDisplayName } from "./panel-view";
import { PRACTICE_JOB_ID } from "./practice";
import { selectJob } from "./review-interviews";
import { stopPlaybackTicker } from "./review-listening";
import { render, showError, showToast } from "./review-screen";
import { playPositions, root, type ReviewState } from "./review-state";
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  isSupportedAudioFile,
  nextParticipantCode,
  parseVoiceNoteFileName,
  shouldOpenMultiImportSheet,
  sortVoiceNotes,
} from "./voice-notes";
import { open } from "@tauri-apps/plugin-dialog";

export async function onOpenPractice(state: ReviewState): Promise<void> {
  const { ui } = state;
  resetSelectMode(ui);
  ui.helpOpen = false;
  await selectJob(PRACTICE_JOB_ID);
}

export async function onOpenNotesFolder(): Promise<void> {
  await api.openNotesFolder().catch((e) => showError("The folder did not open", plainError(e)));
}

export async function onResetTips(state: ReviewState): Promise<void> {
  if (!state.snapshot) return;
  try {
    state.snapshot = await api.saveSettings({ ...state.snapshot.settings, tips_seen: [] });
    showToast({ message: "The tips are back", iconName: "circle-check" });
  } catch (e) {
    showError("The tips were not reset", plainError(e));
  }
}

export async function onStartRecordFromReview(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  resetSelectMode(ui);
  ui.helpOpen = false;
  try {
    state.snapshot = await api.startRecording();
    showToast({ message: "Recording started.", iconName: "circle-check" });
  } catch (e) {
    showError("Recording did not start", plainError(e));
  }
}

export async function importReviewAudioPaths(state: ReviewState, paths: readonly string[]): Promise<void> {
  if (!state.snapshot || paths.length === 0) return;
  const audioPaths = paths.filter((p) => isSupportedAudioFile(p));
  if (audioPaths.length === 0) {
    showError("The audio did not import", plain("Choose WAV, M4A, MP3, FLAC, OGG, Opus, OGA, MP4 or AAC audio."));
    return;
  }
  if (shouldOpenMultiImportSheet(audioPaths)) {
    const parsed = audioPaths.map((p) => parseVoiceNoteFileName(p));
    const { notes, allOrderedByName } = sortVoiceNotes(parsed);
    state.ui.multiImport = {
      notes,
      allOrderedByName,
      participantCode: nextParticipantCode(state.snapshot.jobs.length),
      nameDraft: "",
    };
    render();
    root.querySelector<HTMLElement>("#rev-multi-import-name, .multi-import-modal button")?.focus({ preventScroll: true });
    return;
  }
  try {
    state.snapshot = await api.importAudio(audioPaths[0]!, true);
    showToast({
      message: importedMessage(state.snapshot!, "Imported"),
      iconName: "circle-check",
    });
  } catch (e) {
    showError("The audio did not import", plainError(e));
  }
}

export async function onImportAudioReview(state: ReviewState): Promise<void> {
  if (!state.snapshot) return;
  const picked = await open({
    multiple: true,
    filters: [{ name: "Audio", extensions: [...SUPPORTED_AUDIO_EXTENSIONS] }],
  });
  if (!picked) return;
  const paths = Array.isArray(picked) ? picked : [picked];
  await importReviewAudioPaths(state, paths);
}

export async function onGoList(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  ui.study = null;
  if (ui.detail && !ui.isPractice) {
    playPositions.set(ui.detail.job_id, ui.activePlayMs);
  }
  stopPlaybackTicker();
  if (!ui.isPractice) void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
  ui.view = "list";
  ui.isPractice = false;
  ui.menu = null;
  ui.aiOpen = false;
  ui.helpOpen = false;
  ui.deleteDialogOpen = false;
  ui.renamingJobId = null;
  ui.renameDraft = "";
  ui.focusTitleRename = false;
  resetSelectMode(ui);
  state.snapshot = await api.getSnapshot().catch(() => state.snapshot!);
  render();
}

export async function onOpenJob(state: ReviewState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  if (jobId) {
    resetSelectMode(state.ui);
    await selectJob(jobId);
  }
}

export async function onContinueJob(state: ReviewState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  if (jobId) {
    resetSelectMode(state.ui);
    await selectJob(jobId, true);
  }
}

export function onToggleMarkedOnly(state: ReviewState): void {
  const { ui } = state;
  ui.menu = null;
  ui.showMarkedOnly = !ui.showMarkedOnly;
  if (ui.find) moveFind(0);
  else render();
  if (ui.selectedTurnIndex !== null && !root.querySelector(`.rev-turn[data-turn-index="${ui.selectedTurnIndex}"]`)) {
    ui.selectedTurnIndex = null;
    ui.selectedWordRange = null;
    render();
  }
}

export async function onOpenSpeechPage(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  render();
  await api.openSpeechPage(el.dataset.page as "speech-files" | "models").catch((e) => showError("The page did not open", plainError(e)));
}

export async function onTranscribeJob(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  ui.menu = null;
  if (!ui.detail) return;
  const summary = state.snapshot.jobs.find((j) => j.job_id === ui.detail!.job_id);
  try {
    ui.errorMessage = null;
    if (summary?.paused) {
      state.snapshot = await api.resumeQueue();
      showToast({ message: "Resumed transcription." });
    } else {
      state.snapshot = await api.enqueueTranscription(ui.detail.job_id);
      showToast({ message: "Queued for background transcription." });
    }
  } catch (e) {
    showError("Transcription did not start", plainError(e));
  }
}

export function onOpenDelete(state: ReviewState): void {
  const { ui } = state;
  ui.menu = null;
  ui.deleteDialogOpen = true;
  render();
  root.querySelector<HTMLElement>('[data-action="cancel-delete"]')?.focus({ preventScroll: true });
}

export function onCancelDelete(state: ReviewState): void {
  const { ui } = state;
  ui.deleteDialogOpen = false;
  render();
}

export async function onConfirmDelete(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  if (!ui.detail) return;
  const id = ui.detail.job_id;
  ui.deleteDialogOpen = false;
  stopPlaybackTicker();
  state.deletingJobId = id;
  try {
    state.snapshot = await api.deleteJob(id);
    ui.detail = null;
    ui.selectedJobId = null;
    ui.view = "list";
    ui.aiOpen = false;
    showToast({ message: "Interview deleted.", iconName: "trash-2" });
  } catch (e) {
    showError("The interview was not deleted", plainError(e));
  } finally {
    state.deletingJobId = null;
  }
}

async function applyReviewRename(state: ReviewState, nextName: string): Promise<void> {
  const { ui } = state;
  if (!state.snapshot || !ui.detail) return;
  const jobId = ui.detail.job_id;
  const previousName = jobDisplayName(ui.detail);
  ui.menu = null;
  ui.renamingJobId = null;
  ui.renameDraft = "";
  ui.focusTitleRename = false;
  try {
    ui.detail = await api.renameJob(jobId, nextName);
    state.snapshot = await api.getSnapshot();
    const undo =
      previousName && previousName !== nextName
        ? async () => {
            const restored = await api.renameJob(jobId, previousName);
            if (ui.detail?.job_id === jobId) ui.detail = restored;
            state.snapshot = await api.getSnapshot();
            showToast({ message: `Restored ${previousName}.`, iconName: "rotate-ccw" });
          }
        : undefined;
    showToast(
      undo
        ? { message: `Renamed to ${nextName}.`, iconName: "circle-check", actionLabel: "Undo", actionId: "toast-undo" }
        : { message: `Renamed to ${nextName}.`, iconName: "circle-check" },
      undo,
    );
  } catch (e) {
    showError("The recording was not renamed", plainError(e));
  }
}

export async function onRenameJob(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot || !ui.detail) return;
  const input = document.getElementById("rev-rename-input") as HTMLInputElement | null;
  const nextName = input?.value.trim() ?? "";
  if (!nextName) {
    showError("The recording was not renamed", plain("Enter a name for this recording."));
    return;
  }
  await applyReviewRename(state, nextName);
}

export function onReviewRenameStart(state: ReviewState): void {
  const { ui } = state;
  if (!ui.detail || ui.isPractice) return;
  ui.renamingJobId = ui.detail.job_id;
  ui.renameDraft = jobDisplayName(ui.detail);
  ui.focusTitleRename = true;
  render();
}

export async function onReviewRenameSave(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!ui.detail || !ui.renamingJobId) return;
  const nextName = (ui.renameDraft ?? "").trim();
  if (!nextName) return;
  await applyReviewRename(state, nextName);
}

export function onReviewRenameCancel(state: ReviewState): void {
  const { ui } = state;
  ui.renamingJobId = null;
  ui.renameDraft = "";
  ui.focusTitleRename = false;
  render();
  root.querySelector<HTMLElement>('[data-action="review-rename-start"]')?.focus({ preventScroll: true });
}
