import { plain, plainError } from "./plain.ts";
import { api } from "./api";
import { exportWithFormat, handlePrivateCopy, loadSelectedDetail, render } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { type ExportFormat } from "./types";

export async function onQuickExport(_state: PanelState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  const format = (el.dataset.format ?? "docx") as ExportFormat;
  if (jobId) await exportWithFormat(jobId, format);
}

export async function onExportPrimary(state: PanelState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  if (!ui.selectedJobId) return;
  const job = state.snapshot.jobs.find((j) => j.job_id === ui.selectedJobId);
  const fmt = job?.last_export_format ?? state.snapshot.settings.last_export_format;
  await exportWithFormat(ui.selectedJobId, fmt);
}

export async function onExportFormat(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.selectedJobId) return;
  const fmt = (el.dataset.format ?? "docx") as ExportFormat;
  await exportWithFormat(ui.selectedJobId, fmt);
}

export async function onGoQuotes(state: PanelState): Promise<void> {
  const { ui } = state;
  if (!ui.selectedJobId) return;
  ui.copyFailedMessage = null;
  ui.sub.push("quotes");
  render();
  await loadSelectedDetail(ui.selectedJobId).catch((e) => {
    ui.problemMessage = { heading: plain("This interview did not open"), message: plainError(e) };
  });
  render();
}

export async function onCopyQuote(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.selectedJobId) return;
  const index = Number(el.dataset.highlightIndex);
  try {
    const quote = await api.getCodedQuote(ui.selectedJobId, index);
    await handlePrivateCopy(quote, index);
  } catch (e) {
    ui.problemMessage = { heading: plain("The quote was not copied"), message: plainError(e) };
    render();
  }
}

export async function onRetryCopy(state: PanelState): Promise<void> {
  const { ui } = state;
  if (ui.copyFailedText) {
    await handlePrivateCopy(ui.copyFailedText, ui.pendingCopyQuoteIndex);
  }
}

export async function onCopyAll(state: PanelState): Promise<void> {
  const { ui } = state;
  if (!ui.selectedJobId) return;
  try {
    const text = await api.getJobTextPreview(ui.selectedJobId, "txt");
    await handlePrivateCopy(text, null);
  } catch (e) {
    ui.problemMessage = { heading: plain("The quotes were not copied"), message: plainError(e) };
    render();
  }
}
