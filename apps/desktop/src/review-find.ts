import { hiddenFor } from "./ask-ai.ts";
import { coveredWords, isHeard, openPairs, passageInHand, showsWholeLines, turnWords } from "./check-quotes.ts";
import { icon } from "./icons.ts";
import type { Part } from "./review-draw.ts";
import type { ReviewUiState } from "./review-view.ts";
import type { AppSnapshotDto, JobDetailDto, TurnDto, WordDto } from "./types.ts";

export interface Hit {
  turn: number;
  first: number;
  last: number;
}

export function transcriptTurns(d: JobDetailDto, marked: boolean): TurnDto[] {
  if (!marked || !d.marks.length) return d.turns;
  return d.turns.filter(turn => d.marks.some(m =>
    turn.end_ms >= Math.max(0, m.offset_ms - 10_000) && turn.start_ms <= m.offset_ms + 10_000));
}

const fold = (text: string) => text.trim().replace(/\s+/gu, " ").normalize().toLowerCase();
const masked = (word: WordDto) => word.hidden || /\[(?:name|redacted)\]/iu.test(word.text);
const runs = (text: string) => fold(text).match(/[\p{Alphabetic}\p{N}]+/gu) ?? [];

/** Like My words, match names across punctuation and passage boundaries before filtering. */
function privateWords(d: JobDetailDto, terms: string[]): Set<number> {
  const blocked = new Set(d.highlights.flatMap(h => h.hidden));
  const words = d.words?.length ? d.words : d.turns.flatMap(turn => turnWords(d, turn));
  // WHY: Shared excerpts also mask addresses and phone numbers, including split numbers.
  const joined = words.map(w => w.text).join(" ");
  const numbers = [...joined.matchAll(/\d(?:[ ()-]*\d){6,}/g)];
  let offset = 0;
  let nextNumber = 0;
  for (const word of words) {
    const end = offset + word.text.length;
    let span = numbers[nextNumber];
    if (word.text.includes("@") || (span && span.index < end)) blocked.add(word.index);
    while (span && span.index + span[0].length <= end) span = numbers[++nextNumber];
    offset = end + 1;
  }
  if (!terms.length) return blocked;
  const tokens = words.flatMap(word => runs(word.text).map(text => ({ text, index: word.index, masked: masked(word) })));
  for (const term of terms) {
    const name = runs(term);
    if (!name.length) continue;
    for (let i = 0; i <= tokens.length - name.length; i++) {
      if (name.every((part, j) => tokens[i + j]?.masked || tokens[i + j]?.text === part)) {
        for (const token of tokens.slice(i, i + name.length)) blocked.add(token.index);
      }
    }
  }
  return blocked;
}

/** A hidden word breaks the line. Joining across a gap would invent a phrase. */
export function passageHits(turn: number, words: WordDto[], query: string, blocked: ReadonlySet<number>): Hit[] {
  const hits: Hit[] = [];
  const needle = fold(query);
  if (!needle) return hits;
  let text = "";
  let indices: number[] = [];
  const finish = () => {
    for (let from = text.indexOf(needle); from !== -1; from = text.indexOf(needle, from + needle.length)) {
      const first = indices[from];
      const last = indices[from + needle.length - 1];
      if (first !== undefined && last !== undefined) hits.push({ turn, first, last });
    }
    text = "";
    indices = [];
  };
  for (const word of words) {
    if (masked(word) || blocked.has(word.index)) {
      finish();
      continue;
    }
    const part = (text ? " " : "") + fold(word.text);
    text += part;
    for (let i = 0; i < part.length; i++) indices.push(word.index);
  }
  finish();
  return hits;
}

export function matches(snapshot: AppSnapshotDto, ui: ReviewUiState, d: JobDetailDto): Hit[] {
  const find = ui.find;
  if (!find?.query.trim() || find.jobId !== d.job_id) return [];
  const blocked = privateWords(d, [
    ...(snapshot.settings.my_words ?? []).filter(w => w.hidden).map(w => w.text),
    ...hiddenFor(ui.ask, d.job_id),
    ...(ui.studyHidden?.get(d.job_id) ?? []),
  ]);
  return transcriptTurns(d, ui.showMarkedOnly).flatMap(turn => {
    if (turn.index === ui.fixTurnIndex) return [];
    const passage = passageInHand(d, turn.index, null);
    const whole = { first: turn.first_word, last: turn.last_word };
    for (const i of coveredWords(d, whole).keys()) blocked.add(i);
    if (passage) {
      for (const i of coveredWords(d, passage).keys()) blocked.add(i);
      if (isHeard(d, passage.first, passage.last)) {
        const pairs = openPairs(d, passage);
        if (!showsWholeLines(pairs, passage)) {
          for (const pair of pairs) for (const i of pair.words) blocked.add(i);
        }
      }
    }
    if (ui.selectedTurnIndex === turn.index && ui.selectedWordRange) {
      for (const i of coveredWords(d, ui.selectedWordRange).keys()) blocked.add(i);
    }
    return passageHits(turn.index, turnWords(d, turn), find.query, blocked);
  });
}

export function findPart(marked: boolean, count: number, find?: ReviewUiState["find"], beside = ""): Part {
  const scope = marked ? `Marked moments only. <button class="btn-link" data-action="toggle-marked-only">Show full transcript</button>` : "Full transcript";
  if (!find) return { key: "find", html: `<div class="rev-find-start">
    <button class="btn btn-sm btn-quiet" data-action="open-find" aria-label="Find in transcript" aria-keyshortcuts="Control+f">${icon("search")}Find<kbd>Ctrl+F</kbd></button>${beside}
    ${marked ? `<span class="rev-filter-note">${scope}</span>` : ""}</div>` };
  const status = !find.query.trim() ? "" : count ? `${Math.min(find.index + 1, count)} of ${count}` : "No matches";
  const off = count ? "" : " disabled";
  return { key: "find", className: "rev-find", parts: [
    { key: "field", html: `<input id="rev-find" type="text" aria-label="Find in transcript" placeholder="Find in transcript" autocomplete="off" spellcheck="false" />` },
    { key: "status", html: `<span role="status">${status}</span>` },
    { key: "buttons", html: `<button class="round round-sm" data-action="find-previous" aria-label="Previous match" title="Previous match (Shift+Enter)"${off}>${icon("arrow-up")}</button>
      <button class="round round-sm" data-action="find-next" aria-label="Next match" title="Next match (Enter)"${off}>${icon("arrow-down")}</button>
      <button class="round round-sm" data-action="close-find" aria-label="Close Find" title="Close Find (Esc)">${icon("x")}</button>` },
    { key: "scope", html: `<span class="rev-find-scope">${scope}</span>${beside}` },
  ] };
}
