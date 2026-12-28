import { markRow } from "./ask-ai.ts";
import { formatBytes, formatClock } from "./api.ts";
import { listenRow } from "./check-quotes.ts";
import { icon } from "./icons.ts";
import { myWordsSummaryText, parseMyWordsText } from "./my-words.ts";
import { HELP_KEYS, TIP_IDS, isTipVisible, renderHelpPrivacy } from "./practice.ts";
import {
  type VoiceNoteDraft,
  type VoiceNoteFailure,
  totalVoiceNotesDurationMs,
} from "./voice-notes.ts";
import {
  NO_PROTECTION,
  createProtectionUi,
  renderEncryptionStatus,
  renderGate,
  renderRecoveryKey,
  needsRecoveryReminder,
  renderRecoveryReminder,
  type ProtectionUi,
} from "./protection-view.ts";
import type {
  AppSnapshotDto,
  ExportFormat,
  InputDeviceInfoDto,
  JobDetailDto,
  JobSummaryDto,
  ListeningChoice,
  ModelInfoDto,
  QueueMode,
  SettingsDto,
  WordMatchMode,
} from "./types.ts";

export interface PanelLogos {
  light: string;
  dark: string;
}

const DEFAULT_LOGOS: PanelLogos = { light: "", dark: "" };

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

export const MIC_TEST_VOICE_THRESHOLD = 0.03;

export function jobDisplayName(job: { interview_id: string; display_name?: string | null }): string {
  const name = job.display_name?.trim();
  return name ? name : job.interview_id;
}

export function classifyMicTest(peak: number): "heard" | "silent" {
  return peak >= MIC_TEST_VOICE_THRESHOLD ? "heard" : "silent";
}

export function nextPartName(base: string): string {
  const trimmed = base.trim();
  const match = /^(.*),\s*part\s+(\d+)$/i.exec(trimmed);
  if (match && match[1].trim()) {
    return `${match[1].trim()}, part ${Number(match[2]) + 1}`;
  }
  return trimmed ? `${trimmed}, part 2` : "Interview, part 2";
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
  if (
    lower.includes("whisper-cli") ||
    lower.includes("engine") ||
    lower.includes("os error 2") ||
    lower.includes("os error 3") ||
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
  if (
    lower.includes("disk full") ||
    lower.includes("no space") ||
    lower.includes("not enough space") ||
    lower.includes("enospc") ||
    lower.includes("os error 112")
  ) {
    return "This PC ran out of disk space. The recording is safe. Free some space, then go on.";
  }
  return "Turning this interview into text stopped. The recording is safe on this PC. Try again to go on.";
}

/** Reads the words a failed stop answers with; null for any other error. */
export function parseStoppedPart(message: string): StoppedPartState | null {
  const match = /^(The microphone|Saving) stopped at ([0-9:]+)\.[\s\S]*?becomes (.+?)\.?$/i.exec(message.trim());
  if (!match) return null;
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
function microphoneBlocked(problem: string): boolean {
  return problem.includes("Windows is blocking it.");
}

export function problemHeading(problem: string): string {
  const lower = problem.toLowerCase();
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
  return ui.sub.length > 0 ? ui.sub[ui.sub.length - 1] : ui.tab;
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

const SPEECH_FILES = [
  {
    choice: "fast",
    name: "Fast",
    file: "ggml-small.bin",
    size: "488 MB",
    use: "Turns sound into text",
    page: "fast-speech-file",
  },
  {
    choice: "accurate",
    name: "More accurate",
    file: "ggml-large-v3-turbo-q5_0.bin",
    size: "574 MB",
    use: "Adds More accurate and second listens",
    page: "accurate-speech-file",
  },
] as const;

function speechFileAdded(snapshot: AppSnapshotDto, choice: ListeningChoice): boolean {
  return Boolean(choice === "fast" ? snapshot.fast_file_added : snapshot.accurate_file_added);
}

function needsSpeechFile(snapshot: AppSnapshotDto): boolean {
  return SPEECH_FILES.some((f) => !speechFileAdded(snapshot, f.choice));
}

/** The way whose file the next interview needs; null when a custom model is picked. */
function selectedWay(snapshot: AppSnapshotDto) {
  if (snapshot.selected_model === "Small") return SPEECH_FILES[0];
  return snapshot.selected_model === "Large v3 Turbo" ? SPEECH_FILES[1] : null;
}

/** Finds the focused control again after a redraw; an action alone can name several. */
export function sameControl(data: Record<string, string | undefined>): string {
  return Object.entries(data)
    .map(([key, value]) => {
      const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      return `[data-${name}="${(value ?? "").replace(/["\\]/g, "\\$&")}"]`;
    })
    .join("");
}

export function needsSpeechFilesStep(snapshot: AppSnapshotDto): boolean {
  return (
    !snapshot.speech_files_checking &&
    needsSpeechFile(snapshot) &&
    !snapshot.settings.speech_files_setup_done
  );
}

function speechFilesSummary(snapshot: AppSnapshotDto): string {
  if (snapshot.speech_files_checking) return "Checking";
  const damaged = snapshot.damaged_model_files ?? [];
  if (SPEECH_FILES.some((f) => damaged.includes(f.file))) return "Check a file";
  const added = SPEECH_FILES.filter((f) => speechFileAdded(snapshot, f.choice));
  if (added.length === SPEECH_FILES.length) return "Both added";
  return added.length === 0 ? "Not added" : `${added[0].name} added`;
}

/** Plain words for a refused file. The text from Windows holds paths. */
export function describeSpeechFileError(error: string): string {
  const lower = error.toLowerCase();
  if (lower.includes("os error 112") || lower.includes("not enough space") || lower.includes("no space")) {
    return "There is not enough free space for this file. Nothing changed. Free some space, then add it again.";
  }
  if (lower.includes("incomplete")) {
    return "That is not a speech file Talaris knows, or it did not finish downloading. Nothing changed. Download it again, then add it.";
  }
  return "Talaris could not add that file. Nothing changed. Try again.";
}

function renderSpeechFileError(ui: PanelUiState): string {
  return ui.speechFileError
    ? `<div class="plate plate-stack" role="alert"><div class="warning">${icon("triangle-alert")}<div class="grow"><span class="row-sub">${escapeHtml(ui.speechFileError)}</span></div></div></div>`
    : "";
}

// A refusal lands under the rows, which the footer's Add file never scrolls to.
export function revealSpeechFileError(): void {
  document.querySelector('.sheet-inner [role="alert"]')?.scrollIntoView({ block: "nearest" });
}

function renderSpeechFilesPage(
  snapshot: AppSnapshotDto,
  ui: PanelUiState,
  isFirstOpen: boolean,
): string {
  const damaged = snapshot.damaged_model_files ?? [];
  const rows = SPEECH_FILES.map((f) => {
    const added = speechFileAdded(snapshot, f.choice);
    const checking = !added && snapshot.speech_files_checking;
    const state = added
      ? "Added"
      : checking
        ? "Checking"
        : damaged.includes(f.file)
          ? "Damaged, add it again"
          : "Not added";
    const mark = added ? "circle-check" : damaged.includes(f.file) ? "triangle-alert" : "circle-dashed";
    return `<div class="row">
      <span class="${added ? "row-icon-ok" : ""}">${icon(mark)}</span>
      <div class="grow">
        <span class="row-title">${f.name}</span>
        <span class="row-sub">${f.use}</span>
        <span class="row-sub">${f.size} · ${state}</span>
        ${added ? "" : `<span class="row-sub mono">${f.file}</span>`}
      </div>
      ${added || checking ? "" : `<button class="btn btn-sm" data-action="open-web-page" data-page="${f.page}" aria-label="Download the ${f.name} file in your browser">Download</button>`}
    </div>`;
  }).join("");

  const selected = selectedWay(snapshot);
  const other = SPEECH_FILES.find(
    (f) => f !== selected && speechFileAdded(snapshot, f.choice),
  );
  // The other file is never used in its place without this press.
  const switchWay =
    selected && other && !snapshot.selected_speech_ready && !snapshot.speech_files_checking
      ? `<div class="plate plate-stack"><div class="row">
      <div class="grow"><span class="row-sub">Talaris is set to ${selected.name}, whose file is not added.</span></div>
      <button class="btn btn-sm" data-action="use-speech-way" data-choice="${other.choice}">Use ${other.name}</button>
    </div></div>`
      : "";

  return `${renderSheetHead("Speech files", isFirstOpen ? undefined : "back")}
    <p class="listen-sub">Talaris needs a speech file to turn sound into text. Recording works without one.</p>
    <div class="plate plate-stack">${rows}</div>
    ${switchWay}
    ${renderSpeechFileError(ui)}
    ${needsSpeechFile(snapshot) && !snapshot.speech_files_checking ? `<p class="footnote">Download opens huggingface.co in your browser, 1.06 GB for both. Then choose Add file. Talaris keeps its own checked copy.</p>` : ""}
    `;
}

// The page is taller than the panel while a file is missing, so its actions sit
// in the sheet's footer, where Add file and Later never scroll out of sight.
function renderSpeechFilesActions(snapshot: AppSnapshotDto, ui: PanelUiState, isFirstOpen: boolean): string {
  const actions = needsSpeechFile(snapshot)
    ? `${isFirstOpen ? `<button class="btn" data-action="skip-speech-files">Later</button>` : ""}
      <button class="btn btn-primary" data-action="import-model"${ui.speechFileBusy ? " disabled" : ""}>${ui.speechFileBusy ? "Checking the file" : "Add file"}</button>`
    : `<button class="btn btn-primary" data-action="close-speech-files">Done</button>`;
  return `<div class="sheet-footer sheet-actions">${actions}</div>`;
}

/** What an import says it did. An unverified file or a stopped queue starts nothing. */
export function importedMessage(snapshot: AppSnapshotDto, done = "Imported"): string {
  const { status } = snapshot.queue;
  const starts = snapshot.selected_speech_ready && status !== "failed" && status !== "paused";
  return starts ? `${done}. Transcribing now` : done;
}

export function isFirstRun(snapshot: AppSnapshotDto, ui: PanelUiState): boolean {
  if (ui.firstRunDismissed || snapshot.recording.active || snapshot.jobs.length > 0) return false;
  if (!snapshot.settings.mic_setup_done) return true;
  if (needsSpeechFilesStep(snapshot)) return true;
  if (snapshot.bundled_both_ready && !snapshot.settings.listening_setup_done) return true;
  if (!snapshot.settings.my_words_setup_done) return true;
  return false;
}

export function voiceRibbonSvg(seed: string, barCount = 16, className = "ribbon"): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const paths = ["", "", ""];
  for (let i = 0; i < barCount; i++) {
    const t = Math.abs(Math.sin((i + 1) * 1.7 + hash) * Math.cos((i + 1) * 0.43 + hash * 0.1));
    const half = 3 + t * 17;
    const speaker = (Math.abs(hash + i * 3) % 10) < 2 ? 0 : (Math.abs(hash + i) % 2) + 1;
    paths[speaker] += `M${i * 5 + 2} ${(22 - half).toFixed(1)}v${(2 * half).toFixed(1)}`;
  }
  return `<svg class="${className}" viewBox="0 0 ${barCount * 5} 44" preserveAspectRatio="none" aria-hidden="true">${paths
    .map((d, idx) => `<path class="voice-${idx}" d="${d}"/>`)
    .join("")}</svg>`;
}

export function progressRingSvg(percent: number): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const circumference = 59.7;
  const offset = (circumference * (1 - clamped / 100)).toFixed(2);
  return `<svg class="ring" viewBox="0 0 24 24" role="img" aria-label="${clamped} percent"><circle cx="12" cy="12" r="9.5"/><circle cx="12" cy="12" r="9.5" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"/></svg>`;
}

function activeJobPercent(snapshot: AppSnapshotDto): number {
  const q = snapshot.queue;
  if (q.total_chunks <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((q.done_chunks / q.total_chunks) * 100)));
}

function activeJobSummary(snapshot: AppSnapshotDto): JobSummaryDto | null {
  const q = snapshot.queue;
  if (q.active_job_id) {
    return snapshot.jobs.find((j) => j.job_id === q.active_job_id) ?? null;
  }
  if (q.paused_job_id) {
    return snapshot.jobs.find((j) => j.job_id === q.paused_job_id) ?? null;
  }
  return snapshot.jobs.find((j) => j.transcribing || j.paused || j.queued) ?? null;
}

function formatMinutesLeft(minutes: number | null | undefined): string | null {
  if (minutes == null || minutes <= 0) return null;
  return `about ${minutes} minute${minutes === 1 ? "" : "s"} left`;
}

function jobStatusText(job: JobSummaryDto, snapshot?: AppSnapshotDto): string {
  const q = snapshot?.queue;
  if (q && q.status === "failed" && q.paused_job_id === job.job_id) {
    return "Stopped. The recording is safe";
  }
  if (job.transcribing) {
    const pct = job.chunks_total > 0 ? Math.round((job.chunks_done / job.chunks_total) * 100) : 0;
    const eta =
      q && q.active_job_id === job.job_id && q.done_chunks > 0
        ? formatMinutesLeft(q.estimated_minutes_left)
        : null;
    return eta ? `Transcribing · ${pct}% · ${eta}` : `Transcribing · ${pct}%`;
  }
  if (job.paused) return "Paused";
  if (job.queued) return "Waiting to transcribe";
  if (job.has_raw_transcript) {
    if (job.checked_highlight_count > 0) {
      return `Ready, ${pluralize(job.checked_highlight_count, "quote")}`;
    }
    return "Ready";
  }
  if (job.recording_status === "recovered") return "Recovered";
  if (job.recording_status === "finished") return "Saved";
  return formatClock(job.duration_ms);
}

/** Why a transcription stopped, and the one step that moves it on. */
export function failedTranscription(snapshot: AppSnapshotDto) {
  const q = snapshot.queue;
  const reason = q.last_error_message ?? describeTranscriptionError(q.last_error);
  const goOn = { action: "queue-resume", label: "Go on" };
  // Short of memory, Go on tries again; only adding Fast makes the file the news.
  const fastAdded = /free memory for more accurate/i.test(reason) && snapshot.fast_file_added;
  if (!fastAdded && !/speech (model|file) is missing/i.test(reason)) {
    return { heading: problemHeading(reason), reason, next: goOn };
  }
  if (fastAdded || snapshot.selected_speech_ready) {
    return {
      heading: "Ready to go on",
      reason: "The speech file is ready. The recording is safe. Go on to finish turning it into text.",
      next: goOn,
    };
  }
  const next = reason.includes("under Speech model")
    ? { action: "go-models", label: "Speech model" }
    : { action: "go-speech-files", label: "Speech files" };
  return { heading: problemHeading(reason), reason, next };
}

function renderActiveQueueRow(snapshot: AppSnapshotDto): string {
  const q = snapshot.queue;
  const active = activeJobSummary(snapshot);
  const title = active ? jobDisplayName(active) : (q.active_interview_id ?? "Interview");
  const pct = activeJobPercent(snapshot);
  const isFailed = q.status === "failed";
  const isPaused = q.status === "paused" || (!active?.transcribing && Boolean(active?.paused));
  const isQueued = q.status === "queued";
  const eta = !isPaused && !isQueued && !isFailed && q.done_chunks > 0 ? formatMinutesLeft(q.estimated_minutes_left) : null;
  const failed = isFailed ? failedTranscription(snapshot) : null;
  const statusLine = failed
    ? failed.reason
    : isPaused
      ? `Paused · ${pct}%`
      : isQueued
        ? "Waiting to transcribe"
        : eta
          ? `Turning into text, ${eta}`
          : `Transcribing · ${pct}%`;

  if (failed) {
    return `<div class="row">
      <span class="danger-icon">${icon("triangle-alert")}</span>
      <div class="grow">
        <span class="row-title is-name">${escapeHtml(title)}</span>
        <span class="row-sub">${escapeHtml(statusLine)}</span>
      </div>
      <button class="btn btn-sm" data-action="${failed.next.action}">${failed.next.label}</button>
    </div>`;
  }

  return `<div class="row">
    ${progressRingSvg(pct)}
    <div class="grow">
      <span class="row-title is-name">${escapeHtml(title)}</span>
      <span class="row-sub mono">${escapeHtml(statusLine)}</span>
    </div>
    <button class="round round-sm" data-action="${isPaused ? "queue-resume" : "queue-pause"}" aria-label="${isPaused ? "Resume transcription" : "Pause transcription"}" title="${isPaused ? "Resume transcription" : "Pause transcription"}">${icon(isPaused ? "play" : "pause")}</button>
    <button class="round round-sm" data-action="menu-job" aria-label="Transcription options" title="Transcription options">${icon("ellipsis")}</button>
  </div>`;
}

function renderSheetHead(title: string, backAction?: string, isName = false): string {
  return `<div class="sheet-head">
    ${backAction ? `<button class="round" data-action="${backAction}" aria-label="Back" title="Back">${icon("chevron-left")}</button>` : ""}
    <h1${isName ? ` class="is-name"` : ""}>${escapeHtml(title)}</h1>
  </div>`;
}

function renderSplitExportButton(format: ExportFormat): string {
  return `<div class="split sheet-split">
    <button class="btn btn-primary" data-action="export-primary">${escapeHtml(formatExportButtonLabel(format))}</button>
    <button class="btn btn-primary" data-action="menu-fmt" aria-label="Other formats" title="Other formats">${icon("chevron-down")}</button>
  </div>`;
}

function renderMicTestMeter(ui: PanelUiState): string {
  const state = ui.micTestState ?? (ui.micTested ? "heard" : "idle");
  if (state === "idle") return "";
  const pct =
    state === "listening"
      ? 45
      : state === "heard"
        ? Math.max(35, Math.min(100, Math.round((ui.micTestPeak ?? 0.6) * 100)))
        : 6;
  const cls = state === "heard" ? " is-ok" : state === "listening" ? "" : " is-warn";
  return `<div class="mic-meter${cls}" aria-hidden="true"><i style="width:${pct}%"></i></div>`;
}

function renderOtherMicrophones(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  if (ui.micTestState !== "silent" && ui.micTestState !== "failed") return "";
  const devices = ui.inputDevices ?? [];
  const current = snapshot.settings.input_device ?? "";
  const others = devices.filter((d) => d.name !== current);
  if (others.length === 0) return "";
  return `<div class="mic-device-list">${others
    .map(
      (d) =>
        `<button class="btn btn-sm" data-action="set-input-device" data-device="${escapeHtml(d.name)}">${icon("mic")}<span>Try ${escapeHtml(d.name)}</span></button>`,
    )
    .join("")}</div>`;
}

function renderListeningPage(
  snapshot: AppSnapshotDto,
  isFirstOpen: boolean,
): string {
  const s = snapshot.settings;
  const fastTime = formatMeasuredDuration(s.measured_fast_seconds_per_hour);
  const accTime = formatMeasuredDuration(s.measured_accurate_seconds_per_hour);
  const fastAdded = speechFileAdded(snapshot, "fast");
  const accAdded = speechFileAdded(snapshot, "accurate");
  const measuredChoice = suggestedListeningChoice(s.measured_accurate_seconds_per_hour);
  const suggested = measuredChoice === "accurate" && !accAdded ? null : measuredChoice;
  const autoChoice: ListeningChoice = suggested ?? "fast";

  if (isFirstOpen && s.first_open_listening === "none") {
    return `<div class="welcome-hero">
      <h1>Talaris is ready</h1>
      <p>It uses ${escapeHtml(listeningChoiceLabel(autoChoice))} on this PC. You can change that in Settings.</p>
    </div>
    <div class="welcome-actions">
      <button class="btn btn-primary" data-action="pick-listening" data-choice="${autoChoice}">Go on</button>
    </div>`;
  }

  const notTimed = Boolean(snapshot.timing_failed);
  const allTimed =
    (!fastAdded || Boolean(fastTime)) && (!accAdded || Boolean(accTime)) && Boolean(fastTime || accTime);
  const subText =
    allTimed
      ? "Time for a 1-hour interview, tried on this PC just now."
      : notTimed
        ? "Talaris could not time this PC. You can still pick."
        : "Pick how Talaris listens. Time updates once this PC is measured.";

  const noticeHtml = snapshot.listening_notice
    ? `<div class="plate plate-stack"><div class="warning">${icon("triangle-alert")}<div class="grow"><span class="row-sub">${escapeHtml(snapshot.listening_notice)}</span></div></div></div>`
    : "";

  const way = (choice: ListeningChoice, name: string, time: string | null, desc: string): string => {
    const isSuggested = suggested === choice;
    const isCurrent = !isFirstOpen && (s.listening_choice ?? "fast") === choice;
    const cls = isSuggested || isCurrent ? "listen-way is-rec" : "listen-way";
    if (!speechFileAdded(snapshot, choice)) {
      const missing = snapshot.speech_files_checking ? "Checking" : "Not added";
      return `<button class="listen-way" data-action="go-speech-files">
        <b>${escapeHtml(name)}</b>
        <span class="listen-way-min">${missing}</span>
        <span class="listen-way-desc">${escapeHtml(desc)}</span>
      </button>`;
    }
    const minText = time ?? (notTimed ? "Not timed" : "Timing this PC");
    const badge = isSuggested
      ? `<span class="listen-way-tag">Suggested for this PC</span>`
      : isCurrent
        ? `<span class="listen-way-tag">Selected now</span>`
        : "";
    return `<button class="${cls}" data-action="pick-listening" data-choice="${choice}">
      <b>${escapeHtml(name)}</b>
      <span class="listen-way-min">${escapeHtml(minText)}</span>
      <span class="listen-way-desc">${escapeHtml(desc)}</span>
      ${badge}
    </button>`;
  };

  return `${renderSheetHead("How should Talaris listen?", isFirstOpen ? undefined : "back")}
    <p class="listen-sub">${escapeHtml(subText)}</p>
    ${noticeHtml}
    ${way(
      "fast",
      "Fast",
      fastTime,
      accAdded
        ? "For regular laptops. Text comes soon, then Talaris listens again to the parts you will quote."
        : snapshot.speech_files_checking
          ? "For regular laptops. Text comes soon."
          : "For regular laptops. Text comes soon. Add More accurate for a second listen to your quotes.",
    )}
    ${way(
      "accurate",
      "More accurate",
      accTime,
      "Listens carefully to every minute. Good for a night when the PC is plugged in.",
    )}
    <p class="listen-foot">${fastAdded && accAdded ? "Both work offline." : snapshot.speech_files_checking ? "Checking the speech files." : "Add the missing speech file to pick that way."}</p>`;
}

function renderMyWordsPage(
  snapshot: AppSnapshotDto,
  ui: PanelUiState,
  isFirstOpen: boolean,
): string {
  const s = snapshot.settings;
  const raw = ui.myWordsText ?? (s.my_words ?? []).map((w) => w.text).join(", ");
  const entries = parseMyWordsText(raw, ui.myWordsOverrides ?? {}, s.my_words ?? []);
  const mode: WordMatchMode = ui.myWordsMode ?? s.word_match_mode ?? "auto";
  const count = entries.length;
  const saveLabel = count > 0 ? `Save ${count} word${count === 1 ? "" : "s"}` : "Save";

  const tagsHtml =
    entries.length > 0
      ? entries
          .map((e) => {
            const key = e.text.toLowerCase();
            const stateLabel = e.hidden ? "Hidden in saved files" : "Shown in saved files";
            return `<button class="tag" type="button" data-action="toggle-my-word" data-key="${escapeHtml(key)}" aria-pressed="${e.hidden}" aria-label="${escapeHtml(e.text)}: ${stateLabel}. Press to change." title="${stateLabel}">${e.hidden ? icon("lock") : ""}${escapeHtml(e.text)}</button>`;
          })
          .join("")
      : `<span class="my-words-quiet">No words yet</span>`;

  return `${renderSheetHead("My words", isFirstOpen ? undefined : "back")}
    <div class="plate my-words-card">
    <p class="my-words-sub">Paste your thesis title, places and names once. Talaris listens for them in every interview.</p>
    <label class="my-words-label" for="my-words-input">Separate with commas or new lines (up to 60)</label>
    <textarea id="my-words-input" class="my-words-input" data-field="my-words" spellcheck="false" placeholder="GCash, Brgy. San Roque, Ate Liwayway">${escapeHtml(raw)}</textarea>
    <div class="my-words-tags" aria-label="Words found">${tagsHtml}</div>
    <p class="my-words-hint">${icon("lock")} A locked name reads [name] in saved and copied text, and proof clips are silent there. Only the name as typed is found. Review and a copied interview folder keep it. Press a word to change it.</p>
    </div>
    <div class="my-words-mode">
      <span>A word that sounds like yours</span>
      <div class="mode-toggle" role="group" aria-label="A word that sounds like yours">
        <button type="button" class="seg-btn${mode === "hear" ? " seg-active" : ""}" data-action="set-my-words-mode" data-mode="hear" aria-pressed="${mode === "hear"}">Hear each one</button>
        <button type="button" class="seg-btn${mode === "auto" ? " seg-active" : ""}" data-action="set-my-words-mode" data-mode="auto" aria-pressed="${mode === "auto"}">Change by itself</button>
      </div>
    </div>
    <div class="my-words-actions">
      <button type="button" class="btn btn-primary" data-action="save-my-words">${saveLabel}</button>
      ${isFirstOpen ? `<button type="button" class="btn" data-action="skip-my-words">Later</button>` : ""}
    </div>`;
}

/** Shown when the next interview could not be turned into text. */
function renderNoSpeechFile(snapshot: AppSnapshotDto): string {
  if (snapshot.selected_speech_ready || snapshot.speech_files_checking) return "";
  const way = selectedWay(snapshot);
  const custom = !way && snapshot.selected_model;
  const anyAdded = SPEECH_FILES.some((f) => speechFileAdded(snapshot, f.choice));
  const title = custom
    ? `The ${custom} speech model is not added`
    : way && anyAdded
      ? `The ${way.name} speech file is not added`
      : "No speech file yet";
  const [action, label] = custom ? ["go-models", "Speech model"] : ["go-speech-files", "Speech files"];
  return `<div class="plate plate-stack">
    <div class="row">
      <div class="grow">
        <span class="row-title">${escapeHtml(title)}</span>
        <span class="row-sub">Recordings are kept. Add one to get text.</span>
      </div>
      <button class="btn btn-sm" data-action="${action}">${label}</button>
    </div>
  </div>`;
}

function renderRecordPage(snapshot: AppSnapshotDto, ui: PanelUiState, logos: PanelLogos): string {
  if (isFirstRun(snapshot, ui)) {
    if (snapshot.settings.mic_setup_done && needsSpeechFilesStep(snapshot)) {
      return renderSpeechFilesPage(snapshot, ui, true);
    }
    if (snapshot.settings.mic_setup_done && snapshot.bundled_both_ready && !snapshot.settings.listening_setup_done) {
      return renderListeningPage(snapshot, true);
    }
    if (
      snapshot.settings.mic_setup_done &&
      (!snapshot.bundled_both_ready || snapshot.settings.listening_setup_done) &&
      !snapshot.settings.my_words_setup_done
    ) {
      return renderMyWordsPage(snapshot, ui, true);
    }
    const hasModel = Boolean(snapshot.selected_speech_ready);
    const micState = ui.micTestState ?? (ui.micTested ? "heard" : "idle");

    if (micState === "heard") {
      return `<div class="welcome-hero">
        <div class="welcome-big-mic row-icon-ok">${icon("circle-check")}</div>
        <h1>Talaris hears you</h1>
        <p aria-live="polite">This microphone is ready for the interview.</p>
      </div>
      <div class="welcome-actions">
        <button class="btn btn-primary" data-action="finish-first-run">${needsSpeechFilesStep(snapshot) || (snapshot.bundled_both_ready && !snapshot.settings.listening_setup_done) ? "Go on" : "Done"}</button>
        <button class="btn btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Try a practice interview</span></button>
      </div>`;
    }

    if (micState === "silent" || micState === "failed") {
      const failure = micState === "failed" ? (ui.micTestMessage ?? "") : "";
      return `<div class="welcome-hero">
        <div class="welcome-big-mic is-warn">${icon("triangle-alert")}</div>
        <h1>${escapeHtml(failure ? problemHeading(failure) : "No sound yet")}</h1>
        <p aria-live="polite">${escapeHtml(failure ? problemAdvice(failure) : "Try another microphone, or check that this one is not muted.")}</p>
      </div>
      ${renderOtherMicrophones(snapshot, ui)}
      <div class="welcome-actions">
        <button class="btn btn-primary" data-action="first-run-mic">Test again</button>
        ${
          microphoneBlocked(failure)
            ? `<button class="btn btn-quiet" data-action="open-microphone-settings">Open microphone settings</button>`
            : `<button class="btn btn-quiet" data-action="open-sound-settings">Open Windows sound settings</button>`
        }
        <button class="btn btn-quiet" data-action="skip-first-run">Skip for now</button>
      </div>`;
    }

    const micSub =
      micState === "listening"
        ? "Listening for four seconds. Say a few words"
        : ui.micTestMessage
          ? ui.micTestMessage
          : "4-second test, not kept";
    const speechSub = hasModel
      ? "Ready to use"
      : snapshot.speech_files_checking
        ? "Checking the speech files"
        : "Add it after the microphone check";
    const showMicTip = micState === "idle" && isTipVisible(snapshot.settings, TIP_IDS.setupMic);

    return `<div class="welcome-hero">
      <img class="welcome-logo welcome-logo-light" src="${escapeHtml(logos.light)}" alt="Talaris" />
      <img class="welcome-logo welcome-logo-dark" src="${escapeHtml(logos.dark)}" alt="Talaris" />
      <h1>Welcome to Talaris</h1>
      <p>One check, then you can record. Ask people before you record them.</p>
    </div>
    <div class="plate plate-stack">
      <div class="row">
        <span class="${hasModel ? "row-icon-ok" : ""}">${icon(hasModel ? "circle-check" : "circle-dashed")}</span>
        <div class="grow">
          <span class="row-title">Speech to text</span>
          <span class="row-sub">${escapeHtml(speechSub)}</span>
        </div>
      </div>
      <div class="row">
        <span class="${micState === "listening" ? "row-icon-warn" : ""}">${icon("mic")}</span>
        <div class="grow">
          <span class="row-title">Microphone</span>
          <span class="row-sub">${escapeHtml(micSub)}</span>
          ${renderMicTestMeter(ui)}
        </div>
        <button class="btn btn-sm btn-primary" data-action="first-run-mic"${micState !== "listening" ? "" : " disabled"}>${micState === "listening" ? "Listening" : "Test"}</button>
      </div>
    </div>
    ${showMicTip ? `<div class="welcome-center"><p class="tip-pill">${icon("mic")}<span>Press Test and say a few words.</span></p></div>` : ""}
    <div class="welcome-center">
      <button class="btn btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Try a practice interview</span></button>
      <button class="btn btn-quiet" data-action="skip-first-run">Skip for now</button>
    </div>`;
  }

  return `<div class="record-hero">
    <button class="record" data-action="start-record" aria-label="Start recording"${ui.recordTransitionInFlight ? " disabled" : ""}><i></i></button>
    <h1>${ui.recordTransitionInFlight ? "Starting" : "Start recording"}</h1>
    <p>${ui.recordTransitionInFlight ? "Opening the microphone" : "The microphone is off. Ask before you record."}</p>
    <button class="btn" data-action="import-audio">${icon("import")}Import audio</button>
  </div>
  ${renderNoSpeechFile(snapshot)}`;
}

function renderListPage(snapshot: AppSnapshotDto): string {
  const q = snapshot.queue;
  const showActive = q.status === "running" || q.status === "paused" || q.status === "queued" || q.status === "failed";
  const activeId = activeJobSummary(snapshot)?.job_id ?? null;
  const otherJobs = snapshot.jobs.filter((j) => !(showActive && j.job_id === activeId));

  let rows = "";
  if (showActive) rows += renderActiveQueueRow(snapshot);
  if (otherJobs.length === 0 && !showActive) {
    rows = `<div class="empty-state"><b>No interviews yet</b>Record one, bring in audio, or practise.
      <div class="welcome-actions" style="margin-top:12px">
        <button class="btn btn-sm" data-action="import-audio">${icon("import")}<span>Bring in audio</span></button>
        <button class="btn btn-sm btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Practice first</span></button>
      </div>
    </div>`;
  } else {
    rows += otherJobs
      .map(
        (job) => `<button class="row" data-action="open-job" data-job-id="${escapeHtml(job.job_id)}">
          ${voiceRibbonSvg(job.job_id, 12, "ribbon row-ribbon")}
          <div class="grow">
            <span class="row-title is-name">${escapeHtml(jobDisplayName(job))}</span>
            <span class="row-sub">${escapeHtml(jobStatusText(job, snapshot))}</span>
            ${markRow(job.ask, "row-sub")}
          </div>
          <span class="row-chevron">${icon("chevron-right")}</span>
        </button>`,
      )
      .join("");
  }

  return `${renderSheetHead("Interviews")}<div class="plate plate-stack">${rows}</div>`;
}

const LISTEN_ICONS = {
  done: ["circle-check", "row-icon-ok"],
  listening: ["audio-lines", ""],
  waiting: ["pause", "row-icon-warn"],
} as const;

export function renderListenRows(detail: JobDetailDto | null): string {
  const row = (state: keyof typeof LISTEN_ICONS, text: string) => {
    const [name, tone] = LISTEN_ICONS[state];
    return `<div class="row"><span class="${tone}">${icon(name)}</span><div class="grow"><span class="row-title">${escapeHtml(text)}</span></div></div>`;
  };
  const second = detail ? listenRow(detail) : null;
  return `<div class="plate plate-stack listen-rows">${row("done", "Text is ready")}${second ? row(second.state, second.text) : ""}</div>`;
}

function renderItemPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const job = snapshot.jobs.find((j) => j.job_id === ui.selectedJobId);
  if (!job) return renderListPage(snapshot);
  const lastFmt = job.last_export_format ?? snapshot.settings.last_export_format;
  const ready = job.has_raw_transcript;

  return `${renderSheetHead(jobDisplayName(job), "back", true)}
    <div class="sheet-ribbon">${voiceRibbonSvg(job.job_id, 48, "ribbon")}</div>
    ${ready ? renderSplitExportButton(lastFmt) : ""}
    ${
      ready
        ? `<div class="tiles sheet-tiles">
            <button class="tile" data-action="go-quotes">${icon("quote")}Copy a quote</button>
            <button class="tile" data-action="copy-all">${icon("copy")}Copy all text</button>
            <button class="tile" data-action="go-ai">${icon("message-square-text")}Ask AI</button>
          </div>`
        : job.has_audio && !job.queued && !job.transcribing && !job.paused
          ? `<div class="sheet-split"><button class="btn btn-primary" style="width:100%" data-action="enqueue-job" data-job-id="${escapeHtml(job.job_id)}">Transcribe audio</button></div>`
          : job.transcribing || job.paused || job.queued
            ? `<div class="plate plate-stack">${renderActiveQueueRow(snapshot)}</div>`
            : ""
    }
    ${ready ? renderListenRows(ui.selectedDetail?.job_id === job.job_id ? ui.selectedDetail : null) : ""}
    <div class="plate plate-stack">
      <button class="row" data-action="open-review" data-job-id="${escapeHtml(job.job_id)}">
        ${icon("app-window")}
        <div class="grow">
          <span class="row-title">Open in Review</span>
          <span class="row-sub">Listen, fix speakers, choose quotes</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>`;
}

function renderQuotesPage(ui: PanelUiState): string {
  const checked = ui.selectedDetail?.highlights.filter((h) => h.checked) ?? [];
  const copyFailPlate = ui.copyFailedMessage
    ? `<div class="plate plate-stack">
        <div class="warning">
          ${icon("triangle-alert")}
          <div class="grow">
            <span class="row-title">Windows did not accept the copy</span>
            <span class="row-sub">${escapeHtml(ui.copyFailedMessage)}</span>
            <div class="actions notice-actions">
              <button class="btn btn-sm btn-primary" data-action="retry-copy">Try again</button>
            </div>
          </div>
        </div>
        <div class="panel-textarea-wrap">
          <textarea id="copy-fallback-text" readonly rows="4" aria-label="Text kept visible after copy failure">${escapeHtml(ui.copyFailedText)}</textarea>
        </div>
      </div>`
    : "";

  const list =
    checked.length === 0
      ? `<div class="empty-state"><b>No checked quotes yet</b>Listen to one in Review, then tick it.</div>`
      : checked
          .map(
            (hl) => `<button class="row" data-action="copy-quote" data-highlight-index="${hl.index}">
              <div class="grow">
                <span class="panel-quote-text">\u201c${escapeHtml(hl.text)}\u201d</span>
                <span class="row-sub">${escapeHtml(`${hl.participant_code ?? "Speaker"} · ${hl.time_range}`)}</span>
              </div>
              <span class="row-chevron">${icon("copy")}</span>
            </button>`,
          )
          .join("");

  return `${renderSheetHead("Copy a quote", "back")}${copyFailPlate}<div class="plate plate-stack">${list}</div><p class="footnote">Speaker, time and interview are added for you.</p>`;
}

function renderSettingsPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const s = snapshot.settings;
  const mode: QueueMode = s.mode;
  const notesName = s.notes_folder ? s.notes_folder.split(/[\\/]/).pop() || s.notes_folder : "Choose folder";
  const engineState = s.whisper_cli_path ? "Found" : "Choose file";

  const wakeError =
    ui.shortcutError && ui.capturingShortcut !== "mark"
      ? `<span class="row-error">${icon("triangle-alert")}${escapeHtml(ui.shortcutError)}</span>`
      : "";
  const markError =
    ui.shortcutError && ui.capturingShortcut === "mark"
      ? `<span class="row-error">${icon("triangle-alert")}${escapeHtml(ui.shortcutError)}</span>`
      : "";

  const micLabel = s.input_device?.trim() || "Windows default";
  const micState = ui.micTestState ?? (ui.micTested ? "heard" : "idle");
  const micSub =
    micState === "listening"
      ? "Listening for 4 seconds. Say a few words"
      : ui.micTestMessage ?? micLabel;
  const jobsBytes = snapshot.jobs_bytes ?? 0;

  return `${renderSheetHead("Settings")}
    <div class="plate plate-stack">
      <button class="row" data-action="go-help">
        ${icon("circle-help")}
        <div class="grow">
          <span class="row-title">Help and practice</span>
          <span class="row-sub">Your next step, the keys, a sample interview</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>
    <p class="section-label">Microphone</p>
    <div class="plate plate-stack">
      <button class="row" data-action="menu-mic">
        <div class="grow">Input device</div>
        <span class="row-value">${escapeHtml(micLabel)}</span>
        <span class="row-chevron">${icon("chevron-down")}</span>
      </button>
      <div class="row">
        <div class="grow">
          <span class="row-title">Check microphone</span>
          <span class="row-sub">${escapeHtml(micSub)}</span>
          ${renderMicTestMeter(ui)}
          ${microphoneBlocked(micSub) ? `<div class="mic-device-list"><button class="btn btn-sm" data-action="open-microphone-settings">Open microphone settings</button></div>` : ""}
          ${renderOtherMicrophones(snapshot, ui)}
        </div>
        <button class="btn btn-sm" data-action="test-mic"${micState === "listening" ? " disabled" : ""}>${micState === "listening" ? "Listening" : "Test"}</button>
      </div>
    </div>
    <p class="section-label">Shortcuts</p>
    <div class="plate plate-stack">
      <div class="row shortcut-row">
        <div class="grow">
          <span class="row-title">Show or hide Talaris</span>
          ${wakeError}
        </div>
        <button class="btn btn-sm" data-action="capture-shortcut" data-which="wake">${escapeHtml(ui.capturingShortcut === "wake" ? "Press keys" : s.wake_shortcut)}</button>
      </div>
      <div class="row shortcut-row">
        <div class="grow">
          <span class="row-title">Mark a moment</span>
          ${markError}
        </div>
        <button class="btn btn-sm" data-action="capture-shortcut" data-which="mark">${escapeHtml(ui.capturingShortcut === "mark" ? "Press keys" : s.mark_shortcut)}</button>
      </div>
    </div>
    <p class="section-label">Transcription</p>
    <div class="plate plate-stack">
      <button class="row" data-action="go-listening">
        <div class="grow">
          <span class="row-title">Listening</span>
          <span class="row-sub">${escapeHtml(listeningSummaryText(s))}</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="go-my-words">
        <div class="grow">
          <span class="row-title">My words</span>
          <span class="row-sub">${escapeHtml(myWordsSummaryText(s))}</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="go-speech-files">
        <div class="grow">Speech files</div>
        <span class="row-value">${escapeHtml(speechFilesSummary(snapshot))}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="go-models">
        <div class="grow">Speech model</div>
        <span class="row-value">${escapeHtml(s.model_name)}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <div class="row">
        <div class="grow">Speed</div>
        <div class="mode-toggle" role="group" aria-label="Speed">
          <button class="seg-btn${mode === "quiet" ? " seg-active" : ""}" data-action="set-mode" data-mode="quiet" aria-pressed="${mode === "quiet"}">Quiet</button>
          <button class="seg-btn${mode === "fast" ? " seg-active" : ""}" data-action="set-mode" data-mode="fast" aria-pressed="${mode === "fast"}">Fast</button>
        </div>
      </div>
      <button class="row" data-action="menu-lang">
        <div class="grow">Language</div>
        <span class="row-value">${escapeHtml(languageLabel(s.language))}</span>
        <span class="row-chevron">${icon("chevron-down")}</span>
      </button>
    </div>
    <p class="section-label">Files</p>
    <div class="plate plate-stack">
      <button class="row" data-action="pick-notes">
        <div class="grow">Notes folder</div>
        <span class="row-value">${escapeHtml(notesName)}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="pick-engine">
        <div class="grow">Transcription engine</div>
        <span class="row-value">${escapeHtml(engineState)}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="go-storage">
        <div class="grow">Storage</div>
        <span class="row-value">${escapeHtml(formatBytes(jobsBytes))}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>
    <p class="section-label">Appearance</p>
    <div class="plate plate-stack">
      <div class="row">
        <div class="grow">
          <span class="row-title">Liquid glass</span>
          <span class="row-sub">${ui.solid ? "Surfaces stay solid: no graphics acceleration" : s.desktop_glass ? "Bend the desktop behind the panel" : "Uses the frosted window instead"}</span>
        </div>
        <div class="mode-toggle" role="group" aria-label="Liquid glass">
          <button class="seg-btn${s.desktop_glass ? " seg-active" : ""}" data-action="set-desktop-glass" data-enabled="true" aria-pressed="${s.desktop_glass}">On</button>
          <button class="seg-btn${!s.desktop_glass ? " seg-active" : ""}" data-action="set-desktop-glass" data-enabled="false" aria-pressed="${!s.desktop_glass}">Off</button>
        </div>
      </div>
    </div>`;
}

function renderModelsPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const names = ui.models.length > 0 ? ui.models : [
    { name: "Tiny", file: "", size: 78 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
    { name: "Base", file: "", size: 148 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
    { name: "Small", file: "", size: 488 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
    { name: "Medium", file: "", size: 1536 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
  ];

  const rows = names
    .map((m) => {
      const meta = MODEL_META[m.name] ?? { ramLabel: "Memory not measured yet", ramPercent: 0, fallbackSize: formatBytes(m.size) };
      const selected = snapshot.settings.model_name === m.name;
      const sizeText = m.size > 0 ? formatBytes(m.size) : meta.fallbackSize;
      const bar = meta.ramPercent > 0 ? `<div class="memory panel-model-mem"><i style="width:${meta.ramPercent}%"></i></div>` : "";
      const body = `<div class="grow"><span class="row-title">${escapeHtml(m.name)}</span><span class="row-sub">${escapeHtml(meta.ramLabel)}</span>${bar}</div>`;

      if (m.installed) {
        return `<button class="row" role="radio" aria-checked="${selected}" data-action="select-model" data-model="${escapeHtml(m.name)}">${body}<span class="row-value">${escapeHtml(sizeText)}</span>${selected ? `<span class="row-icon-ok">${icon("check")}</span>` : `<span class="panel-menu-icon-spacer"></span>`}</button>`;
      }
      const reading =
        snapshot.speech_files_checking && (m.name === "Small" || m.name === "Large v3 Turbo");
      return `<div class="panel-model-row">${body}${reading ? `<span class="row-value">Checking</span>` : `<button class="btn btn-sm" data-action="import-model">Add file</button>`}</div>`;
    })
    .join("");

  return `${renderSheetHead("Speech model", "back")}
    <div class="plate plate-stack" role="radiogroup" aria-label="Speech model">${rows}</div>
    ${renderSpeechFileError(ui)}
    <p class="footnote">Larger models hear more and use more memory.</p>`;
}

function renderHelpPage(snapshot: AppSnapshotDto): string {
  const hasJobs = snapshot.jobs.length > 0;
  const nextLabel = hasJobs ? "Open Interviews" : "Record an interview";
  const nextAction = hasJobs ? "go-list-tab" : "go-record-tab";
  const keysHtml = HELP_KEYS.map(
    (item) => `<div class="row">
      <div class="grow">${escapeHtml(item.label)}</div>
      <kbd>${escapeHtml(item.key)}</kbd>
    </div>`,
  ).join("");

  return `${renderSheetHead("Help", "back")}
    <p class="section-label">Your next step</p>
    <div class="welcome-actions">
      <button class="btn btn-primary" data-action="${nextAction}">${escapeHtml(nextLabel)}</button>
    </div>
    <p class="section-label">Keys while checking</p>
    <div class="plate plate-stack help-keys">${keysHtml}</div>
    <p class="section-label">Where things are</p>
    <div class="plate plate-stack">
      <div class="row">
        ${icon("folder")}
        <div class="grow">
          <span class="row-title">Sound and text</span>
          <span class="row-sub">In the Talaris folder on this PC</span>
        </div>
        <button class="btn btn-sm" data-action="open-folder">Open</button>
      </div>
      <div class="row">
        ${icon("folder")}
        <div class="grow">
          <span class="row-title">Saved files</span>
          <span class="row-sub">Where you saved them last</span>
        </div>
        <button class="btn btn-sm" data-action="open-notes-folder">Open</button>
      </div>
    </div>
    ${renderHelpPrivacy()}
    <div class="welcome-actions">
      <button class="btn btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Practice again</span></button>
      <button class="btn btn-quiet" data-action="reset-tips">Show the tips again</button>
    </div>`;
}

function renderStoragePage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const installedModelsBytes = ui.models
    .filter((m) => m.installed)
    .reduce((sum, m) => sum + m.size, 0);
  const interviewsBytes = snapshot.jobs_bytes ?? 0;
  const interviewsCount = snapshot.jobs.length;
  const totalBytes = interviewsBytes + installedModelsBytes;
  const interviewsPct = totalBytes > 0 ? Math.round((interviewsBytes / totalBytes) * 100) : 0;
  const modelsPct = totalBytes > 0 ? Math.round((installedModelsBytes / totalBytes) * 100) : 0;

  return `${renderSheetHead("Storage", "back")}
    ${renderEncryptionStatus(snapshot.protection ?? NO_PROTECTION)}
    <div class="storage-total">
      <h2 class="big-stat">${escapeHtml(formatBytes(totalBytes))}</h2>
      <p class="big-sub">Everything Talaris keeps on this PC</p>
    </div>
    <div class="plate plate-stack">
      <div class="row">
        <div class="grow">
          <span class="row-title">Interviews</span>
          <span class="row-sub">${escapeHtml(pluralize(interviewsCount, "interview"))} stored locally</span>
          <div class="memory panel-model-mem"><i style="width:${interviewsPct}%"></i></div>
        </div>
        <span class="row-value">${escapeHtml(formatBytes(interviewsBytes))}</span>
      </div>
      <div class="row">
        <div class="grow">
          <span class="row-title">Speech models</span>
          <div class="memory panel-model-mem"><i style="width:${modelsPct}%"></i></div>
        </div>
        <span class="row-value">${escapeHtml(installedModelsBytes > 0 ? formatBytes(installedModelsBytes) : "None")}</span>
      </div>
      <button class="row" data-action="open-folder">
        <div class="grow">Open interviews folder</div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>`;
}

function renderRecoveryKeyPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  return `${renderSheetHead("Recovery key", "back")}
    ${renderRecoveryKey(snapshot.protection ?? NO_PROTECTION, ui.protection ?? createProtectionUi())}`;
}

function renderVoiceNotesPage(ui: PanelUiState): string {
  const notes = ui.voiceNotes ?? [];
  const count = notes.length;
  const totalMs = totalVoiceNotesDurationMs(notes);
  const participant = ui.voiceNotesParticipantCode?.trim() || "P01";
  const allOrdered = ui.voiceNotesOrderedByName === true;

  const badge = totalMs !== null ? `<span class="badge">${escapeHtml(formatClock(totalMs))}</span>` : "";
  const orderLine = allOrdered
    ? `<p class="voice-notes-ordered">${icon("circle-check")}In order, by the time in each file name</p>`
    : `<p class="voice-notes-ordered is-check">${icon("triangle-alert")}Check the order</p>`;

  const rows = notes
    .map((n, i) => {
      const lengthText = n.durationMs !== null ? ` · ${formatClock(n.durationMs)}` : "";
      const isParticipant = n.sender === "participant";
      const moveControls = allOrdered
        ? ""
        : `<div class="voice-note-move">
            <button class="round round-sm" data-action="voice-note-move-up" data-index="${i}" aria-label="Move note ${i + 1} up" title="Move up"${i === 0 ? " disabled" : ""}>${icon("arrow-up")}</button>
            <button class="round round-sm" data-action="voice-note-move-down" data-index="${i}" aria-label="Move note ${i + 1} down" title="Move down"${i === count - 1 ? " disabled" : ""}>${icon("arrow-down")}</button>
          </div>`;
      return `<div class="voice-note-row" data-note-index="${i}"${allOrdered ? "" : ' draggable="true" tabindex="0"'}>
        ${moveControls}
        <div class="voice-note-meta">
          <b>${escapeHtml(n.dateLabel)}</b>${escapeHtml(lengthText)}
          <small>${escapeHtml(n.source)} · ${escapeHtml(n.fileName)}</small>
        </div>
        <div class="mode-toggle" role="group" aria-label="Who sent note ${i + 1}">
          <button class="seg-btn${isParticipant ? " seg-active" : ""}" data-action="voice-note-sender" data-index="${i}" data-sender="participant" aria-pressed="${isParticipant}">${escapeHtml(participant)}</button>
          <button class="seg-btn${!isParticipant ? " seg-active" : ""}" data-action="voice-note-sender" data-index="${i}" data-sender="me" aria-pressed="${!isParticipant}">Me</button>
        </div>
      </div>`;
    })
    .join("");

  return `<div class="sheet-head"><h1>${escapeHtml(pluralize(count, "voice note"))}</h1>${badge}</div>
    ${orderLine}
    <div class="plate plate-stack">${rows}</div>
    <div class="voice-note-actions">
      <button class="btn btn-primary" data-action="voice-notes-make-one"${count === 0 ? " disabled" : ""}>Make one interview</button>
    </div>
    <div class="voice-note-separate">
      <button class="btn btn-sm btn-quiet" data-action="voice-notes-keep-separate"${count === 0 ? " disabled" : ""}>Keep ${count} separate</button>
    </div>`;
}

/** It can wait: not over a recording, a task in hand or the key's own page. */
function showsRecoveryReminder(snapshot: AppSnapshotDto, ui: PanelUiState): boolean {
  const view = currentPanelView(ui);
  if (snapshot.recording.active || ui.dropping || (view !== "rec" && view !== "list" && view !== "set")) return false;
  return needsRecoveryReminder(snapshot.protection, snapshot.jobs.length, snapshot.settings.recovery_reminder_dismissed);
}

/**
 * What a new snapshot does to the notices. True when it brought a failed tray
 * Start or Stop, which the caller then takes from the app.
 */
export function noticesAfter(ui: PanelUiState, next: AppSnapshotDto, wasRecording: boolean): boolean {
  // A recording that started answers whatever kept the last one from starting.
  if (next.recording.active && !wasRecording) {
    ui.problemMessage = null;
    ui.stoppedPart = null;
  }
  if (!next.tray_failure) return false;
  // A failed Stop gets the notice the panel's own Stop gives.
  ui.stoppedPart = parseStoppedPart(next.tray_failure);
  ui.problemMessage = ui.stoppedPart ? null : next.tray_failure;
  ui.savedDismissed = true;
  return true;
}

function renderNotices(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  let html = "";
  const rec = snapshot.recording;
  const problem = ui.problemMessage;
  const stoppedPart = ui.stoppedPart ?? null;
  const noteFailures = ui.voiceNoteFailures ?? [];

  // Nothing else matters as much as a recording that has stopped keeping sound.
  if (rec.active && rec.problem) {
    const lost = rec.problem === "microphone_lost";
    const at = formatClock(rec.duration_ms);
    const heading = lost ? `The microphone stopped at ${at}` : `Saving stopped at ${at}`;
    const copy = lost
      ? "Nothing is being recorded now. Everything up to then is saved. Stop and save, then record part 2."
      : "Nothing is being recorded now. Stop to keep what was saved, then check the free space on this PC.";
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-problem" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(copy)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="stop-record">Stop and save</button>
      </div>
    </div>`;
  } else if (noteFailures.length > 0) {
    const first = noteFailures[0];
    const remaining = ui.voiceNotes?.length ?? 0;
    const heading = `${pluralize(noteFailures.length, "voice note")} did not open`;
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-voice-note" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(first.message)}</p>
      <div class="actions notice-actions">
        ${remaining > 0 ? `<button class="btn btn-sm" data-action="voice-note-use-remaining">Use the other ${remaining}</button>` : ""}
        <button class="btn btn-sm btn-quiet" data-action="voice-note-leave-it">Leave it</button>
      </div>
    </div>`;
  } else if (stoppedPart) {
    const saving = stoppedPart.cause === "saving";
    const heading = `${saving ? "Saving" : "The microphone"} stopped at ${stoppedPart.stoppedAtText}`;
    const kept = saving
      ? "What was saved before then is kept. Check the free space on this PC."
      : "Everything up to then is saved.";
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-problem" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(`${kept} The rest becomes ${stoppedPart.nextName}.`)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="record-part-2" data-part-name="${escapeHtml(stoppedPart.nextName)}">Record part 2</button>
        ${saving ? "" : `<button class="btn btn-sm" data-action="change-mic">Change microphone</button>`}
      </div>
    </div>`;
  } else if (problem) {
    const heading = problemHeading(problem);
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-problem" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(problemAdvice(problem))}</p>
      <div class="actions notice-actions">
        ${
          microphoneBlocked(problem)
            ? `<button class="btn btn-sm btn-primary" data-action="open-microphone-settings">Open microphone settings</button>`
            : `<button class="btn btn-sm btn-primary" data-action="start-record">Record again</button>`
        }
        <button class="btn btn-sm" data-action="dismiss-problem">Dismiss</button>
      </div>
    </div>`;
  } else if (snapshot.recovery.length > 0) {
    const item = snapshot.recovery[0];
    const detail = item.error
      ? `${item.interview_id} could not be recovered completely.`
      : `${formatClock(item.duration_ms ?? 0)} of ${item.interview_id} is safe on this PC.`;
    html += `<div class="glass notice" role="status" data-glass-piece="notice-recovery" data-glass-kind="notice">
      <div class="notice-title">${icon("rotate-ccw")}An interview was interrupted</div>
      <p class="notice-copy">${escapeHtml(detail)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="recover-job" data-job-id="${escapeHtml(item.job_id)}">Recover it</button>
        <button class="btn btn-sm" data-action="dismiss-recovery">Not now</button>
      </div>
    </div>`;
  } else if (snapshot.queue.status === "failed") {
    const { heading, reason, next } = failedTranscription(snapshot);
    const view: string = ui.sub[ui.sub.length - 1] ?? ui.tab;
    const firstRun = view === "rec" && isFirstRun(snapshot, ui);
    // Setup pages bring their own filled button, and only one is filled.
    const setup = view === "speech-files" || firstRun;
    const onDestination =
      (next.action === "go-models" && view === "models") ||
      (next.action === "go-speech-files" && (view === "speech-files" || (firstRun && needsSpeechFilesStep(snapshot))));
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-failed" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(reason)}</p>
      ${onDestination ? "" : `<div class="actions notice-actions">
        <button class="btn btn-sm${setup ? "" : " btn-primary"}" data-action="${next.action}">${next.label}</button>
      </div>`}
    </div>`;
  } else if (rec.saved_banner && !ui.savedDismissed) {
    html += `<div class="glass notice" role="status" data-glass-piece="notice-saved" data-glass-kind="notice">
      <div class="notice-title">${icon("circle-check").replace('class="icon"', 'class="icon ok-icon"')}Saved</div>
      <p class="notice-copy">It is being transcribed in the background. You can go back to your work.</p>
    </div>`;
  } else if (showsRecoveryReminder(snapshot, ui)) {
    html += renderRecoveryReminder();
  }

  if (ui.toast) {
    html += `<div class="glass toast" role="status" data-glass-piece="toast" data-glass-kind="toast">
      ${icon(ui.toast.iconName ?? "circle-check").replace('class="icon"', 'class="icon ok-icon"')}
      <span class="grow">${escapeHtml(ui.toast.message)}</span>
      ${ui.toast.actionLabel && ui.toast.actionId ? `<button class="btn btn-sm" data-action="${escapeHtml(ui.toast.actionId)}">${escapeHtml(ui.toast.actionLabel)}</button>` : ""}
    </div>`;
  }

  return html;
}

function renderLatestChip(snapshot: AppSnapshotDto, ui: PanelUiState, view: PanelTab | PanelSubpage): string {
  if (view !== "rec") return "";
  if (isFirstRun(snapshot, ui)) return "";
  if (ui.stoppedPart || ui.problemMessage || snapshot.recovery.length > 0) return "";
  if (snapshot.queue.status === "failed") return "";
  if (snapshot.recording.saved_banner && !ui.savedDismissed) return "";
  if (ui.dropping) return "";

  const q = snapshot.queue;
  if (q.status === "running" || q.status === "paused" || q.status === "queued") {
    return `<div class="glass chip chip-flush" data-glass-piece="chip-active" data-glass-kind="chip">${renderActiveQueueRow(snapshot)}</div>`;
  }

  const latest = snapshot.jobs[0];
  if (!latest || showsRecoveryReminder(snapshot, ui)) return "";
  const fmt = latest.last_export_format ?? snapshot.settings.last_export_format;
  const actionBtn = latest.has_raw_transcript
    ? `<button class="btn btn-sm" data-action="quick-export" data-job-id="${escapeHtml(latest.job_id)}" data-format="${fmt}">${escapeHtml(formatExportButtonLabel(fmt))}</button>`
    : latest.has_audio
      ? `<button class="btn btn-sm" data-action="enqueue-job" data-job-id="${escapeHtml(latest.job_id)}">Transcribe</button>`
      : "";

  return `<div class="glass chip" data-glass-piece="chip-latest" data-glass-kind="chip">
    <div class="chip-main">
      <span class="chip-title">${escapeHtml(jobDisplayName(latest))}</span>
      <span class="chip-sub">${escapeHtml(jobStatusText(latest, snapshot))}</span>
    </div>
    ${actionBtn}
    <button class="round round-sm" data-action="open-job" data-job-id="${escapeHtml(latest.job_id)}" aria-label="Open this interview" title="Open this interview">${icon("chevron-right")}</button>
  </div>`;
}

function renderMenu(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  if (!ui.menu) return "";
  let body = "";
  if (ui.menu === "fmt") {
    body = EXPORT_FORMATS.map(
      (item) => `<button role="menuitem" data-action="export-format" data-format="${item.format}">
        <span class="panel-menu-icon-spacer"></span>${escapeHtml(item.label)}<small>${escapeHtml(item.ext)}</small>
      </button>`,
    ).join("");
  } else if (ui.menu === "job") {
    const mode = snapshot.settings.mode;
    body = `<button role="menuitem" data-action="set-mode" data-mode="quiet">${mode === "quiet" ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}Work quietly</button>
      <button role="menuitem" data-action="set-mode" data-mode="fast">${mode === "fast" ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}Finish faster</button>
      <hr />
      <button role="menuitem" data-action="queue-cancel">${icon("x").replace('class="icon"', 'class="icon menu-danger-icon"')}Stop transcribing</button>`;
  } else if (ui.menu === "lang") {
    const current = snapshot.settings.language.toLowerCase();
    body = LANGUAGE_OPTIONS.map(
      (opt) => `<button role="menuitem" data-action="set-language" data-language="${opt.code}">${current === opt.code ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}${escapeHtml(opt.label)}</button>`,
    ).join("");
  } else if (ui.menu === "mic") {
    const current = snapshot.settings.input_device ?? "";
    const devices = ui.inputDevices ?? [];
    body = `<button role="menuitem" data-action="set-input-device" data-device="">${current === "" ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}Windows default</button>`;
    body += devices
      .map(
        (d) => `<button role="menuitem" data-action="set-input-device" data-device="${escapeHtml(d.name)}">${current === d.name ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}${escapeHtml(d.name)}</button>`,
      )
      .join("");
  }

  return `<div class="glass thick menu panel-menu" role="menu" data-glass-piece="menu-${ui.menu}" data-glass-kind="menu"><div class="panel-menu-list">${body}</div></div>`;
}

function renderRecordingIsland(snapshot: AppSnapshotDto): string {
  const rec = snapshot.recording;
  const activeJob = rec.job_id ? snapshot.jobs.find((j) => j.job_id === rec.job_id) : undefined;
  const marks = activeJob?.mark_count ?? 0;
  const bars = "<i></i>".repeat(17);

  const stopped = rec.problem !== null;

  return `<div class="glass island${stopped ? " is-stopped" : ""}" data-glass-piece="recording-island" data-glass-kind="island">
    <div class="grow">
      <div class="timer" id="rec-timer" role="timer">${formatClock(rec.duration_ms)}</div>
      <div class="level island-meter" id="rec-level" role="img" aria-label="${stopped ? "Not recording" : "Microphone level"}">${bars}</div>
    </div>
    <button class="btn mark"${stopped ? " disabled" : ""} data-action="mark-moment" aria-label="Mark a moment, ${marks} marked" title="Mark a moment (${escapeHtml(snapshot.settings.mark_shortcut)})">${icon("bookmark")}<span id="rec-marks">${marks > 0 ? marks : "Mark"}</span></button>
    <button class="stop" data-action="stop-record" aria-label="Stop and save" title="Stop and save"><i></i></button>
  </div>`;
}

function renderDock(ui: PanelUiState): string {
  const tabs: { id: PanelTab; iconName: "mic" | "audio-lines" | "settings"; label: string }[] = [
    { id: "rec", iconName: "mic", label: "Record" },
    { id: "list", iconName: "audio-lines", label: "Interviews" },
    { id: "set", iconName: "settings", label: "Settings" },
  ];
  const tabsHtml = tabs
    .map(
      (t) => `<button class="tab" role="tab" data-action="tab" data-tab="${t.id}" aria-selected="${ui.tab === t.id}">${icon(t.iconName)}${t.label}</button>`,
    )
    .join("");

  return `<div class="dock">
    <div class="glass tabs" role="tablist" aria-label="Pages" data-glass-piece="dock-tabs" data-glass-kind="dock">${tabsHtml}</div>
    <button class="glass round dock-review" data-action="open-review" aria-label="Open Review" title="Open Review" data-glass-piece="dock-review" data-glass-kind="button">${icon("app-window")}</button>
  </div>`;
}

export function renderPanelHtml(
  snapshot: AppSnapshotDto,
  ui: PanelUiState,
  logos: PanelLogos = DEFAULT_LOGOS,
): string {
  // A recording started from the tray keeps its island while older work is prepared.
  const gate = snapshot.recording.active ? null : renderGate(snapshot.protection, ui.protection ?? createProtectionUi());
  if (gate !== null) {
    return `<div class="glass sheet" id="panel-sheet" data-glass-piece="sheet" data-glass-kind="sheet">
      <div class="sheet-inner">${gate}</div>
    </div>`;
  }
  if (snapshot.recording.active) {
    return `${renderNotices(snapshot, ui)}${renderRecordingIsland(snapshot)}`;
  }

  const view = currentPanelView(ui);
  let mainPiece = "";

  if (ui.dropping) {
    mainPiece = `<div class="glass drop-target drop-panel" data-glass-piece="drop-target" data-glass-kind="drop">
      ${icon("import")}
      <b>Drop to import</b>
      <span class="drop-sub">WAV, M4A, MP3, FLAC, OGG, Opus, MP4 or AAC</span>
    </div>`;
  } else {
    let inner = "";
    let footer = "";
    if (view === "rec") inner = renderRecordPage(snapshot, ui, logos);
    else if (view === "list") inner = renderListPage(snapshot);
    else if (view === "item") inner = renderItemPage(snapshot, ui);
    else if (view === "quotes") inner = renderQuotesPage(ui);
    else if (view === "set") inner = renderSettingsPage(snapshot, ui);
    else if (view === "models") inner = renderModelsPage(snapshot, ui);
    else if (view === "speech-files") inner = renderSpeechFilesPage(snapshot, ui, false);
    else if (view === "listening") inner = renderListeningPage(snapshot, false);
    else if (view === "my-words") inner = renderMyWordsPage(snapshot, ui, false);
    else if (view === "storage") inner = renderStoragePage(snapshot, ui);
    else if (view === "help") inner = renderHelpPage(snapshot);
    else if (view === "voice-notes") inner = renderVoiceNotesPage(ui);
    else if (view === "recovery-key") inner = renderRecoveryKeyPage(snapshot, ui);

    const firstOpenFiles = !!(
      view === "rec" && isFirstRun(snapshot, ui) && snapshot.settings.mic_setup_done && needsSpeechFilesStep(snapshot));
    if (view === "speech-files" || firstOpenFiles) footer = renderSpeechFilesActions(snapshot, ui, firstOpenFiles);

    mainPiece = `<div class="glass sheet" id="panel-sheet" data-glass-piece="sheet" data-glass-kind="sheet">
      <div class="sheet-inner${footer ? " has-footer" : ""}">${inner}</div>
      ${footer}
    </div>`;
  }

  return `${renderNotices(snapshot, ui)}${mainPiece}${renderLatestChip(snapshot, ui, view)}${renderDock(ui)}${renderMenu(snapshot, ui)}`;
}
