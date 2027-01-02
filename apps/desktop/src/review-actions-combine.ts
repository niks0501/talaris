import { plainError } from "./plain.ts";
import { api } from "./api";
import { importedMessage } from "./panel-view";
import type { ReviewAction } from "./review-actions";
import { render, showError, showToast } from "./review-screen";
import { type ReviewState } from "./review-state";
import type { ReviewUiState } from "./review-view";
import {
  isCombinableJob,
  moveVoiceNote,
  multiImportCombinedText,
  multiImportErrorHeading,
  runSeparateImport,
  unreadVoiceNote,
  type VoiceNoteSender,
} from "./voice-notes";

export function resetSelectMode(ui: ReviewUiState): void {
  ui.selectMode = false;
  ui.selectedJobIds = [];
  ui.combineNameDraft = "";
}

export function onToggleSelectMode(state: ReviewState): void {
  const { ui } = state;
  if (ui.combineBusy) return;
  if (!state.snapshot || state.snapshot.jobs.length < 2) {
    resetSelectMode(ui);
    render();
    return;
  }
  const next = !ui.selectMode;
  resetSelectMode(ui);
  ui.selectMode = next;
  render();
}

export function onToggleSelectJob(state: ReviewState, el: HTMLElement): void {
  const { ui } = state;
  const jobId = el.dataset.jobId;
  if (!jobId || !ui.selectMode || ui.combineBusy || !state.snapshot) return;
  const job = state.snapshot.jobs.find((j) => j.job_id === jobId);
  if (!job || !isCombinableJob(job)) return;
  const current = ui.selectedJobIds ?? [];
  ui.selectedJobIds = current.includes(jobId)
    ? current.filter((id) => id !== jobId)
    : [...current, jobId];
  render();
}

export async function onCombineSelected(state: ReviewState): Promise<void> {
  const { ui } = state;
  const ids = ui.selectedJobIds ?? [];
  if (ids.length < 2 || !state.snapshot || ui.combineBusy) return;
  const customName = ui.combineNameDraft?.trim() || null;
  ui.combineBusy = true;
  render();
  try {
    state.snapshot = await api.combineRecordings(ids, true, customName);
    resetSelectMode(ui);
    showToast({
      message: `Combined ${ids.length} recordings. Originals kept.`,
      iconName: "circle-check",
    });
  } catch (e) {
    showError("The recordings were not combined", plainError(e));
  } finally {
    ui.combineBusy = false;
    render();
  }
}

export function onRevImportMove(state: ReviewState, el: HTMLElement, action: ReviewAction): void {
  const { ui } = state;
  if (!ui.multiImport || ui.multiImportBusy) return;
  const idx = Number(el.dataset.index);
  if (!Number.isInteger(idx)) return;
  const to = action === "rev-import-move-up" ? idx - 1 : idx + 1;
  ui.multiImport = {
    ...ui.multiImport,
    notes: moveVoiceNote(ui.multiImport.notes, idx, to),
  };
  render();
}

export function onRevImportSender(state: ReviewState, el: HTMLElement): void {
  const { ui } = state;
  if (!ui.multiImport || ui.multiImportBusy) return;
  const idx = Number(el.dataset.index);
  const sender = el.dataset.sender as VoiceNoteSender | undefined;
  if (!Number.isInteger(idx) || !ui.multiImport.notes[idx]) return;
  if (sender !== "participant" && sender !== "me") return;
  ui.multiImport = {
    ...ui.multiImport,
    notes: ui.multiImport.notes.map((n, i) => (i === idx ? { ...n, sender } : n)),
  };
  render();
}

export async function onRevImportKeepSeparate(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot || !ui.multiImport || ui.multiImportBusy) return;
  const notes = ui.multiImport.notes;
  if (notes.length === 0) return;
  ui.multiImportBusy = true;
  render();
  try {
    const { imported, failures, summary } = await runSeparateImport(
      notes,
      async (path) => {
        state.snapshot = await api.importAudio(path, true);
      },
    );
    ui.multiImport = null;
    if (imported > 0 && summary) {
      showToast({
        message: importedMessage(state.snapshot!, summary),
        iconName: "circle-check",
      });
    } else {
      render();
    }
    const firstFailure = failures[0];
    if (firstFailure) {
      showError("The audio did not import", firstFailure.error);
    }
  } finally {
    ui.multiImportBusy = false;
    render();
  }
}

export async function onRevImportCombine(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!ui.multiImport || ui.multiImport.notes.length === 0 || ui.multiImportBusy) return;
  const { notes, nameDraft } = ui.multiImport;
  ui.multiImportBusy = true;
  render();
  try {
    const customName = nameDraft.trim() || null;
    const result = await api.importVoiceNotes(
      notes.map((n) => ({ path: n.path, sender: n.sender })),
      true,
      customName,
    );
    state.snapshot = result.snapshot;
    ui.multiImport = null;
    if (result.joined_count > 0) {
      showToast({
        message: importedMessage(result.snapshot, multiImportCombinedText(notes, result.joined_count)),
        iconName: "circle-check",
      });
    } else {
      render();
    }
    const firstFailure = result.failures[0];
    if (firstFailure) {
      const f = unreadVoiceNote(firstFailure.file_name, firstFailure.message, firstFailure.reason);
      showError("The audio did not import", f.message);
    }
  } catch (e) {
    showError(multiImportErrorHeading(notes), plainError(e));
  } finally {
    ui.multiImportBusy = false;
    render();
  }
}

export function onRevImportCancel(state: ReviewState): void {
  const { ui } = state;
  if (ui.multiImportBusy) return;
  ui.multiImport = null;
  render();
}
