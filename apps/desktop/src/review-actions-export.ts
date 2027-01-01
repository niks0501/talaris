import { plainError } from "./plain.ts";
import { api } from "./api";
import { exportJobFormat, pickNotesFolder } from "./review-interviews";
import { render, showError, showToast } from "./review-screen";
import { root, type ReviewState } from "./review-state";
import { type ExportFormat } from "./types";
import { open } from "@tauri-apps/plugin-dialog";

export async function onExportPrimary(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  const fmt = ui.detail?.last_export_format ?? state.snapshot.settings.last_export_format;
  await exportJobFormat(fmt);
}

export async function onExportFormat(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const fmt = el.dataset.format as ExportFormat | undefined;
  ui.menu = null;
  if (fmt) await exportJobFormat(fmt);
}

export async function onPickNotesFolder(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  await pickNotesFolder();
}

export async function onOpenWebPage(_state: ReviewState, el: HTMLElement): Promise<void> {
  await api.openWebPage(el.dataset.page as "privacy" | "support").catch((e) => showError("The page did not open", plainError(e)));
}

export async function onOpenFolder(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  await api.openJobFolder().catch((e) => showError("The folder did not open", plainError(e)));
}

export function onExportPortable(state: ReviewState): void {
  const { ui } = state;
  ui.menu = null;
  if (!ui.detail) return;
  ui.aiOpen = false;
  ui.helpOpen = false;
  ui.matchAsideOpen = false;
  ui.chapterNote = null;
  ui.copyingJobId = ui.detail.job_id;
  render();
  root.querySelector<HTMLElement>('[data-action="copy-choose-folder"]')?.focus();
}

export function onCloseCopySheet(state: ReviewState): void {
  const { ui } = state;
  ui.copyingJobId = null;
  render();
}

export async function onCopyChooseFolder(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const dest = await open({ directory: true });
  if (typeof dest !== "string") return;
  try {
    const msg = await api.exportPortableJob(ui.detail.job_id, dest);
    ui.copyingJobId = null;
    showToast({ message: msg.plain, iconName: "folder" });
  } catch (e) {
    showError("The copy was not saved", plainError(e));
  }
}
