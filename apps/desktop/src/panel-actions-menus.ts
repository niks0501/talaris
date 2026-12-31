import { api } from "./api";
import { openMenu, refreshInputDevices, refreshModels, render, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { type PanelMenuKind, type PanelTab } from "./panel-view";

export async function onOpenMenu(_state: PanelState, _el: HTMLElement, action: string): Promise<void> {
  if (action === "menu-mic") void refreshInputDevices();
  const kind = action.replace("menu-", "") as NonNullable<PanelMenuKind>;
  openMenu(kind);
  return;
}

export async function onTab(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  ui.tab = el.dataset.tab as PanelTab;
  ui.sub = [];
  ui.savedDismissed = true;
  ui.capturingShortcut = null;
  ui.shortcutError = null;
  if (ui.tab === "set") {
    void refreshModels();
    void refreshInputDevices();
  }
  render();
  return;
}

export async function onBack(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.sub.pop();
  ui.copyFailedMessage = null;
  render();
  return;
}

export async function onOpenReview(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const jobId = el.dataset.jobId ?? ui.selectedJobId ?? undefined;
  await api.openReviewWindow(jobId).catch((e) => {
    ui.problemMessage = String(e);
    render();
  });
  return;
}

export async function onGoAi(state: PanelState): Promise<void> {
  const { ui } = state;
  if (!ui.selectedJobId) return;
  await api.openReviewWindow(ui.selectedJobId, true).catch((e) => {
    showToast({ message: String(e) });
  });
  return;
}
