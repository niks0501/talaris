import { type VoiceNoteDraft, type VoiceNoteFailure } from "./voice-notes.ts";
import { type ProtectionUi } from "./protection-view.ts";
import {
  type ExportFormat,
  type InputDeviceInfoDto,
  type JobDetailDto,
  type ListeningChoice,
  type ModelInfoDto,
  type SettingsDto,
  type WordMatchMode,
} from "./types.ts";

export interface PanelLogos {
  light: string;
  dark: string;
}

export const DEFAULT_LOGOS: PanelLogos = { light: "", dark: "" };

export type PanelTab = "rec" | "list" | "set";
export type PanelSubpage = "item" | "quotes" | "models" | "storage" | "help" | "listening" | "my-words" | "voice-notes" | "recovery-key" | "speech-files";
export type PanelMenuKind = "fmt" | "job" | "lang" | "mic" | null;

export interface StoppedPartState {
  cause: "microphone" | "saving";
  interviewName: string;
  stoppedAtText: string;
  nextName: string;
}

export interface PanelToast {
  message: string;
  iconName?: "circle-check" | "bookmark" | "folder" | "import" | "rotate-ccw" | "trash-2";
  actionLabel?: string;
  actionId?: string;
}

export interface PanelUiState {
  /** The PC has no graphics acceleration, so the glass switch changes nothing. */
  solid?: boolean;
  tab: PanelTab;
  sub: PanelSubpage[];
  selectedJobId: string | null;
  selectedDetail: JobDetailDto | null;
  copyFailedMessage: string | null;
  copyFailedText: string;
  pendingCopyQuoteIndex: number | null;
  models: ModelInfoDto[];
  modelsLoaded: boolean;
  speechFileBusy?: boolean;
  speechFileError?: string | null;
  inputDevices?: InputDeviceInfoDto[];
  firstRunDismissed: boolean;
  micTested: boolean;
  micTestMessage: string | null;
  micTestState?: "idle" | "listening" | "heard" | "silent" | "failed";
  micTestPeak?: number;
  /** The microphone is open for a test. Unset before any test. */
  micTestRunning?: boolean;
  stoppedPart?: StoppedPartState | null;
  dropping: boolean;
  menu: PanelMenuKind;
  toast: PanelToast | null;
  problemMessage: string | null;
  savedDismissed: boolean;
  capturingShortcut: "wake" | "mark" | null;
  shortcutError: string | null;
  recordTransitionInFlight: boolean;
  voiceNotes?: VoiceNoteDraft[];
  voiceNotesOrderedByName?: boolean;
  voiceNotesParticipantCode?: string;
  voiceNoteFailures?: VoiceNoteFailure[];
  myWordsText?: string;
  myWordsOverrides?: Record<string, boolean>;
  myWordsMode?: WordMatchMode;
  protection?: ProtectionUi;
}

export function jobDisplayName(job: { interview_id: string; display_name?: string | null }): string {
  const name = job.display_name?.trim();
  return name ? name : job.interview_id;
}

/** Says which file is wanted and the page that adds it, as the app's own mapper does. */
function missingModelAdvice(lower: string): string {
  const [what, page] = lower.includes("model large v3 turbo")
    ? ["The More accurate speech file", "Speech files"]
    : lower.includes("model small")
      ? ["The Fast speech file", "Speech files"]
      : lower.includes("model tiny")
        ? ["The Tiny speech model", "Speech model"]
        : lower.includes("model base")
          ? ["The Base speech model", "Speech model"]
          : lower.includes("model medium")
            ? ["The Medium speech model", "Speech model"]
            : ["The speech model", "Speech files"];
  return `${what} is missing or damaged. The recording is safe. Add it under ${page} in Settings, then go on.`;
}

export function describeTranscriptionError(raw: string | null | undefined): string {
  const lower = (raw ?? "").toLowerCase();
  const code = /os error ([0-9]+)/.exec(lower)?.[1];
  if (
    code === "112" || code === "39" ||
    lower.includes("disk full") ||
    lower.includes("no space") ||
    lower.includes("not enough space") ||
    lower.includes("enospc")
  ) {
    return "This PC ran out of disk space. The recording is safe. Free some space, then go on.";
  }
  if (code === "32" || code === "33") return "Another app is using the file. The recording is safe. Close the file, then go on.";
  if (code === "5") return "Windows denied access to the file. The recording is safe. Check the file permissions, then go on.";
  if (code === "23" || code === "30") return "Windows could not read the file from disk. Check the drive, then try again.";
  if (
    lower.includes("whisper-cli") ||
    lower.includes("engine") ||
    code === "2" ||
    code === "3" ||
    (lower.includes("executable") && lower.includes("not found"))
  ) {
    return "The speech engine is missing. The recording is safe. Pick whisper-cli.exe in Settings, then go on.";
  }
  if (
    lower.includes("audio") ||
    lower.includes("wav") ||
    lower.includes("header") ||
    lower.includes("unreadable") ||
    lower.includes("hound") ||
    lower.includes("cannot decode")
  ) {
    return "The audio file could not be read. The recording is safe on this PC. Try again, or import another copy.";
  }
  if (
    lower.includes("model") ||
    lower.includes("checksum") ||
    lower.includes("sha256") ||
    lower.includes("ggml") ||
    lower.includes("corrupt")
  ) {
    if (lower.includes("free memory for more accurate")) {
      return "Not enough free memory for More accurate, and the Fast speech file is not added or is damaged. The recording is safe. Close other apps and go on, or add Fast under Speech files in Settings.";
    }
    return missingModelAdvice(lower);
  }
  if (
    lower.includes("out of memory") ||
    lower.includes("cannot allocate") ||
    lower.includes("not enough memory") ||
    lower.includes("enomem") ||
    lower.includes("0xc0000017")
  ) {
    return "This PC ran out of memory. The recording is safe. Close other apps, then go on.";
  }
  return "Turning this interview into text stopped. The recording is safe on this PC. Try again to go on.";
}

/** Reads the words a failed stop answers with; null for any other error. */
export function parseStoppedPart(message: string): StoppedPartState | null {
  const match = /^(The microphone|Saving) stopped at ([0-9:]+)\.[\s\S]*?becomes (.+?)\.?$/i.exec(message.trim());
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return {
    cause: match[1].toLowerCase() === "saving" ? "saving" : "microphone",
    interviewName: match[3],
    stoppedAtText: match[2],
    nextName: match[3],
  };
}

/** A failure that opens with its own heading must not say it twice under it. */
export function problemAdvice(problem: string): string {
  const prefix = `${problemHeading(problem)}. `;
  return problem.startsWith(prefix) ? problem.slice(prefix.length) : problem;
}

/** Matches the words `start_failure` in the core gives a refusal by Windows privacy settings. */
export function microphoneBlocked(problem: string): boolean {
  return problem.includes("Windows is blocking it.");
}

export function problemHeading(problem: string): string {
  const lower = problem.toLowerCase();
  if (problem.startsWith("The recording was saved.")) return "The recording was saved";
  if (problem.startsWith("The speed changed.")) return "The speed changed";
  if (lower.startsWith("another app is using")) return "The file is in use";
  if (lower.startsWith("windows denied access")) return "Windows denied access";
  if (lower.startsWith("windows could not read")) return "The disk could not be read";
  if (lower.includes("free memory for more accurate")) return "Not enough memory for More accurate";
  const stoppedAt = /^the microphone stopped at ([0-9:]+)/i.exec(problem.trim());
  if (stoppedAt) return `The microphone stopped at ${stoppedAt[1]}`;
  const savingStoppedAt = /^saving stopped at ([0-9:]+)/i.exec(problem.trim());
  if (savingStoppedAt) return `Saving stopped at ${savingStoppedAt[1]}`;
  if (lower.startsWith("the microphone did not start")) return "The microphone did not start";
  if (lower.includes("no microphone")) return "No microphone was found";
  if (lower.includes("unplugged") || lower.includes("microphone stopped")) {
    return "The microphone stopped";
  }
  if (lower.includes("out of memory") || lower.includes("not enough memory") || lower.includes("enomem")) {
    return "This PC ran out of memory";
  }
  if (lower.includes("disk full") || lower.includes("disk space") || lower.includes("no space") || lower.includes("enospc")) {
    return "This PC ran out of disk space";
  }
  if (lower.includes("speech engine") || lower.includes("whisper-cli")) {
    return "The speech engine is missing";
  }
  if (/speech (model|file) is missing|model is missing|not installed/.test(lower)) {
    return "The speech model is missing";
  }
  if (lower.includes("audio file could not be read") || lower.includes("unreadable")) {
    return "The audio could not be read";
  }
  if (lower.includes("clipboard") || lower.includes("did not accept the copy")) {
    return "Windows did not accept the copy";
  }
  if (lower.includes("export") || lower.includes("could not save")) {
    return "Could not save the file";
  }
  if (lower.includes("delete")) return "Could not delete the interview";
  if (lower.includes("import")) return "Could not import the audio";
  if (lower.includes("mark")) return "Could not mark that moment";
  return "Something went wrong";
}

export const EXPORT_FORMATS: { format: ExportFormat; label: string; ext: string }[] = [
  { format: "docx", label: "Word", ext: ".docx" },
  { format: "markdown", label: "Markdown", ext: ".md" },
  { format: "txt", label: "Plain text", ext: ".txt" },
  { format: "json", label: "Data", ext: ".json" },
  { format: "srt", label: "Subtitles", ext: ".srt" },
  { format: "vtt", label: "Web subtitles", ext: ".vtt" },
];

export const MODEL_META: Record<string, { ramLabel: string; ramPercent: number; fallbackSize: string }> = {
  Tiny: { ramLabel: "Memory not measured yet", ramPercent: 0, fallbackSize: "78 MB" },
  Base: { ramLabel: "Uses about 388 MB while transcribing", ramPercent: 25, fallbackSize: "148 MB" },
  Small: { ramLabel: "Uses about 852 MB while transcribing", ramPercent: 55, fallbackSize: "488 MB" },
  Medium: { ramLabel: "Uses high memory while transcribing", ramPercent: 85, fallbackSize: "1.5 GB" },
};

export const LANGUAGE_OPTIONS: { code: string; label: string }[] = [
  { code: "auto", label: "Detect" },
  { code: "tl", label: "Filipino" },
  { code: "en", label: "English" },
  { code: "taglish", label: "Taglish" },
];

export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"]/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    return "&quot;";
  });
}

export function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function languageLabel(code: string): string {
  const found = LANGUAGE_OPTIONS.find((opt) => opt.code === code.toLowerCase());
  return found ? found.label : code || "Detect";
}

export function formatExportButtonLabel(format: ExportFormat): string {
  const found = EXPORT_FORMATS.find((item) => item.format === format);
  return `Save as ${found ? found.label : "Word"}`;
}

export function currentPanelView(ui: PanelUiState): PanelTab | PanelSubpage {
  return ui.sub.at(-1) ?? ui.tab;
}

export function formatMeasuredDuration(secondsPerHour: number | null | undefined): string | null {
  if (secondsPerHour == null || !Number.isFinite(secondsPerHour) || secondsPerHour <= 0) {
    return null;
  }
  const minutes = secondsPerHour / 60;
  if (minutes < 90) {
    return `${Math.max(5, Math.round(minutes / 5) * 5)} min`;
  }
  const quarters = Math.round(minutes / 15);
  const hours = Math.floor(quarters / 4);
  const frac = ["", "¼", "½", "¾"][quarters % 4];
  const unit = hours === 1 && frac === "" ? "hour" : "hours";
  return `${hours}${frac} ${unit}`;
}

export function suggestedListeningChoice(
  accurateSecondsPerHour: number | null | undefined,
): ListeningChoice | null {
  if (
    accurateSecondsPerHour == null ||
    !Number.isFinite(accurateSecondsPerHour) ||
    accurateSecondsPerHour <= 0
  ) {
    return null;
  }
  return accurateSecondsPerHour <= 3600 ? "accurate" : "fast";
}

export function listeningChoiceLabel(choice: ListeningChoice | undefined): string {
  return choice === "accurate" ? "More accurate" : "Fast";
}

export function listeningSummaryText(settings: SettingsDto): string {
  const choice: ListeningChoice = settings.listening_choice ?? "fast";
  const label = listeningChoiceLabel(choice);
  const measured = formatMeasuredDuration(
    choice === "accurate"
      ? settings.measured_accurate_seconds_per_hour
      : settings.measured_fast_seconds_per_hour,
  );
  return measured ? `${label}, ${measured} for 1 hour` : label;
}

export const PANEL_DRAG_LABEL = "Drag to move panel";
export const PANEL_CLOSE_LABEL = "Close panel";
export const PANEL_CLOSE_RECORDING_LABEL = "Close panel, recording continues";

const DRAG_EXCLUDE_SELECTOR = [
  "button",
  "a",
  "input",
  "select",
  "textarea",
  "label",
  "summary",
  "kbd",
  "[role='button']",
  "[role='menuitem']",
  "[role='tab']",
  "[role='radio']",
  "[contenteditable='true']",
  ".panel-menu",
  ".drop-target",
  ".voice-note-row[draggable='true']",
  ".recovery-key",
  ".sheet-inner",
].join(", ");

const TEXT_ELEMENT_SELECTOR =
  "p, h1, h2, h3, span, small, b, strong, em, time, .timer, .row-title, .row-sub, .big-stat, .big-sub";

export interface DragCheckEvent {
  button: number;
  buttons?: number;
  detail?: number;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

export interface DragCheckContext {
  dropping?: boolean;
  reorderingVoiceNotes?: boolean;
}

function isSelectableTextTarget(target: Element): boolean {
  if (target.closest(".panel-drag-grip")) return false;
  const textEl = target.closest(TEXT_ELEMENT_SELECTOR);
  if (!textEl || !textEl.textContent?.trim()) return false;
  const view = textEl.ownerDocument?.defaultView;
  const userSelect = view ? view.getComputedStyle(textEl).userSelect : "";
  return userSelect !== "none";
}

/** Returns true only for an unmodified single primary press on the grip or safe panel chrome. */
export function canStartPanelDrag(
  event: DragCheckEvent,
  target: EventTarget | null,
  context: DragCheckContext = {},
): boolean {
  if (context.dropping || context.reorderingVoiceNotes) return false;
  if (event.button !== 0) return false;
  if (event.buttons !== undefined && event.buttons !== 1) return false;
  if (event.detail !== undefined && event.detail > 1) return false;
  if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return false;
  if (!(target instanceof Element)) return false;
  if (target.closest(".panel-drag-grip")) return true;
  const region = target.closest("[data-panel-drag='true']");
  if (!region) return false;
  if (target.closest(DRAG_EXCLUDE_SELECTOR)) return false;
  if (isSelectableTextTarget(target)) return false;
  return true;
}
