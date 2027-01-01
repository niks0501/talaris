import { plainError, plain } from "./plain.ts";
import type { ReviewAction } from "./review-actions";
import { api } from "./api";
import { addedFixes, wordToRemember } from "./check-quotes";
import { MAX_MY_WORDS, startsWithTitle } from "./my-words";
import { playPassage } from "./review-listening";
import {
  acceptCurrentWordMatch,
  openFixEditorForTurn,
  pickReading,
  playCurrentWordMatch,
  refuseCurrentWordMatch,
  takeEdited,
  undoFixes,
} from "./review-quotes";
import { clearToast, render, showError, showToast } from "./review-screen";
import { type ReviewState } from "./review-state";

export function onToggleMatchAside(state: ReviewState): void {
  const { ui } = state;
  ui.menu = null;
  ui.chapterNote = null;
  ui.matchAsideOpen = !ui.matchAsideOpen;
  if (ui.matchAsideOpen) {
    ui.aiOpen = false;
    ui.helpOpen = false;
    ui.matchIndex = 0;
  }
  render();
}

export async function onPlaySpecificMatch(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const startMs = Number(el.dataset.startMs ?? "0");
  const endMs = Number(el.dataset.endMs ?? "0");
  if (ui.detail) {
    await api.playWordMatch(ui.detail.job_id, startMs, endMs).catch((e) => showError("The recording did not play", plainError(e)));
  }
}

export async function onPlayCurrentMatch(): Promise<void> {
  await playCurrentWordMatch();
}

export async function onAcceptCurrentMatch(): Promise<void> {
  await acceptCurrentWordMatch();
}

export async function onRefuseCurrentMatch(): Promise<void> {
  await refuseCurrentWordMatch();
}

export async function onUndoWordMatch(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const matchId = el.dataset.matchId;
  if (matchId && ui.detail) {
    try {
      takeEdited(await api.undoAppliedWordMatch(ui.detail.job_id, matchId));
      showToast({ message: "Original word restored.", iconName: "rotate-ccw" });
    } catch (e) {
      showError("The original word was not restored", plainError(e));
    }
  }
}

export function onOpenFixWords(_state: ReviewState, el: HTMLElement): void {
  const turnIdx = Number(el.dataset.turnIndex);
  if (!Number.isNaN(turnIdx)) openFixEditorForTurn(turnIdx);
}

export function onCancelFix(state: ReviewState): void {
  const { ui } = state;
  ui.fixTurnIndex = null;
  delete ui.fixDraftText;
  render();
}

export async function onSaveFix(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  if (!ui.detail) return;
  const turnIdx = Number(el.dataset.turnIndex ?? ui.fixTurnIndex);
  const turn = ui.detail.turns.find((t) => t.index === turnIdx);
  const input = document.getElementById("rev-fix-input") as HTMLTextAreaElement | null;
  const nextText = (input?.value ?? ui.fixDraftText ?? "").trim();
  if (!turn || !nextText) {
    showError("The line was not saved", plain("A line cannot be empty."));
    return;
  }
  try {
    const fixesBefore = ui.detail.fixes ?? [];
    ui.detail = await api.replaceWords(ui.detail.job_id, turn.first_word, turn.last_word, nextText);
    const added = addedFixes(fixesBefore, ui.detail.fixes ?? []);
    const jobId = ui.detail.job_id;
    ui.fixTurnIndex = null;
    delete ui.fixDraftText;
    ui.selectedTurnIndex = turnIdx;
    ui.selectedWordRange = null;
    state.pendingWord = wordToRemember(turn.text, nextText, state.snapshot.settings.my_words ?? [], MAX_MY_WORDS);
    showToast(
      {
        message: "Words saved. Listen again before locking.",
        iconName: "rotate-ccw",
        ...(added.length > 0 ? { actionLabel: "Undo", actionId: "toast-undo" } : {}),
        ...(state.pendingWord
          ? { second: { label: `Add \u201c${state.pendingWord}\u201d to My words`, actionId: "add-my-word" } }
          : {}),
      },
      added.length > 0 ? () => undoFixes(jobId, added) : undefined,
      state.pendingWord ? 10_000 : undefined,
    );
    await playPassage();
  } catch (e) {
    showError("The line was not saved", plainError(e));
  }
}

export async function onAddMyWord(state: ReviewState): Promise<void> {
  if (!state.snapshot) return;
  const word = state.pendingWord;
  if (!word) return;
  state.pendingWord = null;
  try {
    state.snapshot = await api.saveSettings({
      ...state.snapshot.settings,
      my_words: [...(state.snapshot.settings.my_words ?? []), { text: word, hidden: startsWithTitle(word) }],
    });
    showToast(
      {
        message: `\u201c${word}\u201d is in My words.`,
        iconName: "circle-check",
        actionLabel: "Undo",
        actionId: "toast-undo",
      },
      async () => {
        const now = state.snapshot!;
        state.snapshot = await api.saveSettings({
          ...now.settings,
          my_words: (now.settings.my_words ?? []).filter((w) => w.text !== word),
        });
        clearToast();
        render();
      },
    );
  } catch (e) {
    showError("The word was not added", plainError(e));
  }
}

export async function onPickReading(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const turnIndex = Number(el.dataset.turnIndex);
  if (ui.selectedTurnIndex !== turnIndex) return;
  await pickReading(el.dataset.side === "second" ? "second" : "first", Number(el.dataset.pair ?? 0));
}

export async function onUndoFix(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const fixIdx = Number(el.dataset.fixIndex);
  if (Number.isNaN(fixIdx)) return;
  try {
    takeEdited(await api.undoFix(ui.detail.job_id, fixIdx));
    showToast({ message: "First words restored.", iconName: "rotate-ccw" });
  } catch (e) {
    showError("The change was not undone", plainError(e));
  }
}

export async function onMoveWordNext(state: ReviewState, el: HTMLElement, action: ReviewAction): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const turnIdx = Number(el.dataset.turnIndex);
  const direction = action === "move-word-next" ? "next" : "previous";
  const reverse = direction === "next" ? "previous" : "next";
  const jobId = ui.detail.job_id;
  try {
    ui.detail = await api.moveWords(jobId, turnIdx, direction, 1);
    showToast(
      {
        message: direction === "next" ? "Moved last word down." : "Moved first word back.",
        iconName: "rotate-ccw",
        actionLabel: "Undo",
        actionId: "toast-undo",
      },
      async () => {
        ui.detail = await api.moveWords(jobId, turnIdx, reverse, 1);
        clearToast();
        render();
      },
    );
  } catch (e) {
    showError("The words were not moved", plainError(e));
  }
}
