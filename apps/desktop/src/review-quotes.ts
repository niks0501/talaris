import { api } from "./api";
import {
  addedFixes,
  coveredWords,
  firstUnclearRangeInTurn,
  heldAfterEdit,
  isHeard,
  isSettled,
  openPairs,
  passageInHand,
  quoteCovering,
  reopenedQuotes,
  showsWholeLines,
  studyJudgement,
  turnNeedsSpeaker,
  turnWords,
  withPracticeQueue,
} from "./check-quotes";
import {
  askWhoIfWaiting,
  currentItem,
  currentPassage,
  goNext,
  playPassage,
  refreshSuggestionsForTurn,
  showHint,
  studyRefuses,
  studyTargetOn,
} from "./review-listening";
import { clearToast, render, showError, showToast } from "./review-screen";
import { ui } from "./review-state";
import { highlightRestoreMeta } from "./review-view";
import { studyDoneHint } from "./study-view";
import { type JobDetailDto } from "./types";

export async function soundsRight(): Promise<void> {
  const detail = ui.detail;
  if (!detail?.has_audio) return;
  const p = currentPassage();
  if (!p) {
    await goNext(null);
    return;
  }
  if (ui.playingTurn != null) {
    showHint("Listen to the end first.");
    return;
  }
  if (studyRefuses(p.turnIndex)) return;
  const item = currentItem();
  const turn = detail.turns.find((t) => t.index === p.turnIndex)!;
  const target = studyTargetOn(p.turnIndex);
  const quote = target ? target.quote : quoteCovering(detail, p);
  // Judging the passage locks every open quote inside it.
  const locks = detail.highlights.filter((h) => !h.checked && h.first >= p.first && h.last <= p.last);
  // A locked quote with a later difference is not done yet.
  const pairs = openPairs(detail, p);
  const may = target ? studyJudgement(detail, target) : null;
  if (may === "done" && pairs.length === 0) {
    showHint(studyDoneHint(target!));
    return;
  }
  if (!target && pairs.length === 0 && (quote ? quote.checked : isSettled(detail, p.first, p.last))) {
    await goNext(item);
    return;
  }
  if (!isHeard(detail, p.first, p.last)) {
    await playPassage();
    return;
  }
  if (may === "other-quote") {
    showHint("This would also lock another quote. Take the extra one out in the transcript first.");
    return;
  }
  if (pairs.length > 0) {
    const orThree = pairs.some((pair) => pair.words.length > 0) ? " Press 3 if you can\u2019t tell." : "";
    showHint(`Pick the word you heard first.${orThree}`);
    return;
  }
  if (locks.length > 0 && turnNeedsSpeaker(turn)) {
    ui.askingWhoForTurn = p.turnIndex;
    render();
    return;
  }
  try {
    if (ui.isPractice) {
      ui.detail = withPracticeQueue({
        ...detail,
        highlights: detail.highlights.map((h) => (locks.includes(h) ? { ...h, checked: true } : h)),
        checks: [...(detail.checks ?? []), { first: p.first, last: p.last }],
      });
    } else {
      ui.detail = await api.checkPassage(detail.job_id, p.first, p.last);
    }
  } catch (e) {
    showError(String(e));
    return;
  }
  ui.askingWhoForTurn = null;
  delete ui.hint;
  if (locks.length > 0) showToast({ message: "Quote locked.", iconName: "lock" });
  // Study cues stays on the passage just judged, so it can be added.
  if (ui.study) {
    ui.selectedWordRange = { first: p.first, last: p.last };
    render();
    return;
  }
  // With no quote or mark left, stay: the finish card says so.
  if (!ui.checkingSpots && !(ui.detail.queue ?? []).some((q) => q.kind !== "spot")) {
    ui.selectedWordRange = { first: p.first, last: p.last };
    // The card is at the top and the passage may be far down, so point to it.
    if (item && item.kind !== "spot") {
      showToast({
        message: "Nothing left to check in this interview.",
        iconName: "circle-check",
        actionLabel: "Show",
        actionId: "show-finish",
      });
    }
    render();
    return;
  }
  await goNext(item);
}

export async function removeQuote(index: number, message: string): Promise<void> {
  const detail = ui.detail;
  const hl = detail?.highlights.find((h) => h.index === index);
  if (!detail || !hl) return;
  // The opened quote is leaving, so it no longer names what the tools act on.
  if (ui.study && hl.id === ui.study.highlightId) ui.study.highlightId = null;
  if (ui.isPractice) {
    ui.detail = withPracticeQueue({ ...detail, highlights: detail.highlights.filter((h) => h !== hl) });
    showToast({ message, iconName: "rotate-ccw" });
    return;
  }
  const saved = { ...hl };
  const jobId = detail.job_id;
  try {
    ui.detail = await api.removeHighlight(jobId, index);
    // Hidden names belong to their quote, so they would otherwise return silently.
    const shownAgain = saved.hidden?.length ? " Its hidden names are no longer hidden." : "";
    showToast(
      { message: message + shownAgain, iconName: "rotate-ccw", actionLabel: "Undo", actionId: "toast-undo" },
      async () => {
        ui.detail = await api.restoreHighlight(
          jobId,
          saved.index,
          saved.first,
          saved.last,
          saved.checked,
          highlightRestoreMeta(saved),
        );
        clearToast();
        render();
      },
    );
  } catch (e) {
    showError(String(e));
  }
}

/** Q: quotes the passage in hand, or takes the quote back. */
export async function quotePassage(): Promise<void> {
  const detail = ui.detail;
  const p = currentPassage();
  if (!detail || !p) return;
  const turn = detail.turns.find((t) => t.index === p.turnIndex)!;
  if (studyRefuses(p.turnIndex, true)) return;
  // Study cues stays on the passage, so an earlier "Press Q" would outlive the quote.
  if (ui.study) delete ui.hint;
  const target = studyTargetOn(p.turnIndex);
  const existing = target ? target.quote : quoteCovering(detail, p);
  if (existing) {
    await removeQuote(existing.index, "Taken out of your quotes.");
    return;
  }
  let locked: boolean;
  try {
    if (ui.isPractice) {
      locked = isSettled(detail, p.first, p.last);
      const words = turnWords(detail, turn).filter((w) => w.index >= p.first && w.index <= p.last);
      ui.detail = withPracticeQueue({
        ...detail,
        highlights: [
          ...detail.highlights,
          {
            id: `practice-${p.first}-${p.last}`,
            index: Math.max(-1, ...detail.highlights.map((h) => h.index)) + 1,
            first: p.first,
            last: p.last,
            checked: locked,
            heard: isHeard(detail, p.first, p.last),
            labels: [],
            note: "",
            hidden: [],
            text: words.map((w) => w.text).join(" ") || turn.text,
            speaker: turn.speaker,
            participant_code: turn.participant_code,
            time_range: `${Math.floor(turn.start_ms / 1000)}s`,
          },
        ],
      });
    } else {
      ui.detail = await api.addHighlight(detail.job_id, p.first, p.last, false);
      locked = ui.detail.highlights.some((h) => h.checked && h.first <= p.first && h.last >= p.last);
      await refreshSuggestionsForTurn(p.turnIndex);
    }
  } catch (e) {
    showError(String(e));
    return;
  }
  if (locked) showToast({ message: "Quoted and locked. Add a label if you like.", iconName: "lock" });
  else if (!askWhoIfWaiting(p.turnIndex, p)) render();
  if (ui.playingTurn == null && !isHeard(ui.detail!, p.first, p.last)) await playPassage();
}

/** The words of a turn that a stretch of its text covers, a bare cursor counting its word. */
export function wordsBetween(turnIndex: number, from: number, to: number): number[] {
  const turn = ui.detail?.turns.find((t) => t.index === turnIndex);
  if (!ui.detail || !turn) return [];
  let start = 0;
  const hit: number[] = [];
  for (const w of turnWords(ui.detail, turn)) {
    const end = start + w.text.length;
    if (from === to ? from >= start && from <= end : start < to && end > from) hit.push(w.index);
    start = end + 1;
  }
  return hit;
}

/** Writes words nobody can make out as [unclear], keeping the passage heard. */
export async function markUnclear(turnIndex: number, words: number[]): Promise<void> {
  const detail = ui.detail;
  const turn = detail?.turns.find((t) => t.index === turnIndex);
  if (!detail || !turn || words.length === 0 || ui.isPractice) return;
  const p = passageInHand(detail, turnIndex, ui.selectedWordRange)!;
  const inside = words.every((w) => w >= p.first && w <= p.last);
  const jobId = detail.job_id;
  try {
    ui.detail = await api.markUnclear(
      jobId,
      inside ? p.first : turn.first_word,
      inside ? p.last : turn.last_word,
      words,
    );
    const added = addedFixes(detail.fixes ?? [], ui.detail.fixes ?? []);
    ui.fixTurnIndex = null;
    delete ui.fixDraftText;
    showToast(
      {
        message: "Written as [unclear].",
        iconName: "circle-check",
        ...(added.length > 0 ? { actionLabel: "Undo", actionId: "toast-undo" } : {}),
      },
      added.length > 0 ? () => undoFixes(jobId, added) : undefined,
    );
  } catch (e) {
    showError(String(e));
  }
}

/** Takes a transcript whose words an edit may have moved. */
export function takeEdited(next: JobDetailDto): void {
  if (ui.detail && ui.selectedTurnIndex !== null) {
    const held = heldAfterEdit(ui.detail, next, ui.selectedTurnIndex, ui.selectedWordRange);
    ui.selectedTurnIndex = held.turnIndex;
    ui.selectedWordRange = held.range;
  }
  ui.detail = next;
}

export async function undoFixes(jobId: string, indexes: number[]): Promise<void> {
  for (const index of indexes) takeEdited(await api.undoFix(jobId, index));
  clearToast();
  render();
}

/** The differences still open on the passage in hand, once it has been heard. */
function askedPairs() {
  const detail = ui.detail;
  const p = currentPassage();
  if (!detail || !p || ui.fixTurnIndex != null || !isHeard(detail, p.first, p.last)) return null;
  // Two quotes and no selection: the fallback passage is nobody's choice.
  if (studyTargetOn(p.turnIndex)?.refusal === "ambiguous") return null;
  const pairs = openPairs(detail, p);
  return pairs.length > 0 ? { p, pairs, whole: showsWholeLines(pairs, p) } : null;
}

/** 1 and 2: answers one pair, or every pair where both lines are shown whole. */
export async function pickReading(side: "first" | "second", at = 0): Promise<void> {
  const asked = askedPairs();
  if (!asked || !ui.detail) return;
  const jobId = ui.detail.job_id;
  const { p, whole } = asked;
  let { pairs } = asked;
  let last = p.last;
  try {
    do {
      const pair = pairs[whole ? 0 : at];
      if (!pair) break;
      // Writing the second reading once answers every window that heard it.
      for (const source of side === "first" ? pair.sources : pair.sources.slice(0, 1)) {
        const words = ui.detail.words?.length ?? 0;
        takeEdited(await api.chooseSecondListen(jobId, source.windowId, source.diffs, side, p.first, last));
        last += (ui.detail.words?.length ?? 0) - words;
      }
      pairs = openPairs(ui.detail, { first: p.first, last });
    } while (whole);
    ui.selectedWordRange = { first: p.first, last };
    delete ui.hint;
  } catch (e) {
    showError(String(e));
    return;
  }
  render();
}

/** 3: neither reading can be told apart. */
export async function cantTell(at = 0): Promise<void> {
  // Writing now would close the editor over what is typed in it.
  const asked = askedPairs();
  if (!asked || ui.selectedTurnIndex === null) return;
  const words = asked.whole ? asked.pairs.flatMap((p) => p.words) : (asked.pairs[at]?.words ?? []);
  await markUnclear(ui.selectedTurnIndex, words);
}

/** Takes what the background listen found, and says when it disagrees with a locked quote. */
export async function refreshJob(jobId: string): Promise<void> {
  const held = ui.detail;
  if (!held || ui.isPractice || held.job_id !== jobId) return;
  const next = await api.getJobDetail(jobId);
  // Something the student did meanwhile returned a newer copy.
  if (ui.detail !== held) return;
  const before = new Set(reopenedQuotes(held));
  const late = reopenedQuotes(next).some((id) => !before.has(id));
  ui.detail = next;
  if (late) {
    showToast({ message: "The second listen heard one word of your quote differently.", iconName: "quote" });
  }
  render();
}

export function openFixEditorForTurn(turnIndex: number, preselectWord?: number): void {
  if (!ui.detail || !ui.detail.has_audio || !(ui.fixWordsEnabled ?? true)) return;
  const turn = ui.detail.turns.find((t) => t.index === turnIndex);
  if (!turn) return;
  ui.selectedTurnIndex = turnIndex;
  const passage = currentPassage();
  // The editor would print the covered words.
  if (passage && coveredWords(ui.detail, passage).size > 0) {
    showHint("Listen to the end first.");
    return;
  }
  ui.fixTurnIndex = turnIndex;
  ui.fixDraftText = turn.text;
  render();
  const input = document.getElementById("rev-fix-input") as HTMLTextAreaElement | null;
  if (!input) return;
  input.focus({ preventScroll: true });
  const unclear = firstUnclearRangeInTurn(ui.detail, turn);
  if (preselectWord !== undefined) {
    const words = turnWords(ui.detail, turn);
    let offset = 0;
    for (const w of words) {
      if (w.index === preselectWord) {
        input.setSelectionRange(offset, offset + w.text.length);
        return;
      }
      offset += w.text.length + 1;
    }
  } else if (unclear) {
    input.setSelectionRange(unclear.charStart, unclear.charEnd);
  }
}

export async function playCurrentWordMatch(): Promise<void> {
  const matches = ui.detail?.word_matches ?? [];
  if (!ui.detail || matches.length === 0) return;
  const idx = Math.min(Math.max(0, ui.matchIndex ?? 0), matches.length - 1);
  const cur = matches[idx];
  if (!cur) return;
  const key = `${cur.entry.toLowerCase()}:${cur.first}-${cur.last}`;
  ui.matchPlaying = true;
  render();
  try {
    await api.playWordMatch(ui.detail.job_id, cur.start_ms, cur.end_ms);
    ui.matchHeard = { ...(ui.matchHeard ?? {}), [key]: true };
  } catch (e) {
    showError(String(e));
  } finally {
    ui.matchPlaying = false;
    render();
  }
}

export async function acceptCurrentWordMatch(): Promise<void> {
  const matches = ui.detail?.word_matches ?? [];
  if (!ui.detail || matches.length === 0) return;
  const idx = Math.min(Math.max(0, ui.matchIndex ?? 0), matches.length - 1);
  const cur = matches[idx];
  if (!cur) return;
  try {
    takeEdited(await api.applyWordMatch(ui.detail.job_id, cur.first, cur.last, cur.entry));
    ui.matchResults = [...(ui.matchResults ?? []), { entry: cur.entry, text: cur.text, accepted: true }];
    ui.matchIndex = Math.min(ui.matchIndex ?? 0, Math.max(0, (ui.detail.word_matches?.length ?? 1) - 1));
    render();
  } catch (e) {
    showError(String(e));
  }
}

export async function refuseCurrentWordMatch(): Promise<void> {
  const matches = ui.detail?.word_matches ?? [];
  if (!ui.detail || matches.length === 0) return;
  const idx = Math.min(Math.max(0, ui.matchIndex ?? 0), matches.length - 1);
  const cur = matches[idx];
  if (!cur) return;
  try {
    ui.detail = await api.refuseWordMatch(ui.detail.job_id, cur.first, cur.last, cur.entry);
    ui.matchResults = [...(ui.matchResults ?? []), { entry: cur.entry, text: cur.text, accepted: false }];
    ui.matchIndex = Math.min(ui.matchIndex ?? 0, Math.max(0, (ui.detail.word_matches?.length ?? 1) - 1));
    render();
  } catch (e) {
    showError(String(e));
  }
}

// On the document, because a passage in hand leaves focus on the body, outside the root.
