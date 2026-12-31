import { api } from "./api";
import { unclearOver } from "./check-quotes";
import { goToTurn, labelPassage, playPassage, refreshSuggestionsForTurn, startPlaybackTicker } from "./review-listening";
import { cantTell, markUnclear, quotePassage, removeQuote, soundsRight, wordsBetween } from "./review-quotes";
import { clearToast, render, showError, showToast } from "./review-screen";
import { root, type ReviewState } from "./review-state";

export async function onSoundsRight(): Promise<void> {
  await soundsRight();
  return;
}

export async function onQuotePassage(): Promise<void> {
  await quotePassage();
  return;
}

export async function onCantTell(_state: ReviewState, el: HTMLElement): Promise<void> {
  await cantTell(Number(el.dataset.pair ?? 0));
  return;
}

export async function onCantTellSelection(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const turnIdx = Number(el.dataset.turnIndex);
  const input = document.getElementById("rev-fix-input") as HTMLTextAreaElement | null;
  if (!input) return;
  const turn = ui.detail?.turns.find((t) => t.index === turnIdx);
  if (turn && input.value !== turn.text) {
    // Other edits are waiting, so the marker joins them and Save writes all.
    ui.fixDraftText = unclearOver(input.value, input.selectionStart, input.selectionEnd);
    render();
    return;
  }
  await markUnclear(turnIdx, wordsBetween(turnIdx, input.selectionStart, input.selectionEnd));
  return;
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
    await api.replayMark(ui.detail.job_id, offsetMs).catch((e) => showError(String(e)));
    startPlaybackTicker(Math.max(0, offsetMs - 5000), 10_000);
  }
  return;
}

export async function onShowFinish(): Promise<void> {
  clearToast();
  render();
  const page = root.querySelector<HTMLElement>(".rev-scroll");
  if (page) page.scrollTop = 0;
  return;
}

export async function onUnlockHighlight(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const hlIdx = Number(el.dataset.highlightIndex);
  try {
    ui.detail = await api.setHighlightChecked(ui.detail.job_id, hlIdx, false);
    showToast({ message: "Quote unlocked.", iconName: "rotate-ccw" });
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onFocusLabel(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const turnIdx = Number(el.dataset.turnIndex);
  if (!Number.isNaN(turnIdx)) {
    ui.selectedTurnIndex = turnIdx;
    await refreshSuggestionsForTurn(turnIdx);
    render();
    document.getElementById(`rev-label-input-${turnIdx}`)?.focus();
  }
  return;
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
    showError(String(e));
  }
  return;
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
    showError(String(e));
  }
  return;
}

export async function onToggleHiding(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const turnIdx = Number(el.dataset.turnIndex);
  ui.hidingTurn = ui.hidingTurn === turnIdx ? null : turnIdx;
  render();
  root.querySelector<HTMLElement>('[data-action="toggle-hiding"]')?.focus();
  return;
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
    showError(String(e));
  }
  return;
}

export async function onRemoveHighlight(_state: ReviewState, el: HTMLElement): Promise<void> {
  await removeQuote(Number(el.dataset.highlightIndex), "Quote removed.");
  return;
}

export async function onToggleHighlight(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const hlIdx = Number(el.dataset.highlightIndex);
  const hl = ui.detail.highlights.find((h) => h.index === hlIdx);
  if (!hl) return;
  const prevChecked = hl.checked;
  const jobId = ui.detail.job_id;
  try {
    ui.detail = await api.setHighlightChecked(jobId, hlIdx, !prevChecked);
    showToast(
      {
        message: !prevChecked ? "Quote marked checked." : "Quote unchecked.",
        iconName: "circle-check",
        actionLabel: "Undo",
        actionId: "toast-undo",
      },
      async () => {
        ui.detail = await api.setHighlightChecked(jobId, hlIdx, prevChecked);
        clearToast();
        render();
      },
    );
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onCopyQuote(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const jobId = ui.detail.job_id;
  const hlIdx = Number(el.dataset.highlightIndex);
  const refuse = (message: string, text: string | null = null) => {
    ui.copyRefusal = { jobId, highlightIndex: hlIdx, message, text };
    render();
    // The card can end under the floating player.
    root.querySelector(".rev-copy-refusal")?.scrollIntoView({ block: "nearest" });
  };
  try {
    const q = await api.getCodedQuote(jobId, hlIdx);
    const res = await api.copyPrivately(q);
    if (res.ok) showToast({ message: "Copied coded quote.", iconName: "copy" });
    else refuse("Windows did not accept the copy. Select the text below and press Ctrl+C.", q);
  } catch (e) {
    const reason = String(e);
    refuse(`${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`);
  }
  return;
}
