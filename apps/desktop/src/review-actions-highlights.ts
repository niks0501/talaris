import { api } from "./api";
import type { ExcerptsRequest } from "./types";
import { plainError } from "./plain.ts";
import { chosenPassages, excerptsRequest, newPicks, type Picks, selectedWords, selectionKey } from "./review-highlights";
import { goToTurn } from "./review-listening";
import { refreshJob } from "./review-quotes";
import { render, reviewGated, showToast } from "./review-screen";
import { root, state, ui } from "./review-state";
import { studyRedactions } from "./review-view";

/** The request for what is chosen now, and everything that would make its preview out of date. */
function wanted(picks: Picks): { request: ExcerptsRequest; key: string } | null {
  const d = ui.detail;
  if (!d || !state.snapshot) return null;
  const { items, stale } = chosenPassages(d, picks.picked);
  if (!items.length || stale.length) return null;
  const request = excerptsRequest(d, items, studyRedactions(ui, d.job_id));
  const key = JSON.stringify([
    request,
    items.map(item => item.text),
    (state.snapshot.settings.my_words ?? []).filter(word => word.hidden).map(word => word.text),
    d.highlights.map(h => h.hidden),
  ]);
  return { request, key };
}

/** Runs before each draw: drops what no longer belongs and asks for a fresh preview. */
export function syncHighlights(): void {
  const picks = ui.picks;
  if (!picks) return;
  const d = ui.detail;
  if (reviewGated() || ui.view !== "detail" || ui.isPractice || !d?.has_raw_transcript || picks.jobId !== d.job_id) {
    delete ui.picks;
    return;
  }
  if (ui.study || ui.whoOpen || ui.aiOpen || ui.helpOpen || ui.matchAsideOpen || ui.chapterNote || ui.copyingJobId) {
    picks.open = false;
  }
  const want = picks.open ? wanted(picks) : null;
  const key = want?.key ?? "";
  if (key === picks.asked) return;
  Object.assign(picks, { asked: key, preview: null, error: null, failed: null });
  if (!want) return;
  const current = () => ui.picks === picks && picks.asked === key;
  void api.getExcerpts(picks.jobId, want.request).then(
    preview => {
      if (!current()) return;
      picks.preview = preview;
      render();
    },
    (e: unknown) => {
      if (!current()) return;
      picks.error = plainError(e);
      render();
    },
  );
}

export function openHighlights(): void {
  const d = ui.detail;
  if (!d?.has_raw_transcript || ui.isPractice || ui.study || ui.whoOpen || ui.view !== "detail") return;
  Object.assign(ui, { menu: null, aiOpen: false, helpOpen: false, matchAsideOpen: false, chapterNote: null, copyingJobId: null });
  ui.picks ??= newPicks(d.job_id);
  ui.picks.open = true;
  render();
  root.querySelector<HTMLElement>('[data-action="close-highlights"]')?.focus({ preventScroll: true });
}

export function closeHighlights(): void {
  if (ui.picks) ui.picks.open = false;
  render();
  root.querySelector<HTMLElement>('[data-action="open-highlights"]')?.focus({ preventScroll: true });
}

function choose(key: string | undefined, keep?: boolean): void {
  const picks = ui.picks;
  if (!picks || !key) return;
  if (keep ?? !picks.picked.has(key)) picks.picked.add(key);
  else picks.picked.delete(key);
  picks.stopped = null;
  render();
}

export function addSelectedWords(): void {
  const range = selectedWords(ui);
  if (ui.detail && range) choose(selectionKey(ui.detail, range) ?? undefined, true);
}

/** Goes to the passage, holding selected words so that Play replays only them. */
export async function showHighlight(_state: unknown, el: HTMLElement): Promise<void> {
  const { turnIndex, word, last } = el.dataset;
  await goToTurn(Number(turnIndex), last ? { first: Number(word), last: Number(last) } : null);
  if (word) root.querySelector(`.rev-word[data-word-index="${word}"]`)?.scrollIntoView({ block: "center" });
}

export const toggleHighlight = (_state: unknown, el: HTMLElement) => choose(el.dataset.passage);
export const addHighlight = (_state: unknown, el: HTMLElement) => choose(el.dataset.passage, true);
export const removeHighlight = (_state: unknown, el: HTMLElement) => choose(el.dataset.passage, false);

export async function copyHighlights(): Promise<void> {
  const picks = ui.picks;
  const want = picks && wanted(picks);
  if (!picks?.preview || !want || want.key !== picks.asked) {
    render();
    return;
  }
  const shown = picks.preview;
  picks.stopped = null;
  picks.failed = null;
  try {
    const res = await api.copyExcerpts(picks.jobId, want.request, shown);
    if (res.ok) {
      showToast({ message: "Copied privately. Paste it yourself.", iconName: "copy" });
    } else if (res.changed) {
      Object.assign(picks, { stopped: res.message, asked: "", preview: null });
      await refreshJob(picks.jobId);
      render();
    } else {
      picks.failed = res.message;
      render();
    }
  } catch (e) {
    picks.failed = plainError(e);
    render();
  }
}
