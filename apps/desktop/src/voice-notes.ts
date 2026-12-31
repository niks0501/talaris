import type { VoiceNoteSender } from "./types.ts";
export type { VoiceNoteSender } from "./types.ts";

// Pure frontend helpers for phone voice notes (naming, ordering, failures, labels).

export const SUPPORTED_AUDIO_EXTENSIONS = [
  "wav",
  "m4a",
  "mp3",
  "flac",
  "ogg",
  "opus",
  "oga",
  "mp4",
  "aac",
] as const;

export const VOICE_NOTE_EXTENSIONS = new Set<string>(["opus", "oga", "ogg", "m4a", "mp4", "aac"]);

export interface VoiceNoteDraft {
  path: string;
  fileName: string;
  source: "WhatsApp" | "Messenger" | "Phone audio";
  /** Display date label formatted in the PC's local time zone. */
  dateLabel: string;
  /** Duration in milliseconds, when known from filename or backend probe. */
  durationMs: number | null;
  /** Sort timestamp in ms since Unix epoch, when parsed from the filename. */
  nameTimestampMs: number | null;
  /** Optional sequence number for PTT-YYYYMMDD-WA#### within the same date. */
  nameSequence: number | null;
  /** File modification time in ms since Unix epoch (fallback ordering). */
  mtimeMs: number | null;
  /** True only when the file name itself held a date/time or sequence. */
  hasTimeInName: boolean;
  /** Who sent this note: participant (default, first) or Me. */
  sender: VoiceNoteSender;
}

export interface VoiceNoteFailure {
  path: string;
  fileName: string;
  reason: "empty" | "cut-off" | "no-sound" | "unreadable";
  message: string;
}

export function fileBaseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function fileExtension(fileName: string): string {
  const idx = fileName.lastIndexOf(".");
  if (idx < 0 || idx === fileName.length - 1) return "";
  return fileName.slice(idx + 1).toLowerCase();
}

export function isSupportedAudioFile(path: string): boolean {
  const ext = fileExtension(fileBaseName(path));
  return (SUPPORTED_AUDIO_EXTENSIONS as readonly string[]).includes(ext);
}

export function isVoiceNoteLike(path: string): boolean {
  const name = fileBaseName(path);
  const ext = fileExtension(name);
  if (/^PTT-\d{8}-WA\d+/i.test(name)) return true;
  if (/^WhatsApp\s+(?:Audio|Ptt)\s+\d{4}-\d{2}-\d{2}\s+at\s+\d{1,2}[.:]\d{2}[.:]\d{2}/i.test(name)) {
    return true;
  }
  if (/^audioclip-\d{10,}-\d+/i.test(name)) return true;
  return VOICE_NOTE_EXTENSIONS.has(ext);
}

export function shouldOpenVoiceNotesSheet(paths: readonly string[]): boolean {
  const audioPaths = paths.filter((p) => isSupportedAudioFile(p));
  if (audioPaths.length < 2) return false;
  return audioPaths.some((p) => isVoiceNoteLike(p));
}

function formatMonthDay(year: number, monthIndex: number, day: number): string {
  const d = new Date(year, monthIndex, day);
  if (Number.isNaN(d.getTime())) return "Unknown date";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function formatLocalDateTime(epochMs: number): string {
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return "Unknown date";
  const date = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return `${date}, ${time}`;
}

export function parseVoiceNoteFileName(
  path: string,
  options: { mtimeMs?: number | null; durationMs?: number | null } = {},
): VoiceNoteDraft {
  const fileName = fileBaseName(path);
  const mtimeMs = options.mtimeMs ?? null;
  let durationMs = options.durationMs ?? null;

  // Style 1: PTT-YYYYMMDD-WA####
  const ptt = /^PTT-(\d{4})(\d{2})(\d{2})-WA(\d+)/i.exec(fileName);
  if (ptt) {
    const year = Number(ptt[1]);
    const month = Number(ptt[2]) - 1;
    const day = Number(ptt[3]);
    const seq = Number(ptt[4]);
    const date = new Date(year, month, day);
    return {
      path,
      fileName,
      source: "WhatsApp",
      dateLabel: formatMonthDay(year, month, day),
      durationMs,
      nameTimestampMs: Number.isNaN(date.getTime()) ? null : date.getTime(),
      nameSequence: Number.isFinite(seq) ? seq : null,
      mtimeMs,
      hasTimeInName: !Number.isNaN(date.getTime()),
      sender: "participant",
    };
  }

  // Style 2: WhatsApp Audio YYYY-MM-DD at H.MM.SS [AM|PM] / WhatsApp Ptt ...
  const wa =
    /^WhatsApp\s+(?:Audio|Ptt)\s+(\d{4})-(\d{2})-(\d{2})\s+at\s+(\d{1,2})[.:](\d{2})[.:](\d{2})(?:\s*(AM|PM))?/i.exec(
      fileName,
    );
  if (wa) {
    const year = Number(wa[1]);
    const month = Number(wa[2]) - 1;
    const day = Number(wa[3]);
    let hour = Number(wa[4]);
    const minute = Number(wa[5]);
    const second = Number(wa[6]);
    const ampm = wa[7]?.toUpperCase();
    if (ampm === "PM" && hour < 12) hour += 12;
    if (ampm === "AM" && hour === 12) hour = 0;
    const date = new Date(year, month, day, hour, minute, second);
    return {
      path,
      fileName,
      source: "WhatsApp",
      dateLabel: Number.isNaN(date.getTime()) ? "Unknown date" : formatLocalDateTime(date.getTime()),
      durationMs,
      nameTimestampMs: Number.isNaN(date.getTime()) ? null : date.getTime(),
      nameSequence: null,
      mtimeMs,
      hasTimeInName: !Number.isNaN(date.getTime()),
      sender: "participant",
    };
  }

  // Style 3: audioclip-<epoch_ms>-<length_ms>
  const clip = /^audioclip-(\d{10,})-(\d+)/i.exec(fileName);
  if (clip) {
    const epochMs = Number(clip[1]);
    const clipLen = Number(clip[2]);
    if (durationMs === null && Number.isFinite(clipLen) && clipLen > 0) {
      durationMs = clipLen;
    }
    const valid = Number.isFinite(epochMs);
    return {
      path,
      fileName,
      source: "Messenger",
      dateLabel: valid ? formatLocalDateTime(epochMs) : "Unknown date",
      durationMs,
      nameTimestampMs: valid ? epochMs : null,
      nameSequence: null,
      mtimeMs,
      hasTimeInName: valid,
      sender: "participant",
    };
  }

  // Fallback: file time, then name
  const fallbackDate = mtimeMs !== null && Number.isFinite(mtimeMs)
    ? formatLocalDateTime(mtimeMs)
    : fileName;
  return {
    path,
    fileName,
    source: "Phone audio",
    dateLabel: fallbackDate,
    durationMs,
    nameTimestampMs: null,
    nameSequence: null,
    mtimeMs,
    hasTimeInName: false,
    sender: "participant",
  };
}

export function sortVoiceNotes(items: readonly VoiceNoteDraft[]): {
  notes: VoiceNoteDraft[];
  allOrderedByName: boolean;
} {
  const allOrderedByName = items.length > 0 && items.every((item) => item.hasTimeInName);
  const notes = [...items].sort((a, b) => {
    const ta = a.nameTimestampMs ?? a.mtimeMs;
    const tb = b.nameTimestampMs ?? b.mtimeMs;
    if (ta !== null && tb !== null && ta !== tb) return ta - tb;
    if (ta !== null && tb === null) return -1;
    if (ta === null && tb !== null) return 1;
    if (a.nameSequence !== null && b.nameSequence !== null && a.nameSequence !== b.nameSequence) {
      return a.nameSequence - b.nameSequence;
    }
    return a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: "base" });
  });
  return { notes, allOrderedByName };
}

export function moveVoiceNote(
  notes: readonly VoiceNoteDraft[],
  fromIndex: number,
  toIndex: number,
): VoiceNoteDraft[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= notes.length ||
    toIndex >= notes.length ||
    fromIndex === toIndex
  ) {
    return [...notes];
  }
  const next = [...notes];
  const [item] = next.splice(fromIndex, 1);
  if (item) next.splice(toIndex, 0, item);
  return next;
}

export function describeVoiceNoteFailure(fileName: string, rawReason: string): VoiceNoteFailure {
  const cleanName = fileBaseName(fileName);
  const lower = rawReason.toLowerCase();
  if (lower.includes("empty") || lower.includes("0 bytes") || lower.includes("zero byte")) {
    return {
      path: fileName,
      fileName: cleanName,
      reason: "empty",
      message: `${cleanName} is empty. Play it once in the chat app, save it again, then drop it here.`,
    };
  }
  if (
    lower.includes("cut-off") ||
    lower.includes("cut off") ||
    lower.includes("truncat") ||
    lower.includes("unexpected eof") ||
    lower.includes("incomplete") ||
    lower.includes("premature")
  ) {
    return {
      path: fileName,
      fileName: cleanName,
      reason: "cut-off",
      message: `${cleanName} was cut off before it finished saving. Download it again, then drop it here.`,
    };
  }
  if (lower.includes("no audio") || lower.includes("no sound") || lower.includes("no track")) {
    return {
      path: fileName,
      fileName: cleanName,
      reason: "no-sound",
      message: `${cleanName} has no sound in it. Check the original file in the chat app before trying again.`,
    };
  }
  return {
    path: fileName,
    fileName: cleanName,
    reason: "unreadable",
    message: `${cleanName} is a kind Talaris cannot read. Save it again as MP4, M4A, or Opus, then drop it here.`,
  };
}

export function totalVoiceNotesDurationMs(notes: readonly VoiceNoteDraft[]): number | null {
  let known = false;
  let total = 0;
  for (const n of notes) {
    if (n.durationMs !== null && Number.isFinite(n.durationMs)) {
      total += Math.max(0, n.durationMs);
      known = true;
    }
  }
  return known ? total : null;
}

export function nextParticipantCode(existingJobCount: number): string {
  const num = Math.max(1, existingJobCount + 1);
  return `P${String(num).padStart(2, "0")}`;
}
