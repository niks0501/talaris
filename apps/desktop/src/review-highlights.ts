import { formatClock } from "./api.ts";
import { coveredWords, markedTurn } from "./check-quotes.ts";
import { detailsButton } from "./details.ts";
import { icon } from "./icons.ts";
import { escapeHtml } from "./panel-view.ts";
import type { Plain } from "./plain.ts";
import type { ReviewUiState } from "./review-view.ts";
import type { ExcerptsDto, ExcerptsRequest, JobDetailDto, RangeDto, TurnDto } from "./types.ts";

/** Passages and selected words chosen to copy from the open recording. Nothing of this is saved. */
export interface Picks {
  jobId: string;
  open: boolean;
  /** Passages and `words:` runs by when they sound, so an edit that reshapes one loses it. */
  picked: Set<string>;
  /** What the preview on screen, or on its way, was asked for. */
  asked: string;
  preview: ExcerptsDto | null;
  error: Plain | null;
  /** Why the last Copy copied nothing because the words changed. */
  stopped: Plain | null;
  /** Why Windows did not take the copy. */
  failed: Plain | null;
}

export const newPicks = (jobId: string): Picks =>
  ({ jobId, open: true, picked: new Set(), asked: "", preview: null, error: null, stopped: null, failed: null });

export const passageKey = (turn: TurnDto): string => `${turn.start_ms}-${turn.end_ms}`;

const WORDS = "words:";

/** One chosen passage or run of words, as it stands now. */
export interface Chosen {
  key: string;
  /** The passage it starts in. */
  turn: TurnDto;
  first: number;
  last: number;
  start_ms: number;
  end_ms: number;
  text: string;
}

/** What a key names now, or null when it no longer names exactly one thing. */
function resolve(d: JobDetailDto, key: string): Chosen | null {
  if (!key.startsWith(WORDS)) {
    const [turn, twin] = d.turns.filter(t => passageKey(t) === key);
    return turn && !twin
      ? { key, turn, first: turn.first_word, last: turn.last_word, start_ms: turn.start_ms, end_ms: turn.end_ms, text: turn.text }
      : null;
  }
  const [start_ms = -1, end_ms = -1] = key.slice(WORDS.length).split("-").map(Number);
  const [first, otherFirst] = d.words?.filter(w => w.start_ms === start_ms) ?? [];
  const [last, otherLast] = d.words?.filter(w => w.end_ms === end_ms) ?? [];
  if (!first || otherFirst || !last || otherLast || first.index > last.index) return null;
  const turn = d.turns.find(t => first.index >= t.first_word && first.index <= t.last_word);
  const text = d.words!.slice(first.index, last.index + 1).map(w => w.text).join(" ");
  return turn ? { key, turn, first: first.index, last: last.index, start_ms, end_ms, text } : null;
}

/** The choices in spoken order, and those that no longer name exactly one thing. */
export function chosenPassages(d: JobDetailDto, picked: ReadonlySet<string>): { items: Chosen[]; stale: string[] } {
  const items: Chosen[] = [];
  const stale: string[] = [];
  for (const key of picked) {
    const item = resolve(d, key);
    if (item) items.push(item);
    else stale.push(key);
  }
  items.sort((a, b) => a.first - b.first || a.last - b.last);
  return { items, stale };
}

export function excerptsRequest(d: JobDetailDto, items: Chosen[], hidden: string[]): ExcerptsRequest {
  const times = (words: boolean) =>
    items.filter(item => item.key.startsWith(WORDS) === words).map(item => [item.start_ms, item.end_ms] as [number, number]);
  const covered = items.flatMap(item => [...coveredWords(d, { first: item.first, last: item.last }).keys()]);
  return {
    picked: times(false),
    selected: times(true),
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

/** The key for the words selected in Review, or null when times cannot name them apart. */
export function selectionKey(d: JobDetailDto, range: RangeDto): string | null {
  const turn = d.turns.find(t => t.first_word === range.first && t.last_word === range.last);
  if (turn) return passageKey(turn);
  const first = d.words?.[range.first];
  const last = d.words?.[range.last];
  const key = first && last ? `${WORDS}${first.start_ms}-${last.end_ms}` : "";
  return key && resolve(d, key) ? key : null;
}

/** The words selected in the transcript right now, if any. */
export function selectedWords(ui: ReviewUiState): RangeDto | null {
  const turn = ui.detail?.turns.find(t => t.index === ui.selectedTurnIndex);
  const range = ui.selectedWordRange;
  return turn && range && range.first <= turn.last_word && range.last >= turn.first_word ? range : null;
}

function addWords(ui: ReviewUiState, d: JobDetailDto, picks: Picks): string {
  const range = selectedWords(ui);
  if (!range) return "";
  const key = selectionKey(d, range);
  if (!key) return `<p class="study-note">These words cannot be told apart by time. Tick the passage instead.</p>`;
  const added = picks.picked.has(key);
  return `<button class="btn btn-sm" data-action="highlight-words"${added ? " disabled" : ""}>${added ? "Selected words added" : "Add selected words"}</button>`;
}

function markedRows(d: JobDetailDto, picks: Picks): string {
  if (!d.marks.length) return "";
  const rows = d.marks.map((mark, n) => {
    const turn = markedTurn(d, mark.offset_ms);
    if (!turn) return "";
    const heard = d.words?.find(w => w.index >= turn.first_word && w.end_ms > mark.offset_ms)?.index;
    const added = picks.picked.has(passageKey(turn));
    const at = formatClock(mark.offset_ms);
    return `<div class="row"><div class="grow">Marked at ${at}</div>
      <button class="btn btn-sm btn-quiet" data-action="highlight-show" data-mark="${n}" data-turn-index="${turn.index}" data-word="${heard ?? ""}" aria-label="Show the passage marked at ${at}">Show</button>
      <button class="btn btn-sm" data-action="highlight-add" data-passage="${passageKey(turn)}" aria-label="Add the passage marked at ${at}"${added ? " disabled" : ""}>${added ? "Added" : "Add"}</button></div>`;
  }).join("");
  return `<p class="section-label">Your marks</p><div class="plate plate-stack">${rows}</div>`;
}

function chosenRows(d: JobDetailDto, picks: Picks): string {
  if (!picks.picked.size) return `<p class="study-note">Tick Highlight beside a passage, or select words in the transcript.</p>`;
  const { items, stale } = chosenPassages(d, picks.picked);
  const noun = (key: string) => (key.startsWith(WORDS) ? "words" : "passage");
  const remove = (key: string, at: string) =>
    `<button class="btn btn-sm btn-quiet" data-action="highlight-remove" data-passage="${key}" aria-label="Remove the ${noun(key)} at ${at}">Remove</button>`;
  const rows = items.map(({ key, turn, first, last, start_ms }) => {
    const at = formatClock(start_ms);
    const words = key.startsWith(WORDS) ? ` data-word="${first}" data-last="${last}"` : "";
    return `<div class="row"><div class="grow">${key.startsWith(WORDS) ? "Words" : "Passage"} at ${at}</div>
      <button class="btn btn-sm btn-quiet" data-action="highlight-show" data-turn-index="${turn.index}"${words} aria-label="Show the ${noun(key)} at ${at}">Show</button>${remove(key, at)}</div>`;
  });
  const lost = stale.map(key => {
    const at = formatClock(Number(key.replace(WORDS, "").split("-")[0]));
    const again = key.startsWith(WORDS) ? "them" : "it";
    return `<div class="row"><div class="grow" role="alert">The ${noun(key)} at ${at} changed. Remove ${again}, then choose ${again} again.</div>${remove(key, at)}</div>`;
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
    ? `<div class="rev-copy-refusal">${alert(picks.failed)}<p class="study-note">You can also select the text above and press Ctrl+C.</p></div>`
    : "";
  return `${stopped}<p class="section-label">Preview</p>
    <div class="plate study-preview"><pre class="study-lines" id="hl-preview" tabindex="0" aria-label="Text that will be copied">${escapeHtml(picks.preview.text)}</pre></div>
    <p class="study-note">Check for names before pasting. Other apps can read the clipboard.</p>${failed}`;
}

export function renderHighlightsSheet(ui: ReviewUiState): string {
  const d = ui.detail;
  const picks = ui.picks;
  if (ui.view !== "detail" || !d || !picks?.open || picks.jobId !== d.job_id) return "";
  const ready = picks.preview && !chosenPassages(d, picks.picked).stale.length;
  return `<aside class="glass thick rev-side hl-sheet" aria-label="Highlights">
    <div class="rev-side-head">
      <h2>Highlights</h2>
      <button class="round round-sm" data-action="close-highlights" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">
      <p class="study-note">Kept only while this recording is open. Leaving it clears them.</p>
      ${markedRows(d, picks)}
      <p class="section-label">Chosen</p>
      ${addWords(ui, d, picks)}
      ${chosenRows(d, picks)}
      ${previewBlock(d, picks)}
    </div>
    <div class="rev-side-footer">
      <span class="grow"></span>
      <button class="btn btn-primary" data-action="highlight-copy"${ready ? "" : " disabled"}>${icon("copy")}Copy</button>
    </div>
  </aside>`;
}
