import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import {
  activeQueue,
  activeWordIndexAtMs,
  isSettled,
  nextInQueue,
  passageInHand,
  quoteInHand,
  studyTarget,
  turnNeedsSpeaker,
  withPracticeQueue,
} from "./check-quotes";
import { refreshJob } from "./review-quotes";
import { render, showError, showStudyError } from "./review-screen";
import { PASSAGE_TOP_PX, playPositions, reducedMotionQuery, root, state, ui } from "./review-state";
import { STUDY_PLAY_FAILED } from "./review-study";
import { STUDY_REFUSAL } from "./study-view";
import { type QueueItemDto } from "./types";

export function stopPlaybackTicker(): void {
  if (state.playTimer !== null) {
    window.clearInterval(state.playTimer);
    state.playTimer = null;
  }
  ui.isListening = false;
  ui.activeWordIndex = null;
  ui.playingTurn = null;
}

function findTurnAtMs(ms: number): number | null {
  if (!ui.detail || ui.detail.turns.length === 0) return null;
  const hit = ui.detail.turns.find((t) => ms >= t.start_ms && ms <= t.end_ms);
  if (hit) return hit.index;
  const prior = [...ui.detail.turns].reverse().find((t) => t.start_ms <= ms);
  return prior ? prior.index : ui.detail.turns[0].index;
}

function scrollActiveTurnIntoView(): void {
  if (ui.activeTurnIndex === null) return;
  const el = root.querySelector<HTMLElement>(`.rev-turn[data-turn-index="${ui.activeTurnIndex}"]`);
  el?.scrollIntoView({
    behavior: reducedMotionQuery.matches ? "auto" : "smooth",
    block: "center",
  });
}

export function startPlaybackTicker(startMs: number, stopAfterMs?: number, passage = false): void {
  stopPlaybackTicker();
  ui.isListening = true;
  ui.activePlayMs = Math.max(0, startMs);
  ui.activeTurnIndex = findTurnAtMs(ui.activePlayMs);
  const startedAt = Date.now();
  const initialMs = ui.activePlayMs;
  const maxDuration = ui.detail?.duration_ms ?? 0;

  render();
  // A passage is already where the student is looking.
  if (!passage) scrollActiveTurnIntoView();

  state.playTimer = window.setInterval(() => {
    if (!ui.isListening || !ui.detail) {
      stopPlaybackTicker();
      return;
    }
    const elapsed = Date.now() - startedAt;
    const nextMs = initialMs + elapsed;
    if (!passage && ((stopAfterMs !== undefined && elapsed >= stopAfterMs) || (maxDuration > 0 && nextMs >= maxDuration))) {
      ui.activePlayMs = Math.min(nextMs, maxDuration || nextMs);
      stopPlaybackTicker();
      void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
      render();
      return;
    }
    ui.activePlayMs = nextMs;
    playPositions.set(ui.detail.job_id, ui.activePlayMs);
    const nextTurn = findTurnAtMs(nextMs);
    const turnChanged = nextTurn !== ui.activeTurnIndex;
    ui.activeTurnIndex = nextTurn;
    const nextWord = ui.detail ? activeWordIndexAtMs(ui.detail, nextMs) : null;
    const wordChanged = nextWord !== ui.activeWordIndex;
    ui.activeWordIndex = nextWord;

    const timeEl = root.querySelector<HTMLElement>(".rev-player time");
    if (timeEl && ui.detail) {
      const formatMs = (ms: number) => {
        const sec = Math.floor(Math.max(0, ms) / 1000);
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        return h > 0
          ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
          : `${m}:${String(s).padStart(2, "0")}`;
      };
      timeEl.textContent = `${formatMs(ui.activePlayMs)} / ${formatMs(ui.detail.duration_ms)}`;
    }
    const playhead = root.querySelector<HTMLElement>(".rev-playhead");
    if (playhead && maxDuration > 0) {
      playhead.style.left = `${Math.max(0, Math.min(100, (ui.activePlayMs / maxDuration) * 100)).toFixed(2)}%`;
    }
    if (turnChanged) {
      root.querySelectorAll<HTMLElement>(".rev-turn").forEach((node) => {
        node.classList.toggle("is-now", Number(node.dataset.turnIndex) === ui.activeTurnIndex);
      });
      if (!passage) scrollActiveTurnIntoView();
    }
    if (wordChanged) {
      root.querySelectorAll<HTMLElement>(".rev-word").forEach((node) => {
        node.classList.toggle("is-now", Number(node.dataset.wordIndex) === ui.activeWordIndex);
      });
    }
  }, 80);
}

export async function refreshSuggestionsForTurn(turnIndex: number): Promise<void> {
  if (!ui.detail || ui.isPractice) {
    ui.suggestedLabels = [];
    return;
  }
  const turn = ui.detail.turns.find((t) => t.index === turnIndex);
  if (!turn) {
    ui.suggestedLabels = [];
    return;
  }
  const hl = quoteOnTurn(turnIndex);
  try {
    ui.suggestedLabels = await api.suggestLabels(hl?.text ?? turn.text, hl?.labels ?? []);
  } catch {
    ui.suggestedLabels = [];
  }
}

export function showHint(text: string): void {
  ui.hint = text;
  render();
}

export function dropPassage(): void {
  state.passageRun += 1;
  stopPlaybackTicker();
}

export function currentPassage() {
  if (!ui.detail || ui.selectedTurnIndex === null) return null;
  return passageInHand(ui.detail, ui.selectedTurnIndex, ui.selectedWordRange);
}

/** The quote labels, notes and removal act on: the one in the passage in hand. */
export function quoteOnTurn(turnIndex: number) {
  if (!ui.detail) return null;
  const target = studyTargetOn(turnIndex);
  if (target) return target.quote;
  const p = passageInHand(ui.detail, turnIndex, ui.selectedWordRange);
  return p ? quoteInHand(ui.detail, p) : null;
}

/** Nothing outside Study cues, where the ordinary choice of quote stands. */
export function studyTargetOn(turnIndex: number) {
  if (!ui.study || !ui.detail) return null;
  return studyTarget(ui.detail, turnIndex, ui.study.highlightId, ui.selectedWordRange);
}

/** Says why and returns true when Study cues must not act. `onQuote`: the tool adds, changes or removes one. */
export function studyRefuses(turnIndex: number, onQuote = false): boolean {
  const refusal = studyTargetOn(turnIndex)?.refusal;
  if (!refusal || (refusal === "covered" && !onQuote)) return false;
  showHint(STUDY_REFUSAL[refusal]);
  return true;
}

export function currentItem(): QueueItemDto | null {
  const p = currentPassage();
  if (!p) return null;
  const queue = ui.detail?.queue ?? [];
  return (
    queue.find((q) => q.first === p.first && q.last === p.last) ??
    queue.find((q) => q.first >= p.first && q.last <= p.last) ??
    null
  );
}

/**
 * A new quote over checked words waits, unlocked, while its speaker is unknown,
 * so ask here. True when it asked.
 */
export function askWhoIfWaiting(turnIndex: number, range: { first: number; last: number }): boolean {
  const detail = ui.detail;
  const turn = detail?.turns.find((t) => t.index === turnIndex);
  if (!detail || !turn || !turnNeedsSpeaker(turn) || !isSettled(detail, range.first, range.last)) return false;
  ui.askingWhoForTurn = turnIndex;
  render();
  return true;
}

/** Puts a label on the quote in the passage in hand, quoting it first if needed. */
export async function labelPassage(turnIndex: number, label: string): Promise<boolean> {
  const detail = ui.detail;
  const p = detail && passageInHand(detail, turnIndex, ui.selectedWordRange);
  if (!detail || !p || studyRefuses(turnIndex, true)) return false;
  const target = studyTargetOn(turnIndex);
  let hl = target ? target.quote : quoteInHand(detail, p);
  const isNew = !hl;
  if (!hl) {
    ui.detail = await api.addHighlight(detail.job_id, p.first, p.last, false);
    hl = quoteInHand(ui.detail, p);
  }
  if (!hl) return false;
  ui.detail = await api.moveQuoteLabel(detail.job_id, hl.index, null, label);
  await refreshSuggestionsForTurn(turnIndex);
  if (isNew) askWhoIfWaiting(turnIndex, p);
  return true;
}

/** Space: plays the passage in hand, or stops the one playing. */
export async function playPassage(): Promise<void> {
  const detail = ui.detail;
  const p = currentPassage();
  if (!detail?.has_audio || !p) return;
  // Stopping a clip is always allowed.
  if (ui.playingTurn == null && studyRefuses(p.turnIndex)) return;
  if (ui.playingTurn != null) {
    dropPassage();
    if (!ui.isPractice) await bestEffort(api.stopPlayback(), "Playback may already have stopped.");
    showHint("Stopped early, so it does not count as heard.");
    return;
  }
  state.landed = false;
  ui.hint = undefined;
  const run = ++state.passageRun;
  const startMs = Math.max(0, p.start_ms - 500);
  const started = () => {
    startPlaybackTicker(startMs, undefined, true);
    ui.playingTurn = p.turnIndex;
    render();
  };
  // A function, so the check is read again after each wait.
  const sounding = () => ui.playingTurn === p.turnIndex;
  const current = () => run === state.passageRun && ui.detail?.job_id === detail.job_id;
  try {
    if (ui.isPractice) {
      // No sound file stands behind the practice interview, so its clock does.
      started();
      await new Promise((done) => window.setTimeout(done, p.end_ms - startMs));
      if (!current() || !sounding()) return;
      stopPlaybackTicker();
      ui.detail = withPracticeQueue({
        ...ui.detail!,
        heard: [...(ui.detail!.heard ?? []), { first: p.first, last: p.last }],
      });
      render();
      return;
    }
    const id = await api.playPassage(detail.job_id, p.first, p.last);
    if (!current()) return;
    started();
    const result = await api.awaitPassage(id);
    if (!current()) {
      // This reply is dropped, and Review skips the event for its own command.
      if (result.completed) await refreshJob(detail.job_id);
      return;
    }
    const stillOurs = sounding();
    if (stillOurs) stopPlaybackTicker();
    if (result.completed && result.detail) ui.detail = result.detail;
    else if (stillOurs) ui.hint = "Stopped early, so it does not count as heard.";
    render();
    if (result.study_unsaved) {
      showStudyError(
        "Study cues could not save this replay. Check that the interview folder can be read and written, then play it again.",
      );
    }
  } catch (e) {
    if (!current()) return;
    stopPlaybackTicker();
    if (ui.study) showStudyError(STUDY_PLAY_FAILED);
    else showError(String(e));
  }
}

export function showTurn(turnIndex: number): void {
  const page = root.querySelector<HTMLElement>(".rev-scroll");
  const el = root.querySelector<HTMLElement>(`.rev-turn[data-turn-index="${turnIndex}"]`);
  if (!page || !el) return;
  page.scrollTop += el.getBoundingClientRect().top - page.getBoundingClientRect().top - PASSAGE_TOP_PX;
}

export async function goToTurn(turnIndex: number, range: { first: number; last: number } | null = null): Promise<void> {
  if (ui.playingTurn != null) {
    dropPassage();
    if (!ui.isPractice) await bestEffort(api.stopPlayback(), "Playback may already have stopped.");
  }
  ui.selectedTurnIndex = turnIndex;
  ui.selectedWordRange = range;
  ui.fixingBoundary = false;
  ui.hint = undefined;
  state.landed = false;
  state.tabReleased = false;
  await refreshSuggestionsForTurn(turnIndex);
  render();
  // "Marked moments only" may hide where Tab, Enter or a pin is going.
  if (ui.showMarkedOnly && !root.querySelector(`.rev-turn[data-turn-index="${turnIndex}"]`)) {
    ui.showMarkedOnly = false;
    render();
  }
  // Keys act on the passage, not on whichever button was pressed to get here.
  (document.activeElement as HTMLElement | null)?.blur();
  showTurn(turnIndex);
}

/** Takes the student to the quote they asked for, not what else waits on its line. */
export async function goToQuote(highlightIndex: number, firstWord: number): Promise<number | null> {
  const turn = ui.detail?.turns.find((t) => firstWord >= t.first_word && firstWord <= t.last_word);
  if (!turn) return null;
  const quote = ui.detail?.highlights.find((h) => h.index === highlightIndex);
  await goToTurn(turn.index, quote ? { first: quote.first, last: quote.last } : null);
  return turn.index;
}

/** Goes on to the item after `from` in the queue and plays it. */
export async function goNext(from: QueueItemDto | null = currentItem()): Promise<void> {
  const detail = ui.detail;
  if (!detail) return;
  if (!(detail.queue ?? []).some((q) => q.kind !== "spot")) ui.checkingSpots = true;
  const next = nextInQueue(activeQueue(detail, Boolean(ui.checkingSpots)), from);
  if (!next) {
    render();
    return;
  }
  // A turn with two items needs to say which one is in hand.
  const shared = (detail.queue ?? []).filter((q) => q.turn_index === next.turn_index).length > 1;
  await goToTurn(next.turn_index, shared ? { first: next.first, last: next.last } : null);
  await playPassage();
}

export async function tabOn(): Promise<void> {
  if (state.landed && currentItem()) await playPassage();
  else await goNext();
}

/** Enter: the words match the sound. */
