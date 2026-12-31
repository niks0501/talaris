import { api } from "./api";
import { importedMessage } from "./panel-view";
import { PRACTICE_JOB_ID } from "./practice";
import { selectJob } from "./review-interviews";
import { stopPlaybackTicker } from "./review-listening";
import { render, showError, showToast } from "./review-screen";
import { playPositions, root, type ReviewState } from "./review-state";
import { open } from "@tauri-apps/plugin-dialog";

export async function onOpenPractice(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.helpOpen = false;
  await selectJob(PRACTICE_JOB_ID);
  return;
}

export async function onOpenNotesFolder(): Promise<void> {
  await api.openNotesFolder().catch((e) => showError(String(e)));
  return;
}

export async function onResetTips(state: ReviewState): Promise<void> {
  if (!state.snapshot) return;
  try {
    state.snapshot = await api.saveSettings({ ...state.snapshot.settings, tips_seen: [] });
    showToast({ message: "The tips are back", iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onStartRecordFromReview(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  ui.helpOpen = false;
  try {
    state.snapshot = await api.startRecording();
    showToast({ message: "Recording started.", iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onImportAudioReview(state: ReviewState): Promise<void> {
  if (!state.snapshot) return;
  const picked = await open({
    multiple: true,
    filters: [{ name: "Audio", extensions: ["wav", "m4a", "mp3", "flac", "ogg"] }],
  });
  if (!picked) return;
  const paths = Array.isArray(picked) ? picked : [picked];
  for (const p of paths) {
    try {
      state.snapshot = await api.importAudio(p, true);
      showToast({ message: importedMessage(state.snapshot!), iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
  }
  return;
}

export async function onGoList(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  ui.study = null;
  if (ui.detail && !ui.isPractice) {
    playPositions.set(ui.detail.job_id, ui.activePlayMs);
  }
  stopPlaybackTicker();
  if (!ui.isPractice) api.stopPlayback().catch(() => {});
  ui.view = "list";
  ui.isPractice = false;
  ui.menu = null;
  ui.aiOpen = false;
  ui.helpOpen = false;
  ui.deleteDialogOpen = false;
  state.snapshot = await api.getSnapshot().catch(() => state.snapshot!);
  render();
  return;
}

export async function onOpenJob(_state: ReviewState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  if (jobId) await selectJob(jobId);
  return;
}

export async function onContinueJob(_state: ReviewState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  if (jobId) await selectJob(jobId, true);
  return;
}

export async function onToggleMarkedOnly(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  ui.showMarkedOnly = !ui.showMarkedOnly;
  render();
  // Keys must not act on a passage the filter just hid.
  if (ui.selectedTurnIndex !== null && !root.querySelector(`.rev-turn[data-turn-index="${ui.selectedTurnIndex}"]`)) {
    ui.selectedTurnIndex = null;
    ui.selectedWordRange = null;
    render();
  }
  return;
}

export async function onOpenSpeechPage(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  render();
  await api.openSpeechPage(el.dataset.page as "speech-files" | "models").catch((e) => showError(String(e)));
  return;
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
    showError(String(e));
  }
  return;
}

export async function onOpenDelete(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  ui.deleteDialogOpen = true;
  render();
  root.querySelector<HTMLElement>('[data-action="cancel-delete"]')?.focus({ preventScroll: true });
  return;
}

export async function onCancelDelete(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.deleteDialogOpen = false;
  render();
  return;
}

export async function onConfirmDelete(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  if (!ui.detail) return;
  const id = ui.detail.job_id;
  ui.deleteDialogOpen = false;
  stopPlaybackTicker();
  try {
    state.snapshot = await api.deleteJob(id);
    ui.detail = null;
    ui.selectedJobId = null;
    ui.view = "list";
    ui.aiOpen = false;
    showToast({ message: "Interview deleted.", iconName: "trash-2" });
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onRenameJob(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  if (!ui.detail) return;
  const input = document.getElementById("rev-rename-input") as HTMLInputElement | null;
  const nextName = input?.value.trim() ?? "";
  if (!nextName) {
    showError("Enter a name for this interview.");
    return;
  }
  ui.menu = null;
  try {
    ui.detail = await api.renameJob(ui.detail.job_id, nextName);
    state.snapshot = await api.getSnapshot();
    showToast({ message: `Renamed to ${nextName}.`, iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
  return;
}
