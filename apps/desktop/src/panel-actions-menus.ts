import { plain, plainError } from "./plain.ts";
import type { PanelAction } from "./panel-actions";
import { api } from "./api";
import { bestEffort } from "./best-effort";
import { openMenu, refreshInputDevices, refreshModels, render, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { type PanelMenuKind, type PanelTab } from "./panel-view";

export async function onClosePanel(state: PanelState): Promise<void> {
  if (state.closing) return;
  state.closing = true;
  try {
    await api.hidePanel();
  } catch (error) {
    state.closing = false;
    await bestEffort(Promise.reject(plainError(error)), "The panel may already be closing.");
  }
}

export function onOpenMenu(_state: PanelState, _el: HTMLElement, action: PanelAction): void {
  if (action === "menu-mic") void refreshInputDevices();
  const kind = action.replace("menu-", "") as NonNullable<PanelMenuKind>;
  openMenu(kind);
}

export function onTab(state: PanelState, el: HTMLElement): void {
  const { ui } = state;
  ui.tab = el.dataset.tab as PanelTab;
  ui.sub = [];
  ui.savedDismissed = true;
  ui.savedNotice = null;
  ui.savedNameDraft = "";
  ui.panelRenamingJobId = null;
  ui.panelRenameDraft = "";
  ui.capturingShortcut = null;
  ui.shortcutError = null;
  if (ui.tab === "set") {
    void refreshModels();
    void refreshInputDevices();
  }
  render();
}

export function onBack(state: PanelState): void {
  const { ui } = state;
  ui.sub.pop();
  ui.copyFailedMessage = null;
  ui.panelRenamingJobId = null;
  ui.panelRenameDraft = "";
  render();
}

export async function onOpenReview(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const jobId = el.dataset.jobId ?? ui.selectedJobId ?? undefined;
  await api.openReviewWindow(jobId).catch((e) => {
    ui.problemMessage = { heading: plain("Review did not open"), message: plainError(e) };
    render();
  });
}

export async function onCopyDetails(_state: PanelState, el: HTMLElement): Promise<void> {
  try {
    const res = await api.copyPrivately(el.dataset.line ?? "");
    showToast({ message: res.ok ? "Details copied" : res.message.plain });
  } catch (e) {
    showToast({ message: plainError(e).plain });
  }
}

export async function onGoAi(state: PanelState): Promise<void> {
  const { ui } = state;
  if (!ui.selectedJobId) return;
  await api.openReviewWindow(ui.selectedJobId, true).catch((e) => {
    const failure = plainError(e);
    showToast({ message: failure.plain, details: failure });
  });
}
