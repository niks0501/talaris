import type {
  AppSnapshotDto,
  JobDetailDto,
  TableShape,
  ThemeQuoteDto,
  ThemeRowDto,
} from "./types.ts";

/** Minimum width (in px) required for four people side by side. */
export const SIDE_BY_SIDE_MIN_WIDTH = 1100;

/** Maximum number of people shown side by side in `auto` layout. */
export const AUTO_MAX_SIDE_PEOPLE = 4;

/** Drag must travel at least this many pixels before auto-scrolling begins. */
export const AUTO_SCROLL_START_PX = 40;

/** Only these filler words are removed in Trimmed mode; repeated words are always kept. */
const FILLER_RE = /\b(?:um|uh|uhm|erm|hmm)\b[,.!?]?\s*/gi;

/** Trims only um, uh, uhm, erm, and hmm while keeping repeated words and stored text untouched. */
export function trimFillers(text: string): string {
  const cleaned = text
    .replace(FILLER_RE, "")
    .replace(/\s+([,.;!?])/g, "$1")
    .replace(/^[,\s]+/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || text.trim();
}

export type ResolvedTableLayout = "side" | "stack";

/**
 * Resolves the active table layout from the captain's `table_shape` choice:
 * - `auto`: side by side up to 4 people when width >= 1100 px, stacked otherwise
 * - `stack`: always stacked
 * - `side`: always side by side with sideways scrolling
 */
export function resolveTableLayout(
  shape: TableShape | undefined,
  peopleCount: number,
  viewportWidth: number,
): ResolvedTableLayout {
  const mode = shape ?? "auto";
  if (mode === "stack") return "stack";
  if (mode === "side") return "side";
  if (peopleCount <= AUTO_MAX_SIDE_PEOPLE && viewportWidth >= SIDE_BY_SIDE_MIN_WIDTH) {
    return "side";
  }
  return "stack";
}

/** True when at least one labelled quote is locked across any interview. */
export function canOpenThemeTable(
  snapshot: AppSnapshotDto,
  detail?: JobDetailDto | null,
): boolean {
  if (detail?.has_locked_labelled_quote) return true;
  return snapshot.jobs.some((job) => Boolean(job.has_locked_labelled_quote));
}

/** The Theme table button is filled only when no key moment is left. */
export function shouldFillThemeTableButton(
  snapshot: AppSnapshotDto,
  detail?: JobDetailDto | null,
): boolean {
  if (!canOpenThemeTable(snapshot, detail)) return false;
  if (detail) {
    const summary = snapshot.jobs.find((j) => j.job_id === detail.job_id);
    if (summary && summary.has_raw_transcript) {
      return (summary.remaining_key_moments ?? 0) === 0;
    }
    return false;
  }
  const ready = snapshot.jobs.filter((j) => j.has_raw_transcript);
  if (ready.length === 0) return false;
  return ready.every((j) => (j.remaining_key_moments ?? 0) === 0);
}

/** Compares two theme keys using the backend's case/space/symbol-insensitive rule. */
export function themeKeyOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Keeps theme rows in their frozen order while quotes move or themes combine.
 * Returns whether the displayed order differs from the sorted order (most people first).
 */
export function orderThemeRows(
  sortedRows: ThemeRowDto[],
  frozenOrder: string[] | null,
): { orderedRows: ThemeRowDto[]; isOutOfOrder: boolean } {
  if (!frozenOrder || frozenOrder.length === 0) {
    return { orderedRows: sortedRows, isOutOfOrder: false };
  }
  const byKey = new Map(sortedRows.map((row) => [row.key, row]));
  const seen = new Set<string>();
  const orderedRows: ThemeRowDto[] = [];
  for (const key of frozenOrder) {
    const row = byKey.get(key);
    if (row && !seen.has(key)) {
      orderedRows.push(row);
      seen.add(key);
    }
  }
  for (const row of sortedRows) {
    if (!seen.has(row.key)) {
      orderedRows.push(row);
      seen.add(row.key);
    }
  }
  const isOutOfOrder = orderedRows.some((row, idx) => row.key !== sortedRows[idx]?.key);
  return { orderedRows, isOutOfOrder };
}

/**
 * Returns a new frozen key order that places a newly created theme right below
 * the source theme it came from.
 */
export function insertThemeKeyAfter(
  currentOrder: string[],
  afterKey: string | null,
  newKey: string,
): string[] {
  const without = currentOrder.filter((k) => k !== newKey);
  if (!afterKey) return [...without, newKey];
  const idx = without.indexOf(afterKey);
  if (idx < 0) return [...without, newKey];
  const next = [...without];
  next.splice(idx + 1, 0, newKey);
  return next;
}

/**
 * Themes eligible to receive a quote: excludes the current theme and any theme
 * the quote already belongs to.
 */
export function eligibleTargetThemes(
  rows: ThemeRowDto[],
  quoteLabels: string[],
  currentThemeKey?: string,
): ThemeRowDto[] {
  const existingKeys = new Set(quoteLabels.map(themeKeyOf));
  if (currentThemeKey) existingKeys.add(currentThemeKey);
  return rows.filter((row) => !existingKeys.has(row.key));
}

/** Returns the quote shown in Overview mode and how many more share that cell. */
export function pickOverviewQuote(
  quotes: ThemeQuoteDto[],
  overviewChoice: Record<string, string>,
  cellKey: string,
): { current: ThemeQuoteDto; moreCount: number } | null {
  if (quotes.length === 0) return null;
  const preferredId = overviewChoice[cellKey];
  const found = preferredId
    ? quotes.find((q) => `${q.job_id}:${q.highlight_id}` === preferredId)
    : undefined;
  return {
    current: found ?? quotes[0],
    moreCount: Math.max(0, quotes.length - 1),
  };
}

/** Advances the Overview quote for a cell to the next quote in that cell. */
export function nextOverviewQuoteKey(
  quotes: ThemeQuoteDto[],
  currentKey: string | undefined,
): string | null {
  if (quotes.length <= 1) return null;
  const idx = currentKey
    ? quotes.findIndex((q) => `${q.job_id}:${q.highlight_id}` === currentKey)
    : 0;
  const next = quotes[(Math.max(0, idx) + 1) % quotes.length];
  return `${next.job_id}:${next.highlight_id}`;
}

/** Groups a theme row's quotes by speaker code while keeping deterministic order. */
export function groupQuotesByPerson(quotes: ThemeQuoteDto[]): Map<string, ThemeQuoteDto[]> {
  const map = new Map<string, ThemeQuoteDto[]>();
  for (const quote of quotes) {
    const existing = map.get(quote.speaker_code);
    if (existing) {
      existing.push(quote);
    } else {
      map.set(quote.speaker_code, [quote]);
    }
  }
  return map;
}

/**
 * Computes auto-scroll delta (px per frame) when dragging near top/bottom edges.
 * Stays 0 until the pointer has moved at least `AUTO_SCROLL_START_PX`.
 */
export function autoScrollDelta(
  pointerY: number,
  topEdge: number,
  bottomEdge: number,
  movedPx: number,
  edgeZonePx = 88,
): number {
  if (movedPx < AUTO_SCROLL_START_PX) return 0;
  if (pointerY < topEdge + edgeZonePx) {
    const ratio = Math.min(1, Math.max(0, (topEdge + edgeZonePx - pointerY) / edgeZonePx));
    return -Math.round(3 + ratio * ratio * 15);
  }
  if (pointerY > bottomEdge - edgeZonePx) {
    const ratio = Math.min(1, Math.max(0, (pointerY - (bottomEdge - edgeZonePx)) / edgeZonePx));
    return Math.round(3 + ratio * ratio * 15);
  }
  return 0;
}

/** Plain-word summary line for labelled quotes that are not yet locked. */
export function leftOutLineText(count: number): string {
  if (count === 1) {
    return "1 labeled quote left out. Listen and lock it first.";
  }
  return `${count} labeled quotes left out. Listen and lock them first.`;
}
