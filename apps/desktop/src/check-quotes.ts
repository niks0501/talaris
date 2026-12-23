import type {
  HighlightDto,
  JobDetailDto,
  KeyMomentDto,
  TurnDto,
  WordDto,
} from "./types.ts";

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
    const locked = detail.highlights.some(
      (hl) => hl.checked && hl.first <= hit.first_word && hl.last >= hit.last_word,
    );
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

/** Finds the next unlocked key moment strictly after `currentTurnIndex`, wrapping only when `wrap` is true. */
export function nextUnlockedKeyMoment(
  detail: JobDetailDto,
  currentTurnIndex: number | null,
  wrap = false,
): KeyMomentDto | null {
  const moments = resolveKeyMoments(detail);
  const unlocked = moments.filter((m) => !m.locked);
  if (unlocked.length === 0) return null;
  if (currentTurnIndex === null) return unlocked[0];
  const after = unlocked.find((m) => m.turn_index > currentTurnIndex);
  if (after) return after;
  return wrap ? unlocked[0] : null;
}

/** Finds the key moment covering a given turn, if any. */
export function keyMomentForTurn(detail: JobDetailDto, turnIndex: number): KeyMomentDto | null {
  return resolveKeyMoments(detail).find((m) => m.turn_index === turnIndex) ?? null;
}

/** Plain-words explanation of why a line is a key moment. */
export function keyMomentSourceText(source: "marked" | "unclear"): string {
  return source === "marked" ? "You marked this" : "Talaris found this hard to hear";
}

/** Finds the highlight overlapping a turn, preferring an exact or primary match. */
export function highlightForTurn(detail: JobDetailDto, turn: TurnDto): HighlightDto | null {
  return (
    detail.highlights.find((hl) => hl.first <= turn.last_word && hl.last >= turn.first_word) ?? null
  );
}

/** Returns the exact resume turn index from `resume_word` or first unlocked key moment. */
export function resumeTurnIndex(detail: JobDetailDto): number | null {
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
      const sourceLabel = m.locked
        ? "Locked quote"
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
    return detail.words.filter((w) => w.index >= turn.first_word && w.index <= turn.last_word);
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

/** Subtitle for a row in the Interviews list, showing key moments left when ready. */
export function checkQuotesRemainingText(
  totalKeyMoments: number | undefined,
  remainingKeyMoments: number | undefined,
): string | null {
  if (totalKeyMoments === undefined || remainingKeyMoments === undefined) return null;
  if (totalKeyMoments === 0) return "No key moments";
  if (remainingKeyMoments === 0) return "All checked";
  return `${remainingKeyMoments} key moment${remainingKeyMoments === 1 ? "" : "s"} left`;
}

export type QuoteCheckKeyAction =
  | { type: "replay" }
  | { type: "lock_or_play" }
  | { type: "next_key_moment" }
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
    hasNextKeyMoment: boolean;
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
    return opts.hasAudio ? { type: "lock_or_play" } : { type: "none" };
  }
  if (key === "Tab" && !opts.shiftKey) {
    return opts.hasNextKeyMoment ? { type: "next_key_moment" } : { type: "none" };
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
