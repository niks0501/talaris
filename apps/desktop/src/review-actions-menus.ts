import { plainError } from "./plain.ts";
import type { ReviewAction } from "./review-actions";
import { api } from "./api";
import { forInterview, suggestSummary } from "./ask-ai";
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
  showToast,
  toggleMenu,
} from "./review-screen";
import { root, type ReviewState } from "./review-state";

export function onToggleHelp(state: ReviewState): void {
  const { ui } = state;
  if (ui.helpOpen) closeHelp();
  else openGuide();
}

export function onDismissGuideHint(state: ReviewState): void {
  const { ui } = state;
  ui.guideHint = false;
  renderKeepingDrafts();
  focusAction("toggle-help");
}

export function onGuide(state: ReviewState, _el: HTMLElement, action: ReviewAction): void {
  const { ui } = state;
  if (!ui.guide) return;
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
}

export function onMenuFmt(_state: ReviewState, el: HTMLElement): void {
  toggleMenu({ type: "fmt" }, el);
}

export function onMenuMore(_state: ReviewState, el: HTMLElement): void {
  toggleMenu({ type: "more" }, el);
}

export function onMenuSpeaker(_state: ReviewState, el: HTMLElement): void {
  const idx = Number(el.dataset.turnIndex);
  if (!Number.isNaN(idx)) toggleMenu({ type: "speaker", turnIndex: idx }, el);
}

export async function onToggleAi(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  ui.chapterNote = null;
  ui.aiOpen = !ui.aiOpen;
  if (ui.aiOpen) {
    if (ui.detail) forInterview(ui.ask, ui.detail.job_id);
    ui.matchAsideOpen = false;
    ui.helpOpen = false;
    if (ui.themeTable) ui.themeTable.proofPackOpen = false;
  }
  render();
  if (ui.aiOpen) await asking.open(ui.detail && askMark(ui.detail.job_id));
  else focusAskButton();
}

export async function onShowAnswered(state: ReviewState): Promise<void> {
  clearToast();
  if (state.answeredJob) await openAsk(state.answeredJob);
}

export async function onAsk(_state: ReviewState, el: HTMLElement, action: ReviewAction): Promise<void> {
  await asking.action(action, el);
}

export function onSummarize(): void {
  const field = () => root.querySelector<HTMLInputElement>("#ask-own");
  const input = field();
  if (!input) return;
  suggestSummary(input, asking.typed);
  field()?.focus();
}

export async function onCopyDetails(state: ReviewState, el: HTMLElement): Promise<void> {
  // WHY: A confirmation would replace a toast that still offers Undo.
  const undoing = state.ui.toast?.actionId === "toast-undo";
  try {
    const res = await api.copyPrivately(el.dataset.line ?? "");
    if (!res.ok) showToast({ message: res.message.plain, isError: true });
    else if (!undoing) showToast({ message: "Details copied", iconName: "copy" });
  } catch (e) {
    showToast({ message: plainError(e).plain, isError: true });
  }
}

export async function onToastUndo(state: ReviewState): Promise<void> {
  const fn = state.undoAction;
  if (fn) {
    try {
      await fn();
    } catch (e) {
      showError("Undo did not finish", plainError(e));
    }
  }
}
