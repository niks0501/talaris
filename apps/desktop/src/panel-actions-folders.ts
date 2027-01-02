import { api } from "./api";
import { folderNameById, validateClientFolderName } from "./folders";
import { panelSearch } from "./panel-actions-search";
import { plain, plainError } from "./plain.ts";
import { render, setSnapshot, showToast } from "./panel-screen";
import { root, type PanelState } from "./panel-state";

export function onPanelNewFolderOpen(state: PanelState): void {
  const { ui } = state;
  ui.folderModal = {
    draft: "",
    error: null,
    focus: true,
    returnFocusAction: "panel-new-folder",
  };
  render();
}

export function onPanelNewFolderCancel(state: PanelState): void {
  const { ui } = state;
  const returnAction = ui.folderModal?.returnFocusAction ?? "panel-new-folder";
  ui.folderModal = null;
  render();
  root.querySelector<HTMLElement>(`[data-action="${returnAction}"]`)?.focus({ preventScroll: true });
}

export async function onPanelNewFolderCreate(state: PanelState): Promise<void> {
  const { ui } = state;
  const modal = ui.folderModal;
  if (!modal || modal.busy) return;
  const folders = state.snapshot?.folders ?? [];
  const validation = validateClientFolderName(modal.draft, folders);
  if (validation) {
    modal.error = validation;
    render();
    root.querySelector<HTMLInputElement>("#panel-folder-name-input")?.focus({ preventScroll: true });
    return;
  }
  const name = modal.draft.trim();
  modal.busy = true;
  modal.error = null;
  render();
  try {
    await api.createFolder(name);
    const returnAction = modal.returnFocusAction ?? "panel-new-folder";
    ui.folderModal = null;
    setSnapshot(await api.getSnapshot());
    showToast({ message: `Created ${name}`, iconName: "folder" });
    root.querySelector<HTMLElement>(`[data-action="${returnAction}"]`)?.focus({ preventScroll: true });
  } catch (e) {
    modal.busy = false;
    modal.error = plainError(e).plain;
    render();
    root.querySelector<HTMLInputElement>("#panel-folder-name-input")?.focus({ preventScroll: true });
  }
}

export async function onPanelMoveJobToFolder(
  state: PanelState,
  jobId: string,
  nextFolderId: string | null,
): Promise<void> {
  const { ui } = state;
  const snapshot = state.snapshot;
  if (!snapshot) return;
  const job = snapshot.jobs.find((j) => j.job_id === jobId);
  if (!job) return;
  const previousFolderId = job.folder_id ?? null;
  if (previousFolderId === nextFolderId) return;
  try {
    await api.moveJobsToFolder([jobId], nextFolderId);
    setSnapshot(await api.getSnapshot());
    const targetName = nextFolderId ? folderNameById(state.snapshot?.folders, nextFolderId) : null;
    ui.lastFolderUndo = { jobId, previousFolderId };
    showToast({
      message: targetName ? `Moved to ${targetName}` : "Removed from folder",
      iconName: "folder",
      actionLabel: "Undo",
      actionId: "panel-undo-folder",
    });
    if (ui.search?.query.trim()) void panelSearch.runNow();
  } catch (e) {
    ui.problemMessage = { heading: plain("The recording was not moved"), message: plainError(e) };
    render();
  }
}

export async function onPanelUndoFolder(state: PanelState): Promise<void> {
  const { ui } = state;
  const undo = ui.lastFolderUndo;
  if (!undo) return;
  ui.lastFolderUndo = null;
  try {
    await api.moveJobsToFolder([undo.jobId], undo.previousFolderId);
    setSnapshot(await api.getSnapshot());
    showToast({ message: "Moved back", iconName: "rotate-ccw" });
    if (ui.search?.query.trim()) void panelSearch.runNow();
  } catch (e) {
    ui.problemMessage = { heading: plain("The recording was not moved"), message: plainError(e) };
    render();
  }
}
