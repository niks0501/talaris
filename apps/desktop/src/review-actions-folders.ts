import { api } from "./api";
import { folderNameById, validateClientFolderName } from "./folders";
import { syncSearchScopeFolder } from "./library-search";
import { plainError } from "./plain.ts";
import { reviewSearch } from "./review-actions-search";
import { render, showError, showToast } from "./review-screen";
import { root, type ReviewState } from "./review-state";

export function onOpenNewFolder(state: ReviewState): void {
  const { ui } = state;
  ui.folderModal = {
    draft: "",
    error: null,
    focus: true,
    returnFocusAction: "open-new-folder",
  };
  render();
}

export function onCancelNewFolder(state: ReviewState): void {
  const { ui } = state;
  const returnAction = ui.folderModal?.returnFocusAction ?? "open-new-folder";
  ui.folderModal = null;
  render();
  root.querySelector<HTMLElement>(`[data-action="${returnAction}"]`)?.focus({ preventScroll: true });
}

export async function onCreateNewFolder(state: ReviewState): Promise<void> {
  const { ui } = state;
  const modal = ui.folderModal;
  if (!modal || modal.busy) return;
  const folders = state.snapshot?.folders ?? [];
  const validation = validateClientFolderName(modal.draft, folders);
  if (validation) {
    modal.error = validation;
    render();
    document.getElementById("rev-folder-name-input")?.focus({ preventScroll: true });
    return;
  }
  const name = modal.draft.trim();
  modal.busy = true;
  modal.error = null;
  render();
  try {
    await api.createFolder(name);
    const returnAction = modal.returnFocusAction ?? "open-new-folder";
    ui.folderModal = null;
    state.snapshot = await api.getSnapshot();
    showToast({ message: `Created ${name}.`, iconName: "folder" });
    root.querySelector<HTMLElement>(`[data-action="${returnAction}"]`)?.focus({ preventScroll: true });
  } catch (e) {
    modal.busy = false;
    modal.error = plainError(e).plain;
    render();
    document.getElementById("rev-folder-name-input")?.focus({ preventScroll: true });
  }
}

export function onOpenFolderView(state: ReviewState, el: HTMLElement): void {
  const folderId = el.dataset.folderId;
  if (!folderId) return;
  state.ui.openFolderId = folderId;
  state.ui.renamingFolderId = null;
  state.ui.folderRenameDraft = "";
  const folder = (state.snapshot?.folders ?? []).find((f) => f.id === folderId) ?? null;
  if (state.ui.search) syncSearchScopeFolder(state.ui.search, folder);
  render();
  if (state.ui.search?.query.trim()) void reviewSearch.runNow();
}

export function onCloseFolderView(state: ReviewState): void {
  state.ui.openFolderId = null;
  state.ui.renamingFolderId = null;
  state.ui.folderRenameDraft = "";
  if (state.ui.search) syncSearchScopeFolder(state.ui.search, null);
  render();
  if (state.ui.search?.query.trim()) void reviewSearch.runNow();
}

export function onStartRenameFolder(state: ReviewState): void {
  const { ui } = state;
  const folder = state.snapshot?.folders?.find((f) => f.id === ui.openFolderId);
  if (!folder) return;
  ui.renamingFolderId = folder.id;
  ui.folderRenameDraft = folder.name;
  ui.focusFolderRename = true;
  render();
}

export function onCancelRenameFolder(state: ReviewState): void {
  const { ui } = state;
  ui.renamingFolderId = null;
  ui.folderRenameDraft = "";
  ui.focusFolderRename = false;
  render();
  root.querySelector<HTMLElement>('[data-action="folder-rename-start"]')?.focus({ preventScroll: true });
}

export async function onSaveRenameFolder(state: ReviewState): Promise<void> {
  const { ui } = state;
  const folderId = ui.renamingFolderId;
  if (!folderId || !state.snapshot) return;
  const folders = (state.snapshot.folders ?? []).filter((f) => f.id !== folderId);
  const draft = ui.folderRenameDraft ?? "";
  const validation = validateClientFolderName(draft, folders);
  if (validation) {
    showError("The folder was not renamed", { plain: validation });
    return;
  }
  const previous = state.snapshot.folders?.find((f) => f.id === folderId);
  const nextName = draft.trim();
  try {
    await api.renameFolder(folderId, nextName);
    ui.renamingFolderId = null;
    ui.folderRenameDraft = "";
    ui.focusFolderRename = false;
    state.snapshot = await api.getSnapshot();
    const undo =
      previous && previous.name !== nextName
        ? async () => {
            await api.renameFolder(folderId, previous.name);
            state.snapshot = await api.getSnapshot();
            showToast({ message: `Restored ${previous.name}.`, iconName: "rotate-ccw" });
            if (ui.search?.query.trim()) void reviewSearch.runNow();
          }
        : undefined;
    showToast(
      undo
        ? { message: `Renamed to ${nextName}.`, iconName: "folder", actionLabel: "Undo", actionId: "toast-undo" }
        : { message: `Renamed to ${nextName}.`, iconName: "folder" },
      undo,
    );
    if (ui.search?.query.trim()) void reviewSearch.runNow();
  } catch (e) {
    showError("The folder was not renamed", plainError(e));
  }
}

export async function onDeleteFolder(state: ReviewState): Promise<void> {
  const { ui } = state;
  const folder = state.snapshot?.folders?.find((f) => f.id === ui.openFolderId);
  if (!folder) return;
  try {
    const affectedIds = await api.deleteFolder(folder.id);
    ui.openFolderId = null;
    ui.renamingFolderId = null;
    ui.folderRenameDraft = "";
    state.snapshot = await api.getSnapshot();
    if (ui.search?.scopeFolderId === folder.id) syncSearchScopeFolder(ui.search, null);
    const removed = { ...folder };
    const undo = async () => {
      await api.restoreFolder(removed, affectedIds);
      state.snapshot = await api.getSnapshot();
      showToast({ message: `Restored ${removed.name}.`, iconName: "rotate-ccw" });
      if (ui.search?.query.trim()) void reviewSearch.runNow();
    };
    showToast(
      {
        message: `Removed folder ${removed.name}. Recordings stay on this PC.`,
        iconName: "folder",
        actionLabel: "Undo",
        actionId: "toast-undo",
      },
      undo,
    );
    if (ui.search?.query.trim()) void reviewSearch.runNow();
  } catch (e) {
    showError("The folder was not removed", plainError(e));
  }
}

export async function onReviewMoveJobToFolder(
  state: ReviewState,
  jobId: string,
  nextFolderId: string | null,
): Promise<void> {
  const snapshot = state.snapshot;
  if (!snapshot) return;
  const job = snapshot.jobs.find((j) => j.job_id === jobId);
  if (!job) return;
  const previousFolderId = job.folder_id ?? null;
  if (previousFolderId === nextFolderId) return;
  try {
    await api.moveJobsToFolder([jobId], nextFolderId);
    state.snapshot = await api.getSnapshot();
    const targetName = nextFolderId ? folderNameById(state.snapshot.folders, nextFolderId) : null;
    const undo = async () => {
      await api.moveJobsToFolder([jobId], previousFolderId);
      state.snapshot = await api.getSnapshot();
      showToast({ message: "Moved back.", iconName: "rotate-ccw" });
      if (state.ui.search?.query.trim()) void reviewSearch.runNow();
    };
    showToast(
      {
        message: targetName ? `Moved to ${targetName}.` : "Removed from folder.",
        iconName: "folder",
        actionLabel: "Undo",
        actionId: "toast-undo",
      },
      undo,
    );
    if (state.ui.search?.query.trim()) void reviewSearch.runNow();
  } catch (e) {
    showError("The recording was not moved", plainError(e));
  }
}

export async function onRemoveJobFromFolder(state: ReviewState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  if (!jobId) return;
  await onReviewMoveJobToFolder(state, jobId, null);
}
