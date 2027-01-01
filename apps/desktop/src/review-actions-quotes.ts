import { plainError, plain, type Plain } from "./plain.ts";
import { api } from "./api";
import { unclearOver } from "./check-quotes";
import { goToTurn, labelPassage, playPassage, refreshSuggestionsForTurn, startPlaybackTicker } from "./review-listening";
import { cantTell, markUnclear, quotePassage, removeQuote, soundsRight, wordsBetween } from "./review-quotes";
import { clearToast, render, showError, showToast } from "./review-screen";
import { root, type ReviewState } from "./review-state";

export async function onSoundsRight(): Promise<void> {
  await soundsRight();
}

export async function onQuotePassage(): Promise<void> {
  await quotePassage();
}

export async function onCantTell(_state: ReviewState, el: HTMLElement): Promise<void> {
  await cantTell(Number(el.dataset.pair ?? 0));
}

export async function onCantTellSelection(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const turnIdx = Number(el.dataset.turnIndex);
  const input = document.getElementById("rev-fix-input") as HTMLTextAreaElement | null;
  if (!input) return;
  const turn = ui.detail?.turns.find((t) => t.index === turnIdx);
  if (turn && input.value !== turn.text) {
    ui.fixDraftText = unclearOver(input.value, input.selectionStart, input.selectionEnd);
    render();
    return;
  }
  await markUnclear(turnIdx, wordsBetween(turnIdx, input.selectionStart, input.selectionEnd));
}

export async function onJumpPin(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail || !ui.detail.has_audio) return;
  const turnIdx = Number(el.dataset.turnIndex);
  const offsetMs = Number(el.dataset.offsetMs ?? 0);
  if (!Number.isNaN(turnIdx)) {
    await goToTurn(turnIdx);
    await playPassage();
  } else if (!ui.isPractice) {
    await api.replayMark(ui.detail.job_id, offsetMs).catch((e) => showError("The recording did not play", plainError(e)));
    startPlaybackTicker(Math.max(0, offsetMs - 5000), 10_000);
  }
}

export function onShowFinish(): void {
  clearToast();
  render();
  const page = root.querySelector<HTMLElement>(".rev-scroll");
  if (page) page.scrollTop = 0;
}

export async function onUnlockHighlight(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const hlIdx = Number(el.dataset.highlightIndex);
  try {
    ui.detail = await api.setHighlightChecked(ui.detail.job_id, hlIdx, false);
    showToast({ message: "Quote unlocked.", iconName: "rotate-ccw" });
  } catch (e) {
    showError("The quote was not unlocked", plainError(e));
  }
}

export async function onAddLabel(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const turnIdx = Number(el.dataset.turnIndex);
  const label = (el.dataset.label ?? "").trim();
  const turn = ui.detail.turns.find((t) => t.index === turnIdx);
  if (!turn || !label) return;
  try {
    if (!(await labelPassage(turnIdx, label))) return;
    showToast({ message: `Added label ${label}.`, iconName: "circle-check" });
  } catch (e) {
    showError("The label was not saved", plainError(e));
  }
}

export async function onRemoveLabel(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const hlIdx = Number(el.dataset.highlightIndex);
  const label = (el.dataset.label ?? "").trim();
  if (!label) return;
  try {
    ui.detail = await api.moveQuoteLabel(ui.detail.job_id, hlIdx, label, null);
    if (ui.selectedTurnIndex !== null) await refreshSuggestionsForTurn(ui.selectedTurnIndex);
    render();
  } catch (e) {
    showError("The label was not saved", plainError(e));
  }
}

export function onToggleHiding(state: ReviewState, el: HTMLElement): void {
  const { ui } = state;
  const turnIdx = Number(el.dataset.turnIndex);
  ui.hidingTurn = ui.hidingTurn === turnIdx ? null : turnIdx;
  render();
  root.querySelector<HTMLElement>('[data-action="toggle-hiding"]')?.focus();
}

export async function onToggleHiddenWord(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const word = Number(el.dataset.wordIndex);
  try {
    ui.detail = await api.toggleHiddenWord(ui.detail.job_id, Number(el.dataset.highlightIndex), word);
    render();
    root.querySelector<HTMLElement>(`[data-action="toggle-hidden-word"][data-word-index="${word}"]`)?.focus();
  } catch (e) {
    showError("The hidden word was not changed", plainError(e));
  }
}

export async function onRemoveHighlight(_state: ReviewState, el: HTMLElement): Promise<void> {
  await removeQuote(Number(el.dataset.highlightIndex), "Quote removed.");
}

export async function onCopyQuote(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const jobId = ui.detail.job_id;
  const hlIdx = Number(el.dataset.highlightIndex);
  const refuse = (message: Plain, text: string | null = null) => {
    ui.copyRefusal = { jobId, highlightIndex: hlIdx, message, text };
    render();
    root.querySelector(".rev-copy-refusal")?.scrollIntoView({ block: "nearest" });
  };
  try {
    const q = await api.getCodedQuote(jobId, hlIdx);
    const res = await api.copyPrivately(q);
    if (res.ok) showToast({ message: "Copied coded quote.", iconName: "copy" });
    else refuse(plain("Windows did not accept the copy. Select the text below and press Ctrl+C."), q);
  } catch (e) {
    refuse(plainError(e));
  }
}
