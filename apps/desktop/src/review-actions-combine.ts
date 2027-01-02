import { plainError } from "./plain.ts";
import { api } from "./api";
import { importedMessage } from "./panel-view";
import type { ReviewAction } from "./review-actions";
import { render, showError, showToast } from "./review-screen";
import { type ReviewState } from "./review-state";
import { moveVoiceNote, multiImportLabels, unreadVoiceNote, type VoiceNoteSender } from "./voice-notes";

export function onToggleSelectMode(state: ReviewState): void {
  const { ui } = state;
  if (!state.snapshot || state.snapshot.jobs.length < 2) {
    ui.selectMode = false;
    ui.selectedJobIds = [];
    ui.combineNameDraft = "";
    render();
    return;
  }
  ui.selectMode = !ui.selectMode;
  ui.selectedJobIds = [];
  ui.combineNameDraft = "";
  render();
}

export function onToggleSelectJob(state: ReviewState, el: HTMLElement): void {
  const { ui } = state;
  const jobId = el.dataset.jobId;
  if (!jobId || !ui.selectMode || !state.snapshot) return;
  const job = state.snapshot.jobs.find((j) => j.job_id === jobId);
  if (!job || job.recording_status === "recording" || !job.has_audio || job.unreadable) return;
  const current = ui.selectedJobIds ?? [];
  ui.selectedJobIds = current.includes(jobId)
    ? current.filter((id) => id !== jobId)
    : [...current, jobId];
  render();
}

export async function onCombineSelected(state: ReviewState): Promise<void> {
  const { ui } = state;
  const ids = ui.selectedJobIds ?? [];
  if (ids.length < 2 || !state.snapshot) return;
  const customName = ui.combineNameDraft?.trim() || null;
  try {
    state.snapshot = await api.combineRecordings(ids, true, customName);
    ui.selectMode = false;
    ui.selectedJobIds = [];
    ui.combineNameDraft = "";
    showToast({
      message: `Combined ${ids.length} recordings. Originals kept.`,
      iconName: "circle-check",
    });
  } catch (e) {
    showError("The recordings were not combined", plainError(e));
  }
}

export function onRevImportMove(state: ReviewState, el: HTMLElement, action: ReviewAction): void {
  const { ui } = state;
  if (!ui.multiImport) return;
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
  if (!ui.multiImport) return;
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
  if (!state.snapshot || !ui.multiImport) return;
  const notes = ui.multiImport.notes;
  if (notes.length === 0) return;
  const labels = multiImportLabels(notes);
  let imported = 0;
  let firstError: ReturnType<typeof plainError> | null = null;
  for (const note of notes) {
    try {
      state.snapshot = await api.importAudio(note.path, true);
      imported += 1;
    } catch (e) {
      if (!firstError) firstError = plainError(e);
    }
  }
  ui.multiImport = null;
  if (imported > 0) {
    const noun = labels.showSenders
      ? (imported === 1 ? "note" : "notes")
      : (imported === 1 ? "recording" : "recordings");
    showToast({
      message: importedMessage(state.snapshot!, `Imported ${imported} ${noun}`),
      iconName: "circle-check",
    });
  } else {
    render();
  }
  if (firstError) {
    showError("The audio did not import", firstError);
  }
}

export async function onRevImportCombine(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!ui.multiImport || ui.multiImport.notes.length === 0) return;
  const { notes, nameDraft } = ui.multiImport;
  const labels = multiImportLabels(notes);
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
        message: importedMessage(
          result.snapshot,
          labels.showSenders
            ? `Joined ${result.joined_count} voice notes`
            : `Combined ${result.joined_count} recordings`,
        ),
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
    showError(
      labels.showSenders ? "The voice notes were not joined" : "The recordings were not combined",
      plainError(e),
    );
  }
}

export function onRevImportCancel(state: ReviewState): void {
  const { ui } = state;
  ui.multiImport = null;
  render();
}
