import { forInterview } from "./ask-ai";
import { focusAskButton, openAsk } from "./review-interviews";
import {
  askMark,
  asking,
  clearToast,
  closeHelp,
  focusAction,
  openGuide,
  render,
  renderKeepingDrafts,
  showError,
  showGuideStep,
  toggleMenu,
} from "./review-screen";
import { type ReviewState } from "./review-state";

export async function onToggleHelp(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (ui.helpOpen) closeHelp();
  else openGuide();
  return;
}

export async function onDismissGuideHint(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.guideHint = false;
  renderKeepingDrafts();
  focusAction("toggle-help");
  return;
}

export async function onGuide(state: ReviewState, _el: HTMLElement, action: string): Promise<void> {
  const { ui } = state;
  if (!(ui.guide)) return;
  const { step } = ui.guide;
  if (action === "guide-next" && step >= 2) {
    closeHelp();
    return;
  }
  ui.guide = {
    step: action === "guide-next" ? step + 1 : action === "guide-back" ? Math.max(0, step - 1) : step,
    all: action === "guide-all",
  };
  renderKeepingDrafts();
  if (ui.guide.all) focusAction("guide-return");
  else showGuideStep();
  return;
}

export async function onMenuFmt(_state: ReviewState, el: HTMLElement): Promise<void> {
  toggleMenu({ type: "fmt" }, el);
  return;
}

export async function onMenuMore(_state: ReviewState, el: HTMLElement): Promise<void> {
  toggleMenu({ type: "more" }, el);
  return;
}

export async function onMenuSpeaker(_state: ReviewState, el: HTMLElement): Promise<void> {
  const idx = Number(el.dataset.turnIndex);
  if (!Number.isNaN(idx)) toggleMenu({ type: "speaker", turnIndex: idx }, el);
  return;
}

export async function onToggleAi(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  ui.chapterNote = null;
  ui.aiOpen = !ui.aiOpen;
  if (ui.aiOpen) {
    // Bound before the first draw, so nothing of another interview is shown.
    if (ui.detail) forInterview(ui.ask, ui.detail.job_id);
    ui.matchAsideOpen = false;
    ui.helpOpen = false;
    if (ui.themeTable) ui.themeTable.proofPackOpen = false;
  }
  render();
  if (ui.aiOpen) await asking.open(ui.detail && askMark(ui.detail.job_id));
  else focusAskButton();
  return;
}

export async function onShowAnswered(state: ReviewState): Promise<void> {
  clearToast();
  if (state.answeredJob) await openAsk(state.answeredJob);
  return;
}

export async function onAsk(_state: ReviewState, el: HTMLElement, action: string): Promise<void> {
  await asking.action(action, el);
  return;
}

export async function onToastUndo(state: ReviewState): Promise<void> {
  const fn = state.undoAction;
  if (fn) {
    try {
      await fn();
    } catch (e) {
      showError(String(e));
    }
  }
  return;
}
