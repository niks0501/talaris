import { plain, plainError } from "./plain.ts";
import { api } from "./api";
import { loadSelectedDetail, render, setSnapshot, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { jobDisplayName } from "./panel-view";

async function renameAndOfferUndo(
  state: PanelState,
  jobId: string,
  nextName: string,
  dismissSaved: boolean,
): Promise<boolean> {
  const { ui } = state;
  const previousJob = state.snapshot?.jobs.find((j) => j.job_id === jobId);
  const previousName = previousJob ? jobDisplayName(previousJob) : "";
  try {
    const detail = await api.renameJob(jobId, nextName);
    if (ui.selectedJobId === jobId) ui.selectedDetail = detail;
    if (dismissSaved) {
      ui.savedDismissed = true;
      ui.savedNotice = null;
      ui.savedNameDraft = "";
      ui.focusSavedName = false;
    }
    ui.panelRenamingJobId = null;
    ui.panelRenameDraft = "";
    ui.focusPanelRename = false;
    setSnapshot(await api.getSnapshot());
    if (previousName && previousName !== nextName) {
      ui.lastRename = { jobId, previousName };
      showToast({
        message: `Named ${nextName}`,
        iconName: "circle-check",
        actionLabel: "Undo",
        actionId: "undo-rename",
      });
    } else {
      showToast({ message: `Named ${nextName}`, iconName: "circle-check" });
    }
    return true;
  } catch (e) {
    ui.problemMessage = { heading: plain("The recording was not renamed"), message: plainError(e) };
    render();
    return false;
  }
}

export async function onSavedNameSave(state: PanelState): Promise<void> {
  const { ui } = state;
  const jobId = ui.savedNotice?.jobId ?? state.snapshot?.recording.saved_job_id ?? null;
  if (!jobId) {
    onSavedNameKeep(state);
    return;
  }
  const nextName = (ui.savedNameDraft ?? "").trim();
  if (!nextName) return;
  await renameAndOfferUndo(state, jobId, nextName, true);
}

export async function onSavedNameUseChip(state: PanelState): Promise<void> {
  const { ui } = state;
  const notice = ui.savedNotice;
  if (!notice?.suggestedName) return;
  await renameAndOfferUndo(state, notice.jobId, notice.suggestedName, true);
}

export function onSavedNameKeep(state: PanelState): void {
  const { ui } = state;
  ui.savedDismissed = true;
  ui.savedNotice = null;
  ui.savedNameDraft = "";
  ui.focusSavedName = false;
  render();
}

export function onPanelRenameStart(state: PanelState): void {
  const { ui } = state;
  const job = state.snapshot?.jobs.find((j) => j.job_id === ui.selectedJobId);
  if (!job) return;
  ui.panelRenamingJobId = job.job_id;
  ui.panelRenameDraft = jobDisplayName(job);
  ui.focusPanelRename = true;
  render();
}

export async function onPanelRenameSave(state: PanelState): Promise<void> {
  const { ui } = state;
  const jobId = ui.panelRenamingJobId;
  if (!jobId) return;
  const nextName = (ui.panelRenameDraft ?? "").trim();
  if (!nextName) return;
  await renameAndOfferUndo(state, jobId, nextName, false);
}

export function onPanelRenameCancel(state: PanelState): void {
  const { ui } = state;
  ui.panelRenamingJobId = null;
  ui.panelRenameDraft = "";
  ui.focusPanelRename = false;
  render();
}

export async function onUndoRename(state: PanelState): Promise<void> {
  const { ui } = state;
  const last = ui.lastRename;
  if (!last) return;
  ui.lastRename = null;
  try {
    await api.renameJob(last.jobId, last.previousName);
    if (ui.selectedJobId === last.jobId) await loadSelectedDetail(last.jobId);
    setSnapshot(await api.getSnapshot());
    showToast({ message: `Restored ${last.previousName}`, iconName: "rotate-ccw" });
  } catch (e) {
    ui.problemMessage = { heading: plain("The recording was not renamed"), message: plainError(e) };
    render();
  }
}
