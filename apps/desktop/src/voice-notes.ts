import { plainError, type Plain } from "./plain.ts";
import type { VoiceNoteFault, VoiceNoteSender } from "./types.ts";
export type { VoiceNoteSender } from "./types.ts";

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
  reason: VoiceNoteFault;
  message: Plain;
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

export function shouldOpenMultiImportSheet(paths: readonly string[]): boolean {
  return paths.filter((p) => isSupportedAudioFile(p)).length >= 2;
}

function hasVoiceNoteLikeFiles(notes: readonly VoiceNoteDraft[]): boolean {
  return notes.some((n) => isVoiceNoteLike(n.path));
}

export function multiImportCombinedText(notes: readonly VoiceNoteDraft[], count: number): string {
  if (hasVoiceNoteLikeFiles(notes)) {
    return `Joined ${count} ${count === 1 ? "voice note" : "voice notes"}`;
  }
  return `Combined ${count} ${count === 1 ? "recording" : "recordings"}`;
}

export function multiImportSeparateText(notes: readonly VoiceNoteDraft[], count: number): string {
  if (hasVoiceNoteLikeFiles(notes)) {
    return `Imported ${count} ${count === 1 ? "note" : "notes"}`;
  }
  return `Imported ${count} ${count === 1 ? "recording" : "recordings"}`;
}

export function multiImportErrorHeading(
  notes: readonly VoiceNoteDraft[],
): "The voice notes were not joined" | "The recordings were not combined" {
  return hasVoiceNoteLikeFiles(notes)
    ? "The voice notes were not joined"
    : "The recordings were not combined";
}

export async function runSeparateImport(
  notes: readonly VoiceNoteDraft[],
  importOne: (path: string) => Promise<void>,
): Promise<{ imported: number; failures: { note: VoiceNoteDraft; error: Plain }[]; summary: string | null }> {
  let imported = 0;
  const failures: { note: VoiceNoteDraft; error: Plain }[] = [];
  for (const note of notes) {
    try {
      await importOne(note.path);
      imported += 1;
    } catch (e) {
      failures.push({ note, error: plainError(e) });
    }
  }
  return {
    imported,
    failures,
    summary: imported > 0 ? multiImportSeparateText(notes, imported) : null,
  };
}

export function isCombinableJob(job: {
  recording_status: string;
  has_audio: boolean;
  unreadable: unknown;
}): boolean {
  return job.recording_status !== "recording" && job.has_audio && !job.unreadable;
}

export function multiImportRowSub(note: VoiceNoteDraft, showSenders: boolean): string {
  if (showSenders) return `${note.source} · ${note.fileName}`;
  const ext = fileExtension(note.fileName);
  const kind = ext ? `${ext.toUpperCase()} audio` : "Audio file";
  return note.dateLabel === note.fileName ? kind : `${kind} · ${note.fileName}`;
}

export function multiImportLabels(notes: readonly VoiceNoteDraft[]): {
  heading: string;
  combineLabel: string;
  separateLabel: string;
  showSenders: boolean;
} {
  const count = notes.length;
  const isVoiceNotes = hasVoiceNoteLikeFiles(notes);
  if (isVoiceNotes) {
    return {
      heading: `${count} ${count === 1 ? "voice note" : "voice notes"}`,
      combineLabel: "Make one interview",
      separateLabel: `Keep ${count} separate`,
      showSenders: true,
    };
  }
  return {
    heading: `${count} ${count === 1 ? "audio file" : "audio files"}`,
    combineLabel: "Combine into one recording",
    separateLabel: `Keep ${count} separate`,
    showSenders: false,
  };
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

/** A note the import command refused whole, under the words it answered with. */
export function unreadVoiceNote(
  path: string,
  message: Plain,
  reason: VoiceNoteFault = "unreadable",
): VoiceNoteFailure {
  return { path, fileName: fileBaseName(path), reason, message };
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
