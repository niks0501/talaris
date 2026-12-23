import type { MyWordEntryDto, SettingsDto } from "./types.ts";

export const MAX_MY_WORDS = 60;
export const MAX_MY_WORD_LEN = 60;
export const MAX_PROMPT_TOKENS = 224;

const TITLE_PREFIX =
  /^(ate|kuya|prof|dr|ma'am|maam|sir|lola|lolo|aling|mang|mr|ms|mrs|tita|tito)\.?$/i;

export function startsWithTitle(entry: string): boolean {
  const first = entry.trim().split(/\s+/)[0] ?? "";
  return TITLE_PREFIX.test(first);
}

/**
 * Parses pasted My words text (commas, semicolons, or newlines), trims,
 * caps each entry at 60 characters, deduplicates ignoring case, caps total
 * entries at 60, and applies title-based default hidden state unless overridden.
 */
export function parseMyWordsText(
  raw: string,
  overrides: Record<string, boolean> = {},
  existing: MyWordEntryDto[] = [],
): MyWordEntryDto[] {
  const seen = new Set<string>();
  const existingMap = new Map<string, boolean>();
  for (const e of existing) existingMap.set(e.text.toLowerCase(), e.hidden);

  const out: MyWordEntryDto[] = [];
  for (const piece of raw.split(/[,;\n\r]+/)) {
    const collapsed = piece.trim().replace(/\s+/g, " ");
    if (!collapsed) continue;
    const capped = [...collapsed].slice(0, MAX_MY_WORD_LEN).join("").trim();
    if (!capped) continue;
    const key = capped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const hidden =
      key in overrides
        ? overrides[key]
        : existingMap.has(key)
          ? (existingMap.get(key) as boolean)
          : startsWithTitle(capped);

    out.push({ text: capped, hidden });
    if (out.length >= MAX_MY_WORDS) break;
  }
  return out;
}

export function myWordsToText(entries: MyWordEntryDto[] | undefined): string {
  if (!entries || entries.length === 0) return "";
  return entries.map((e) => e.text).join(", ");
}

export function myWordsSummaryText(settings: SettingsDto): string {
  const words = settings.my_words ?? [];
  const count = words.length;
  const hiddenCount = words.filter((w) => w.hidden).length;
  if (count === 0) return "None added yet";
  const wordLabel = `${count} word${count === 1 ? "" : "s"}`;
  if (hiddenCount === 0) return wordLabel;
  const nameLabel = `${hiddenCount} name${hiddenCount === 1 ? "" : "s"} hidden`;
  return `${wordLabel}, ${nameLabel}`;
}

export function estimatePromptTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const charCount = [...trimmed].length;
  const wordCount = trimmed.split(/\s+/).length;
  const punctCount = (trimmed.match(/[^\p{L}\p{N}\s]/gu) ?? []).length;
  return Math.max(Math.ceil(charCount / 3), wordCount + punctCount);
}
