import { MAX_MY_WORD_LEN } from "./my-words.ts";
import type {
  FixDto,
  HighlightDto,
  JobDetailDto,
  JobSummaryDto,
  KeyMomentDto,
  QueueItemDto,
  RangeDto,
  TurnDto,
  WordDto,
} from "./types.ts";

/**
 * Whether numbers, "not" words and differing words stay covered until their
 * passage is heard. "off" covers nothing, and is what ships: a trial with three
 * people found no more wrong words with covers.
 */
export const COVER_WORDS: "until_heard" | "off" = "off";

/** Replay starts half a second before the quote or turn. */
export const REPLAY_PRE_ROLL_MS = 500;

/** Minimum horizontal separation (in percentage of timeline width) before close pins step apart. */
const PIN_MIN_GAP_PCT = 2.6;

/** Pin layout with collision-avoidance visual position (`displayLeftPct`) separate from true time (`timeMs`). */
export interface PositionedPin {
  index: number;
  turnIndex: number;
  firstWord: number;
  lastWord: number;
  timeMs: number;
  trueLeftPct: number;
  displayLeftPct: number;
  source: "marked" | "unclear";
  locked: boolean;
  label: string;
}

/** Returns key moments from the backend DTO, or falls back to live marks mapped to turns for legacy/mocked data. */
export function resolveKeyMoments(detail: JobDetailDto): KeyMomentDto[] {
  if (detail.key_moments) return detail.key_moments;
  if (detail.turns.length === 0 || detail.marks.length === 0) return [];
  const seenTurns = new Set<number>();
  const out: KeyMomentDto[] = [];
  for (const mark of detail.marks) {
    const targetMs = Math.max(0, mark.offset_ms - 2_000);
    const hit =
      detail.turns.find((t) => t.start_ms <= targetMs && targetMs <= t.end_ms) ??
      [...detail.turns].reverse().find((t) => t.start_ms <= targetMs) ??
      detail.turns[0];
    if (!hit || seenTurns.has(hit.index)) continue;
    seenTurns.add(hit.index);
    const locked = isSettled(detail, hit.first_word, hit.last_word);
    out.push({
      turn_index: hit.index,
      first_word: hit.first_word,
      last_word: hit.last_word,
      time_ms: mark.offset_ms,
      source: "marked",
      locked,
    });
  }
  return out;
}

/** Counts unlocked key moments remaining in an interview detail. */
export function countRemainingKeyMoments(detail: JobDetailDto): number {
  return resolveKeyMoments(detail).filter((m) => !m.locked).length;
}

/** Returns the exact word range `[startMs, endMs]` for Replay, starting 500ms early and clamping to `[0, durationMs]`. */
export function replayWindowMs(
  startMs: number,
  endMs: number,
  durationMs: number,
): { startMs: number; endMs: number; durationMs: number } {
  const safeEnd = durationMs > 0 ? Math.min(durationMs, Math.max(startMs, endMs)) : Math.max(startMs, endMs);
  const safeStart = Math.max(0, Math.min(safeEnd, startMs - REPLAY_PRE_ROLL_MS));
  return {
    startMs: safeStart,
    endMs: safeEnd,
    durationMs: Math.max(0, safeEnd - safeStart),
  };
}

/** Finds the key moment covering a given turn, if any. */
export function keyMomentForTurn(detail: JobDetailDto, turnIndex: number): KeyMomentDto | null {
  return resolveKeyMoments(detail).find((m) => m.turn_index === turnIndex) ?? null;
}

/** Plain-words explanation of why a line is a key moment. */
export function keyMomentSourceText(source: "marked" | "unclear"): string {
  return source === "marked" ? "You marked this" : "Talaris found this hard to hear";
}

/**
 * The quote a passage stands for when it is judged: its exact words, else one
 * holding all of them. A shorter quote inside it does not speak for the rest.
 */
export function quoteCovering(detail: JobDetailDto, range: RangeDto): HighlightDto | null {
  return (
    detail.highlights.find((h) => h.first === range.first && h.last === range.last) ??
    detail.highlights.find((h) => covers(h, range.first, range.last)) ??
    null
  );
}

/** The quote a label, note or Take back goes to: the covering one, else one in the passage. */
export function quoteInHand(detail: JobDetailDto, range: RangeDto): HighlightDto | null {
  return (
    quoteCovering(detail, range) ??
    detail.highlights.find((h) => h.first <= range.last && h.last >= range.first) ??
    null
  );
}

/** Where reopening lands: the first thing waiting, else where reading stopped. */
export function resumeTurnIndex(detail: JobDetailDto): number | null {
  const waiting = detail.queue?.find((q) => q.kind !== "spot");
  if (waiting) return waiting.turn_index;
  const moments = resolveKeyMoments(detail);
  const firstUnlocked = moments.find((m) => !m.locked);
  if (firstUnlocked) return firstUnlocked.turn_index;
  const word = detail.resume_word ?? detail.last_word ?? null;
  if (word !== null) {
    const hit = detail.turns.find((t) => word >= t.first_word && word <= t.last_word);
    if (hit) return hit.index;
  }
  return detail.turns[0]?.index ?? null;
}

/** Computes player pin positions, stepping close pins apart so every pin is visible and clickable. */
export function layoutPins(detail: JobDetailDto): PositionedPin[] {
  const moments = resolveKeyMoments(detail);
  const duration = Math.max(1, detail.duration_ms);
  const pins: PositionedPin[] = moments
    .map((m, index) => {
      const trueLeftPct = Math.max(0, Math.min(100, (m.time_ms / duration) * 100));
      const quoted = detail.highlights.some((h) => h.checked && covers(h, m.first_word, m.last_word));
      const sourceLabel = m.locked
        ? quoted
          ? "Locked quote"
          : "Checked, not a quote"
        : m.source === "marked"
          ? "You marked this"
          : "Talaris found this hard to hear";
      return {
        index,
        turnIndex: m.turn_index,
        firstWord: m.first_word,
        lastWord: m.last_word,
        timeMs: m.time_ms,
        trueLeftPct,
        displayLeftPct: trueLeftPct,
        source: m.source,
        locked: m.locked,
        label: sourceLabel,
      };
    })
    .sort((a, b) => a.trueLeftPct - b.trueLeftPct);

  for (let i = 1; i < pins.length; i++) {
    const prev = pins[i - 1];
    if (pins[i].displayLeftPct - prev.displayLeftPct < PIN_MIN_GAP_PCT) {
      pins[i].displayLeftPct = Math.min(98, prev.displayLeftPct + PIN_MIN_GAP_PCT);
    }
  }
  // If pushing right hit the edge, walk backwards so nothing overflows past 98%.
  for (let i = pins.length - 2; i >= 0; i--) {
    const next = pins[i + 1];
    if (next.displayLeftPct - pins[i].displayLeftPct < PIN_MIN_GAP_PCT) {
      pins[i].displayLeftPct = Math.max(2, next.displayLeftPct - PIN_MIN_GAP_PCT);
    }
  }
  return pins;
}

/** Returns the word slice for a turn, falling back to splitting `turn.text` if `detail.words` is absent. */
export function turnWords(detail: JobDetailDto, turn: TurnDto): WordDto[] {
  if (detail.words && detail.words.length > 0) {
    // Words are stored in index order. A scan of them all for every turn is what made
    // drawing a long interview slow.
    const words = detail.words;
    let low = 0;
    for (let high = words.length; low < high; ) {
      const middle = (low + high) >> 1;
      if (words[middle].index < turn.first_word) low = middle + 1;
      else high = middle;
    }
    let end = low;
    while (end < words.length && words[end].index <= turn.last_word) end += 1;
    return words.slice(low, end);
  }
  const tokens = turn.text.trim().split(/\s+/).filter(Boolean);
  const count = Math.max(1, tokens.length);
  const span = Math.max(1, turn.end_ms - turn.start_ms);
  return tokens.map((text, idx) => ({
    index: turn.first_word + idx,
    text,
    start_ms: Math.round(turn.start_ms + (span * idx) / count),
    end_ms: Math.round(turn.start_ms + (span * (idx + 1)) / count),
    speaker: turn.speaker,
    p: null,
    hidden: false,
    unclear: false,
    fixed: false,
    swapped_by_talaris: false,
  }));
}

/** Finds the word index currently being spoken at `playMs`. */
export function activeWordIndexAtMs(detail: JobDetailDto, playMs: number): number | null {
  if (!detail.words || detail.words.length === 0) return null;
  const hit = detail.words.find((w) => playMs >= w.start_ms && playMs <= w.end_ms);
  return hit ? hit.index : null;
}

/** Returns the first unclear word range inside a turn (for pre-selecting when Fix opens), or null. */
export function firstUnclearRangeInTurn(
  detail: JobDetailDto,
  turn: TurnDto,
): { first: number; last: number; charStart: number; charEnd: number } | null {
  const words = turnWords(detail, turn);
  const startIdx = words.findIndex((w) => w.unclear);
  if (startIdx < 0) return null;
  let endIdx = startIdx;
  while (endIdx + 1 < words.length && words[endIdx + 1].unclear) {
    endIdx += 1;
  }
  let charStart = 0;
  for (let i = 0; i < startIdx; i++) {
    charStart += words[i].text.length + 1;
  }
  let charEnd = charStart;
  for (let i = startIdx; i <= endIdx; i++) {
    charEnd += words[i].text.length + (i < endIdx ? 1 : 0);
  }
  return {
    first: words[startIdx].index,
    last: words[endIdx].index,
    charStart,
    charEnd,
  };
}

/** Finds whether a turn has any saved Fix overlapping it. */
export function fixesForTurn(detail: JobDetailDto, turn: TurnDto) {
  return (detail.fixes ?? []).filter((fx) => fx.first <= turn.last_word && fx.last >= turn.first_word);
}

/** Returns true if a turn has no assigned speaker (triggers "Who said this?" when locking). */
export function turnNeedsSpeaker(turn: TurnDto): boolean {
  const sp = (turn.speaker ?? "").trim();
  return sp.length === 0;
}

/** Returns true if the interview has speakers that still need participant codes. */
export function needsWhoScreen(detail: JobDetailDto): boolean {
  if (detail.speakers.length === 0) return false;
  return detail.speakers.some((s) => !(detail.participant_codes[s] ?? "").trim());
}

/**
 * Normalizes a dragged or keyboard-selected word range so it stays within one speaker's run.
 * Returns null if the endpoints span different speakers.
 */
export function clampSelectionToSameSpeaker(
  detail: JobDetailDto,
  anchorWord: number,
  focusWord: number,
): { first: number; last: number } | null {
  const first = Math.min(anchorWord, focusWord);
  const last = Math.max(anchorWord, focusWord);
  if (!detail.words || detail.words.length === 0) {
    const startTurn = detail.turns.find((t) => first >= t.first_word && first <= t.last_word);
    const endTurn = detail.turns.find((t) => last >= t.first_word && last <= t.last_word);
    if (!startTurn || !endTurn) return { first, last };
    if (startTurn.speaker !== endTurn.speaker) return null;
    return { first, last };
  }
  const slice = detail.words.filter((w) => w.index >= first && w.index <= last);
  if (slice.length === 0) return null;
  const speaker = slice[0].speaker;
  if (slice.some((w) => w.speaker !== speaker)) return null;
  return { first, last };
}

export type QuoteCheckKeyAction =
  | { type: "replay" }
  | { type: "sounds_right" }
  | { type: "next" }
  | { type: "quote" }
  | { type: "cant_tell" }
  | { type: "fix" }
  | { type: "label" }
  | { type: "note" }
  | { type: "extend_end"; delta: 1 | -1 }
  | { type: "move_turn"; delta: 1 | -1 }
  | { type: "undo" }
  | { type: "escape" }
  | { type: "none" };

/**
 * Pure keyboard dispatcher for checking quotes, matching part 4 of builder-spec.md.
 * Fix is enabled only when `fixWordsEnabled` is true (captain's `fix_words` answer is `quote` or skipped).
 */
export function resolveCheckQuoteKey(
  key: string,
  opts: {
    ctrlOrMeta: boolean;
    shiftKey: boolean;
    inInput: boolean;
    isFixInput: boolean;
    fixWordsEnabled: boolean;
    hasNext: boolean;
    isLocked: boolean;
    hasAudio: boolean;
  },
): QuoteCheckKeyAction {
  const lower = key.toLowerCase();
  if (opts.ctrlOrMeta && lower === "z" && !opts.inInput) {
    return { type: "undo" };
  }
  if (key === "Escape") {
    return { type: "escape" };
  }
  if (opts.isFixInput) {
    if (key === " " && opts.ctrlOrMeta) return { type: "replay" };
    return { type: "none" };
  }
  if (opts.inInput) {
    return { type: "none" };
  }
  if (key === " ") {
    return opts.hasAudio ? { type: "replay" } : { type: "none" };
  }
  if (key === "Enter") {
    return opts.hasAudio ? { type: "sounds_right" } : { type: "none" };
  }
  if (key === "Tab" && !opts.shiftKey) {
    return opts.hasNext ? { type: "next" } : { type: "none" };
  }
  if (lower === "q" && !opts.ctrlOrMeta) {
    return { type: "quote" };
  }
  if (key === "3" && !opts.ctrlOrMeta) {
    return { type: "cant_tell" };
  }
  if (lower === "f" && !opts.ctrlOrMeta) {
    return opts.fixWordsEnabled && opts.hasAudio ? { type: "fix" } : { type: "none" };
  }
  if (lower === "l" && !opts.ctrlOrMeta) {
    return { type: "label" };
  }
  if (lower === "n" && !opts.ctrlOrMeta) {
    return { type: "note" };
  }
  if (opts.shiftKey && (key === "ArrowLeft" || key === "ArrowRight") && !opts.isLocked) {
    return { type: "extend_end", delta: key === "ArrowRight" ? 1 : -1 };
  }
  if (key === "ArrowDown" || key === "ArrowUp") {
    return { type: "move_turn", delta: key === "ArrowDown" ? 1 : -1 };
  }
  return { type: "none" };
}

/** A passage is the stretch of words one Space plays and one Enter judges. */
export interface Passage {
  turnIndex: number;
  first: number;
  last: number;
  start_ms: number;
  end_ms: number;
}

const covers = (outer: RangeDto, first: number, last: number) =>
  outer.first <= first && outer.last >= last;

/** A locked quote or a check covers it: nothing is left to ask. */
export function isSettled(detail: JobDetailDto, first: number, last: number): boolean {
  return (
    detail.highlights.some((h) => h.checked && covers(h, first, last)) ||
    (detail.checks ?? []).some((r) => covers(r, first, last))
  );
}

export function isHeard(detail: JobDetailDto, first: number, last: number): boolean {
  return (
    (detail.heard ?? []).some((r) => covers(r, first, last))
  );
}

export function passageFor(detail: JobDetailDto, turn: TurnDto, first: number, last: number): Passage {
  const words = turnWords(detail, turn);
  return {
    turnIndex: turn.index,
    first,
    last,
    start_ms: words.find((w) => w.index === first)?.start_ms ?? turn.start_ms,
    end_ms: words.find((w) => w.index === last)?.end_ms ?? turn.end_ms,
  };
}

/**
 * The passage in hand on a turn: the words the student selected, else what the
 * queue asks for, else an open quote, else their quote, else the whole turn.
 */
export function passageInHand(
  detail: JobDetailDto,
  turnIndex: number,
  selection?: RangeDto | null,
): Passage | null {
  const turn = detail.turns.find((t) => t.index === turnIndex);
  if (!turn) return null;
  const inTurn = (r: RangeDto) => r.first <= turn.last_word && r.last >= turn.first_word;
  const quotes = detail.highlights.filter(inTurn);
  const range =
    (selection && inTurn(selection) ? selection : null) ??
    // The queue is in spoken order; saved quotes are in the order they were made.
    detail.queue?.find((q) => q.turn_index === turnIndex) ??
    quotes.find((h) => !h.checked) ??
    quotes[0];
  return passageFor(detail, turn, range?.first ?? turn.first_word, range?.last ?? turn.last_word);
}

export interface StudyTarget {
  passage: Passage;
  quote: HighlightDto | null;
  /** Why tools that change or add a quote must not act. */
  refusal: "ambiguous" | "covered" | null;
}

/**
 * Study cues adds one exact quote, so all of its tools act on that one or on
 * none: never the first of two, and never a quote of other words. Nothing may
 * act at all while it is "ambiguous".
 */
export function studyTarget(
  detail: JobDetailDto,
  turnIndex: number,
  highlightId: string | null,
  selection?: RangeDto | null,
): StudyTarget | null {
  const passage = passageInHand(detail, turnIndex, selection);
  const turn = detail.turns.find((t) => t.index === turnIndex);
  if (!passage || !turn) return null;
  const overlaps = (h: RangeDto, r: RangeDto) => h.first <= r.last && h.last >= r.first;
  const line = { first: turn.first_word, last: turn.last_word };
  const exact = detail.highlights.filter((h) => h.first === passage.first && h.last === passage.last);
  const opened = exact.find((h) => h.id === highlightId);
  if (opened) return { passage, quote: opened, refusal: null };
  const chosen = selection && overlaps(selection, line);
  if (
    (highlightId && !detail.highlights.some((h) => h.id === highlightId)) ||
    exact.length > 1 ||
    (!chosen && detail.highlights.filter((h) => overlaps(h, line)).length > 1)
  ) {
    return { passage, quote: null, refusal: "ambiguous" };
  }
  const covered = !exact[0] && detail.highlights.some((h) => overlaps(h, passage));
  return { passage, quote: exact[0] ?? null, refusal: covered ? "covered" : null };
}

/**
 * What Sounds right may do on Study cues' passage. "done": nothing is left to
 * judge, and moving on would point Q at another quote. "other-quote": judging
 * locks every open quote inside, and only the target may change.
 */
export function studyJudgement(detail: JobDetailDto, { passage, quote }: StudyTarget): "judge" | "done" | "other-quote" {
  if (quote ? quote.checked : isSettled(detail, passage.first, passage.last)) return "done";
  const another = detail.highlights.some(
    (h) => !h.checked && h.first >= passage.first && h.last <= passage.last && h !== quote,
  );
  return another ? "other-quote" : "judge";
}

/** The queue the student is working through: spots only once they ask for them. */
export function activeQueue(detail: JobDetailDto, extras: boolean): QueueItemDto[] {
  const queue = detail.queue ?? [];
  const needed = queue.filter((q) => q.kind !== "spot");
  return extras || needed.length === 0 ? queue : needed;
}

const KIND_ORDER = { quote: 0, marked: 1, spot: 2 } as const;

/**
 * The item Tab goes to from `current`. An item that has just left the queue
 * hands on to the one that stood after it.
 */
export function nextInQueue(
  queue: QueueItemDto[],
  current: { kind: QueueItemDto["kind"]; first: number; last: number } | null,
): QueueItemDto | null {
  if (queue.length === 0) return null;
  if (!current) return queue[0];
  const at = queue.findIndex((q) => q.first === current.first && q.last === current.last);
  if (at >= 0) return queue[(at + 1) % queue.length];
  const after = queue.find(
    (q) => (KIND_ORDER[q.kind] - KIND_ORDER[current.kind] || q.first - current.first) > 0,
  );
  return after ?? queue[0];
}

/** "about 30 seconds", "about 2 min": always an estimate, never a promise. */
export function timeLeftText(soundMs: number, passages: number, extraMs = 5_000): string {
  const ms = soundMs + passages * extraMs;
  const seconds = Math.max(10, Math.round(ms / 10_000) * 10);
  return seconds < 60 ? `about ${seconds} seconds` : `about ${Math.round(ms / 60_000) || 1} min`;
}

export function queueTimeText(queue: QueueItemDto[], extraMs?: number): string {
  const sound = queue.reduce((sum, q) => sum + Math.max(0, q.end_ms - q.start_ms), 0);
  return timeLeftText(sound, queue.length, extraMs);
}

/** One difference still to be answered by ear, on one passage. */
export interface OpenPair {
  /** This transcript's words the first listen read here; none where only the second heard one. */
  words: number[];
  /** The word it stands at, or after when it has none of its own. */
  anchor: number;
  first: string;
  second: string;
  /** How many words the longer reading holds. */
  length: number;
  /** The windows that heard it, so one answer reaches each. */
  sources: { windowId: number; diffs: number[] }[];
}

/** The differences of the finished second listens that fall inside `range`. */
export function openPairs(detail: JobDetailDto, range: RangeDto): OpenPair[] {
  const pairs: OpenPair[] = [];
  for (const win of detail.second_listen?.windows ?? []) {
    if (win.status !== "done" || win.decision !== "none") continue;
    let run: number[] = [];
    const close = () => {
      if (run.length === 0) return;
      const diffs = run.map((i) => win.diffs[i]);
      const words = diffs.filter((d) => d.first_text !== "").map((d) => d.first_word_index!);
      const read = (side: "first_text" | "second_text") => diffs.map((d) => d[side]).filter(Boolean);
      const pair: OpenPair = {
        words,
        anchor: words[0] ?? diffs[0].first_word_index!,
        first: read("first_text").join(" "),
        second: read("second_text").join(" "),
        length: Math.max(read("first_text").length, read("second_text").length),
        sources: [{ windowId: win.id, diffs: run }],
      };
      const same = pairs.find((p) =>
        words.length > 0
          ? p.words.some((w) => words.includes(w))
          : p.words.length === 0 && p.anchor === pair.anchor && p.second === pair.second,
      );
      if (same) same.sources.push(...pair.sources);
      else pairs.push(pair);
      run = [];
    };
    win.diffs.forEach((d, i) => {
      const at = d.first_word_index;
      if (!d.same && at != null && at >= range.first && at <= range.last) run.push(i);
      else close();
    });
    close();
  }
  return pairs.sort((a, b) => a.anchor - b.anchor);
}

/** Past this, pairs inside the line are harder to read than the two lines whole. */
export function showsWholeLines(pairs: OpenPair[], range: RangeDto): boolean {
  const differing = pairs.reduce((sum, p) => sum + p.length, 0);
  return pairs.length > 4 || pairs.some((p) => p.length >= 3) || differing * 2 > range.last - range.first + 1;
}

export interface Reading {
  side: "first" | "second";
  text: string;
}

/** The two readings in alphabetical order, so their place never tells which listen wrote which. */
export function inOrder(first: string, second: string): [Reading, Reading] {
  const readings: [Reading, Reading] = [
    { side: "first", text: first || "no word" },
    { side: "second", text: second || "no word" },
  ];
  return readings.sort((a, b) => a.text.localeCompare(b.text, undefined, { sensitivity: "base" }));
}

/** The passage as each listen read it. */
export function wholeLines(detail: JobDetailDto, range: RangeDto, pairs: OpenPair[]): { first: string; second: string } {
  const first: string[] = [];
  const second: string[] = [];
  for (let i = range.first; i <= range.last; i++) {
    const word = detail.words?.[i]?.text ?? "";
    first.push(word);
    const pair = pairs.find((p) => p.words.includes(i));
    if (!pair) second.push(word);
    else if (pair.words[0] === i) second.push(pair.second);
    for (const added of pairs) {
      if (added.words.length === 0 && added.anchor === i) second.push(added.second);
    }
  }
  return { first: first.filter(Boolean).join(" "), second: second.filter(Boolean).join(" ") };
}

// "May" and "march" are everyday words (Tagalog "may" is "there is"), so those
// two count as months only beside a number.
const MONTHS = new Set(
  (
    "january february april june july august september october november december " +
    "enero pebrero marso abril mayo hunyo hulyo agosto setyembre oktubre nobyembre disyembre"
  ).split(" "),
);

/**
 * The words of the passage in hand that stay covered until its clip has played
 * to the end, each with the number of letters its cover keeps room for.
 */
export function coveredWords(
  detail: JobDetailDto,
  range: RangeDto,
  cover: "until_heard" | "off" = COVER_WORDS,
): Map<number, number> {
  const covered = new Map<number, number>();
  // Without the sound there is nothing to hear them by.
  if (cover === "off" || !detail.has_audio || isHeard(detail, range.first, range.last)) return covered;
  const pairs = openPairs(detail, range);
  if (pairs.length === 0 && isSettled(detail, range.first, range.last)) return covered;
  const text = (i: number) => bare(detail.words?.[i]?.text ?? "");
  for (let i = range.first; i <= range.last; i++) {
    const word = text(i);
    if (!word) continue;
    const month = word.toLowerCase();
    const dated = (month === "may" || month === "march") && (isNumber(text(i - 1)) || isNumber(text(i + 1)));
    const pair = pairs.find((p) => p.words.includes(i));
    if (!pair && !isNumber(word) && !isNot(word) && !MONTHS.has(month) && !dated) continue;
    // A longer reading of several words is not one word's to keep room for.
    covered.set(i, Math.max(word.length, pair?.words.length === 1 ? pair.second.length : 0));
  }
  return covered;
}

/** A second listen of this passage that has not finished yet. */
export function stillListening(detail: JobDetailDto, range: RangeDto): boolean {
  const from = detail.words?.[range.first]?.start_ms;
  const to = detail.words?.[range.last]?.end_ms;
  if (from === undefined || to === undefined) return false;
  return Boolean(
    detail.second_listen?.windows.some(
      (w) => (w.status === "pending" || w.status === "running") && w.start_ms <= from && w.end_ms >= to,
    ),
  );
}

/** Why a waiting listen is not running, in plain words. Empty while it runs. */
export function listenWaitText(detail: JobDetailDto): string {
  const state = detail.second_listen;
  const reason = state?.skipped_reason ?? state?.paused_reason;
  switch (reason) {
    case "recording":
      return "The second listen waits until you stop recording.";
    case "transcribing":
      return "The second listen waits until the other text is ready.";
    case "low_battery":
      return "The second listen waits until the battery is charged.";
    case "low_memory":
      return "The second listen waits for more free memory.";
    case "missing_accurate_model":
      return "No second listen: the More accurate speech file is not added. Add it under Speech files in Settings.";
    case "missing_engine":
      return "No second listen: the speech engine was not found.";
    default:
      return "";
  }
}

/** The second row of the panel's interview sheet, or null where there is none to show. */
export function listenRow(detail: JobDetailDto): { text: string; state: "done" | "listening" | "waiting" } | null {
  const state = detail.second_listen;
  if (!state) return null;
  const pending = state.windows.filter((w) => w.status === "pending" || w.status === "running");
  const done = state.windows.some((w) => w.status === "done")
    ? ({ text: "Second listen is done", state: "done" } as const)
    : null;
  if (pending.length === 0 && done) return done;
  const wait = listenWaitText(detail);
  const waiting = wait ? ({ text: wait, state: "waiting" } as const) : null;
  // No speech file or engine means nothing was ever lined up to listen to.
  if (state.skipped_reason) return waiting ?? done;
  if (pending.length === 0) return null;
  if (waiting) return waiting;
  if (!detail.has_audio) return { text: "The second listen waits for the sound file.", state: "waiting" };

  const startsIn = (word: number, windows: typeof pending) => {
    const at = detail.words?.find((w) => w.index === word)?.start_ms;
    return at !== undefined && windows.some((w) => at >= w.start_ms && at < w.end_ms);
  };
  const forMoments = pending.filter((w) => !state.quote_windows?.includes(w.id));
  const moments = (detail.key_moments ?? []).filter((m) => startsIn(m.first_word, forMoments)).length;
  const quotes = detail.highlights.filter((h) => startsIn(h.first, pending)).length;
  const [n, what] =
    moments > 0 || quotes === 0 ? [moments || pending.length, "key moment"] : [quotes, "quote"];
  return { text: `Listening again to ${n} ${what}${n === 1 ? "" : "s"}`, state: "listening" };
}

/** Locked quotes that hold an unanswered difference, by id. */
export function reopenedQuotes(detail: JobDetailDto): string[] {
  return detail.highlights.filter((h) => h.checked && openPairs(detail, h).length > 0).map((h) => h.id ?? "");
}

/**
 * The passage in hand once an edit has moved the words. A quote is found again
 * by its id and any other range is dropped rather than left on its neighbours;
 * the line is the one its first word is on now.
 */
export function heldAfterEdit(
  before: JobDetailDto,
  after: JobDetailDto,
  turnIndex: number,
  selection: RangeDto | null | undefined,
): { turnIndex: number; range: RangeDto | null } {
  const held = passageInHand(before, turnIndex, selection);
  const quote = held && before.highlights.find((h) => h.first === held.first && h.last === held.last);
  const now = quote?.id ? after.highlights.find((h) => h.id === quote.id) : undefined;
  const startMs = before.words?.find((w) => w.index === held?.first)?.start_ms;
  const first = now?.first ?? after.words?.find((w) => w.start_ms === startMs)?.index;
  const turn = after.turns.find((t) => first !== undefined && first >= t.first_word && first <= t.last_word);
  return {
    turnIndex: turn?.index ?? turnIndex,
    range: now ? { first: now.first, last: now.last } : null,
  };
}

// Words that turn a sentence round: hearing one differently is a mistake to fix
// by ear each time, never a name to teach the recognizer.
const NOT_WORDS = new Set([
  "not", "no", "never", "none", "nothing", "without", "cannot",
  "hindi", "di", "'di", "wala", "walang", "huwag", "wag", "ayaw", "ayoko", "ayokong", "dili", "walay",
]);

// A spelled-out number is a number too.
const NUMBER_WORDS = new Set(
  (
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen " +
    "twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million half " +
    "isa dalawa tatlo apat lima anim pito walo siyam sampu labing-isa dalawampu tatlumpu apatnapu limampu animnapu pitumpu walumpu siyamnapu " +
    "daan libo milyon bente trenta kwarenta singkwenta sisenta sitenta otsenta nobenta " +
    "uno dos tres kwatro singko sais siyete otso nuwebe dies onse dose trese katorse kinse " +
    "disisais disisiyete disiotso disinuwebe siyento mil milyones beinte " +
    "dalawang tatlong limang"
  ).split(" "),
);
const isNumber = (word: string) => /\p{N}/u.test(word) || word.toLowerCase().split("-").some((part) => NUMBER_WORDS.has(part));

// Transcripts and keyboards write the apostrophe both ways.
const isNot = (word: string) => {
  const plain = word.toLowerCase().replace(/\u2019/g, "'");
  return plain.endsWith("n't") || NOT_WORDS.has(plain);
};

const bare = (word: string) => word.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");

/** The one to three words a fix introduced that are worth adding to My words. */
export function wordToRemember(
  before: string,
  after: string,
  myWords: { text: string }[],
  max: number,
): string | null {
  const split = (s: string) => s.split(/\s+/).filter(Boolean);
  const was = split(before);
  const now = split(after);
  let start = 0;
  while (start < was.length && was[start] === now[start]) start += 1;
  let end = 0;
  while (end < now.length - start && end < was.length - start && was[was.length - 1 - end] === now[now.length - 1 - end]) {
    end += 1;
  }
  const changed = now.slice(start, now.length - end).map(bare).filter(Boolean);
  if (changed.length === 0 || changed.length > 3 || myWords.length >= max) return null;
  if (changed.some((w) => isNumber(w) || isNot(w) || /unclear/i.test(w))) return null;
  const entry = changed.join(" ");
  // Saving would cut a longer entry short, and Undo could not find it again.
  if ([...entry].length > MAX_MY_WORD_LEN) return null;
  const old = new Set(was.map((w) => bare(w).toLowerCase()));
  if (changed.every((w) => old.has(w.toLowerCase()))) return null;
  return myWords.some((w) => w.text.toLowerCase() === entry.toLowerCase()) ? null : entry;
}

/** What the Interviews page says under an interview that has its text. */
export function rowStateText(job: JobSummaryDto, extraMs?: number): { text: string; ready: boolean } {
  const open = job.to_check ?? 0;
  if (open > 0) {
    return { text: `${open} to check, ${timeLeftText(job.to_check_sound_ms ?? 0, open, extraMs)}`, ready: false };
  }
  const quotes = job.checked_highlight_count;
  if (quotes === 0) return { text: "No quotes yet", ready: false };
  return { text: `${quotes} quote${quotes === 1 ? "" : "s"} ready`, ready: true };
}

/**
 * The practice interview has no core behind it, so its queue is worked out
 * here from the same three facts the core keeps: quotes, marks and checks.
 */
export function withPracticeQueue(detail: JobDetailDto): JobDetailDto {
  const at = (first: number, last: number, turnIndex: number, kind: QueueItemDto["kind"]) => {
    const turn = detail.turns.find((t) => t.index === turnIndex)!;
    const p = passageFor(detail, turn, first, last);
    return { turn_index: turnIndex, first, last, start_ms: p.start_ms, end_ms: p.end_ms, kind };
  };
  const quotes = detail.highlights
    .filter((h) => !h.checked)
    .map((h) => at(h.first, h.last, detail.turns.find((t) => h.first >= t.first_word && h.first <= t.last_word)!.index, "quote"));
  const moments = resolveKeyMoments(detail).filter(
    (m) =>
      !isSettled(detail, m.first_word, m.last_word) &&
      !quotes.some((q) => covers(q, m.first_word, m.last_word)),
  );
  return {
    ...detail,
    queue: [...quotes, ...moments.map((m) => at(m.first_word, m.last_word, m.turn_index, "marked"))],
  };
}

/** Writes [unclear] over the words of `draft` that a selection touches, keeping every other edit. */
export function unclearOver(draft: string, from: number, to: number): string {
  return draft.replace(/\S+/g, (word, at: number) => {
    const end = at + word.length;
    const hit = from === to ? from >= at && from <= end : at < to && end > from;
    return hit ? "[unclear]" : word;
  });
}

/**
 * The fixes one edit added, newest index first, for its Undo. None when it
 * changed nothing or folded into an earlier fix, whose removal would revert more.
 */
export function addedFixes(before: FixDto[], after: FixDto[]): number[] {
  const left = [...after];
  for (const old of before) {
    const at = left.findIndex((f) => f.was_text === old.was_text && f.now_text === old.now_text);
    if (at < 0) return [];
    left.splice(at, 1);
  }
  return left.map((f) => f.index).sort((a, b) => b - a);
}
