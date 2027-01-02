import { type Excerpts, type ExcerptsRequest, formatClock } from "./api.ts";
import { coveredWords, momentsFromMarks } from "./check-quotes.ts";
import { detailsButton } from "./details.ts";
import { icon } from "./icons.ts";
import { escapeHtml } from "./panel-view.ts";
import type { Plain } from "./plain.ts";
import type { ReviewUiState } from "./review-view.ts";
import type { JobDetailDto, TurnDto } from "./types.ts";

/** Passages chosen to copy from the open recording. Nothing of this is saved. */
export interface Picks {
  jobId: string;
  open: boolean;
  /** Passages by when they sound, so an edit that reshapes one loses it. */
  picked: Set<string>;
  /** What the preview on screen, or on its way, was asked for. */
  asked: string;
  preview: Excerpts | null;
  error: Plain | null;
  /** Why the last Copy copied nothing because the words changed. */
  stopped: Plain | null;
  /** Windows refused the copy; `text` is what to copy by hand. */
  failed: { message: Plain; text: string } | null;
}

export const newPicks = (jobId: string): Picks =>
  ({ jobId, open: true, picked: new Set(), asked: "", preview: null, error: null, stopped: null, failed: null });

export const passageKey = (turn: TurnDto): string => `${turn.start_ms}-${turn.end_ms}`;

/** The chosen passages in spoken order, and the choices that no longer name exactly one. */
export function chosenPassages(d: JobDetailDto, picked: ReadonlySet<string>): { turns: TurnDto[]; stale: string[] } {
  const named = (key: string) => d.turns.filter(turn => passageKey(turn) === key).length;
  return {
    turns: d.turns.filter(turn => picked.has(passageKey(turn)) && named(passageKey(turn)) === 1),
    stale: [...picked].filter(key => named(key) !== 1),
  };
}

export function excerptsRequest(d: JobDetailDto, turns: TurnDto[], hidden: string[]): ExcerptsRequest {
  const covered = turns.flatMap(turn => [...coveredWords(d, { first: turn.first_word, last: turn.last_word }).keys()]);
  return {
    picked: turns.map(turn => [turn.start_ms, turn.end_ms]),
    hidden,
    covered: covered.flatMap(index => {
      const word = d.words?.[index];
      return word ? [[word.start_ms, word.end_ms] as [number, number]] : [];
    }),
  };
}

export function highlightsButton(ui: ReviewUiState): string {
  if (ui.isPractice) return "";
  const count = ui.picks?.picked.size ?? 0;
  return `<button class="btn btn-sm btn-quiet" data-action="open-highlights" aria-pressed="${Boolean(ui.picks?.open)}">${icon("bookmark")}Highlights${count ? ` (${count})` : ""}</button>`;
}

export function highlightPick(turn: TurnDto, ui: ReviewUiState): string {
  if (!ui.picks?.open) return "";
  const key = passageKey(turn);
  return `<label class="ask-pick"><input type="checkbox" data-action="toggle-highlight" id="hl-pick-${turn.index}" data-passage="${key}"${ui.picks.picked.has(key) ? " checked" : ""} /><span>Highlight</span><span class="sr-only"> the passage at ${formatClock(turn.start_ms)}</span></label>`;
}

function markedRows(d: JobDetailDto, picks: Picks): string {
  const moments = momentsFromMarks(d);
  if (!moments.length) return "";
  const rows = moments.map(moment => {
    const turn = d.turns.find(t => t.index === moment.turn_index);
    if (!turn) return "";
    const added = picks.picked.has(passageKey(turn));
    const at = formatClock(moment.time_ms);
    return `<div class="row"><div class="grow">Marked at ${at}</div>
      <button class="btn btn-sm btn-quiet" data-action="highlight-show" data-turn-index="${turn.index}" aria-label="Show the passage marked at ${at}">Show</button>
      <button class="btn btn-sm" data-action="highlight-add" data-passage="${passageKey(turn)}" aria-label="Add the passage marked at ${at}"${added ? " disabled" : ""}>${added ? "Added" : "Add"}</button></div>`;
  }).join("");
  return `<p class="section-label">Your marks</p><div class="plate plate-stack">${rows}</div>`;
}

function chosenRows(d: JobDetailDto, picks: Picks): string {
  if (!picks.picked.size) return `<p class="study-note">Tick Highlight beside a passage in the transcript.</p>`;
  const { turns, stale } = chosenPassages(d, picks.picked);
  const remove = (key: string, at: string) =>
    `<button class="btn btn-sm btn-quiet" data-action="highlight-remove" data-passage="${key}" aria-label="Remove the passage at ${at}">Remove</button>`;
  const rows = turns.map(turn => {
    const at = formatClock(turn.start_ms);
    return `<div class="row"><div class="grow">Passage at ${at}</div>
      <button class="btn btn-sm btn-quiet" data-action="highlight-show" data-turn-index="${turn.index}" aria-label="Show the passage at ${at}">Show</button>${remove(passageKey(turn), at)}</div>`;
  });
  const lost = stale.map(key => {
    const at = formatClock(Number(key.split("-")[0]));
    return `<div class="row"><div class="grow" role="alert">The passage at ${at} changed. Remove it, then choose it again.</div>${remove(key, at)}</div>`;
  });
  return `<div class="plate plate-stack">${[...rows, ...lost].join("")}</div>`;
}

function previewBlock(d: JobDetailDto, picks: Picks): string {
  const alert = (message: Plain) =>
    `<p class="study-note" role="alert">${escapeHtml(message.plain)}</p>${detailsButton("copy text", message)}`;
  const stopped = picks.stopped ? alert(picks.stopped) : "";
  if (!picks.picked.size || chosenPassages(d, picks.picked).stale.length) return stopped;
  if (picks.error) return stopped + alert(picks.error);
  if (!picks.preview) return `${stopped}<p class="study-note" role="status">Preparing the preview\u2026</p>`;
  const failed = picks.failed
    ? `<div class="rev-copy-refusal">${alert(picks.failed.message)}${
        picks.failed.text
          ? `<textarea readonly rows="6" aria-label="Text kept visible after copy failure">${escapeHtml(picks.failed.text)}</textarea>`
          : ""
      }</div>`
    : "";
  return `${stopped}<p class="section-label">Preview</p>
    <div class="plate study-preview"><pre class="study-lines" tabindex="0" aria-label="Text that will be copied">${escapeHtml(picks.preview.text)}</pre></div>
    <p class="study-note">Check for names before pasting. Other apps can read the clipboard.</p>${failed}`;
}

export function renderHighlightsSheet(ui: ReviewUiState): string {
  const d = ui.detail;
  const picks = ui.picks;
  if (ui.view !== "detail" || !d || !picks?.open || picks.jobId !== d.job_id) return "";
  const ready = picks.preview && !chosenPassages(d, picks.picked).stale.length;
  return `<aside class="glass thick rev-side" aria-label="Highlights">
    <div class="rev-side-head">
      <h2>Highlights</h2>
      <button class="round round-sm" data-action="close-highlights" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">
      <p class="study-note">Kept only while this recording is open. Leaving it clears them.</p>
      ${markedRows(d, picks)}
      <p class="section-label">Chosen passages</p>
      ${chosenRows(d, picks)}
      ${previewBlock(d, picks)}
    </div>
    <div class="rev-side-footer">
      <span class="grow"></span>
      <button class="btn btn-primary" data-action="highlight-copy"${ready ? "" : " disabled"}>${icon("copy")}Copy</button>
    </div>
  </aside>`;
}
