import logoDark from "../../../assets/brand/talaris-logo-dark.svg";
import logoLight from "../../../assets/brand/talaris-logo.svg";
import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { api, formatClock } from "./api";
import { applyAppearance } from "./appearance";
import { bendGlass } from "./glass";
import { observeGlassPieces } from "./panel-geometry";
import {
  type PanelMenuKind,
  type PanelSubpage,
  type PanelTab,
  type PanelToast,
  type PanelUiState,
  renderPanelHtml,
} from "./panel-view";
import { myWordsToText, parseMyWordsText } from "./my-words";
import { PRACTICE_JOB_ID, TIP_IDS, withTipSeen } from "./practice";
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  type VoiceNoteSender,
  describeVoiceNoteFailure,
  moveVoiceNote,
  nextParticipantCode,
  parseVoiceNoteFileName,
  shouldOpenVoiceNotesSheet,
  sortVoiceNotes,
} from "./voice-notes";
import type {
  AppSnapshotDto,
  ExportFormat,
  QueueMode,
  RecordingStatusDto,
  SettingsDto,
} from "./types";

const rootEl = document.getElementById("app");
if (!rootEl) throw new Error("Missing #app");
const root: HTMLElement = rootEl;

let snapshot: AppSnapshotDto | null = null;
let recordTick: number | null = null;
let toastTimer: number | null = null;
let previewSeq = 0;
let stopCooldownUntil = 0;
let levelStepCounter = 0;

const ui: PanelUiState = {
  tab: "rec",
  sub: [],
  selectedJobId: null,
  selectedDetail: null,
  selectedAiHighlights: new Set<number>(),
  redactions: [],
  aiPreviewText: "",
  aiPreviewReady: false,
  aiPreviewStatus: "",
  aiCopyFailedMessage: null,
  copyFailedMessage: null,
  copyFailedText: "",
  pendingCopyQuoteIndex: null,
  models: [],
  modelsLoaded: false,
  inputDevices: [],
  firstRunDismissed: false,
  micTested: false,
  micTestMessage: null,
  micTestState: "idle",
  micTestPeak: 0,
  stoppedPart: null,
  dropping: false,
  menu: null,
  menuStyle: "",
  toast: null,
  problemMessage: null,
  savedDismissed: false,
  capturingShortcut: null,
  shortcutError: null,
  recordTransitionInFlight: false,
  voiceNotes: [],
  voiceNotesOrderedByName: false,
  voiceNotesParticipantCode: "P01",
  voiceNoteFailures: [],
};

let draggingNoteIndex: number | null = null;

async function handleIncomingAudioPaths(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  if (shouldOpenVoiceNotesSheet(paths)) {
    const parsed = paths.map((p) => parseVoiceNoteFileName(p));
    const { notes, allOrderedByName } = sortVoiceNotes(parsed);
    ui.voiceNotes = notes;
    ui.voiceNotesOrderedByName = allOrderedByName;
    ui.voiceNotesParticipantCode = nextParticipantCode(snapshot?.jobs.length ?? 0);
    ui.voiceNoteFailures = [];
    ui.tab = "rec";
    ui.sub = ["voice-notes"];
    render();
    return;
  }
  const failures = [];
  let imported = 0;
  for (const p of paths) {
    try {
      setSnapshot(await api.importAudio(p, true));
      imported += 1;
    } catch (e) {
      if (paths.length > 1) {
        failures.push(describeVoiceNoteFailure(p, String(e)));
      } else {
        ui.problemMessage = String(e);
      }
    }
  }
  if (failures.length > 0) ui.voiceNoteFailures = failures;
  if (imported > 0) {
    showToast({
      message: imported === 1 ? "Imported. Transcribing now" : `Imported ${imported} notes. Transcribing now`,
      iconName: "import",
    });
  } else {
    render();
  }
}

const initializedAiJobs = new Set<string>();
const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

function showToast(toast: PanelToast): void {
  ui.toast = toast;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    ui.toast = null;
    toastTimer = null;
    render();
  }, 5000);
  render();
}

function invalidateAiPreview(reason = "Selection changed. Update preview before copying."): void {
  previewSeq += 1;
  ui.aiPreviewText = "";
  ui.aiPreviewReady = false;
  ui.aiPreviewStatus = reason;
}

function render(): void {
  if (!snapshot) return;
  const active = document.activeElement as HTMLElement | null;
  const focusKey = active?.dataset.action || active?.id || null;
  const prevScroll = root.querySelector<HTMLElement>(".sheet-inner")?.scrollTop ?? 0;

  root.classList.toggle("is-recording", snapshot.recording.active);
  root.classList.toggle("is-dropping", ui.dropping);
  root.innerHTML = renderPanelHtml(snapshot, ui, { light: logoLight, dark: logoDark });

  const nextInner = root.querySelector<HTMLElement>(".sheet-inner");
  if (nextInner && prevScroll > 0) nextInner.scrollTop = prevScroll;

  if (
    !document.documentElement.classList.contains("desktop-glass") &&
    !document.documentElement.classList.contains("frosted") &&
    !document.documentElement.classList.contains("solid")
  ) {
    bendGlass(root, { overText: false });
  }

  if (focusKey) {
    const restore =
      root.querySelector<HTMLElement>(`[data-action="${focusKey}"]`) ??
      root.querySelector<HTMLElement>(`#${CSS.escape(focusKey)}`);
    restore?.focus({ preventScroll: true });
  }
  loadListenRows();
}

let listenRowsAsked: string | null = null;

/** The interview sheet's listen rows need the interview itself, not only its summary. */
function loadListenRows(): void {
  const jobId = ui.selectedJobId;
  if (ui.sub.at(-1) !== "item" || !jobId || ui.selectedDetail?.job_id === jobId || listenRowsAsked === jobId) return;
  if (!snapshot?.jobs.find((j) => j.job_id === jobId)?.has_raw_transcript) return;
  listenRowsAsked = jobId;
  // A read that failed is not asked again: every render would repeat it.
  void loadSelectedDetail(jobId).then(
    () => {
      listenRowsAsked = null;
      render();
    },
    (e) => {
      ui.problemMessage = String(e);
      render();
    },
  );
}

function applyRecordingTelemetry(rec: RecordingStatusDto): void {
  const timer = document.getElementById("rec-timer");
  const level = document.getElementById("rec-level");
  const marksEl = document.getElementById("rec-marks");
  if (timer) timer.textContent = formatClock(rec.duration_ms);
  if (marksEl && snapshot) {
    const activeJob = rec.job_id ? snapshot.jobs.find((j) => j.job_id === rec.job_id) : undefined;
    const marks = activeJob?.mark_count ?? 0;
    marksEl.textContent = marks > 0 ? String(marks) : "Mark";
  }
  if (level && !reducedMotionQuery.matches && !document.documentElement.classList.contains("reduced-motion")) {
    levelStepCounter += 1;
    const amp = Math.min(1, Math.max(0, rec.input_level));
    const bars = level.children;
    for (let i = 0; i < bars.length; i++) {
      const wave = 0.2 + Math.abs(Math.sin(levelStepCounter * 0.65 + i * 0.9)) * 0.8;
      const scale = Math.max(0.18, Math.min(1, amp * wave + (amp > 0.02 ? 0.12 : 0.02)));
      (bars[i] as HTMLElement).style.transform = `scaleY(${scale.toFixed(2)})`;
    }
  }
}

function setSnapshot(next: AppSnapshotDto): void {
  const wasRecording = snapshot?.recording.active ?? false;
  snapshot = next;
  if (next.recording.problem) {
    ui.problemMessage = next.recording.problem;
  }
  if (next.recording.saved_banner && wasRecording && !next.recording.active) {
    ui.savedDismissed = false;
  }
  if (ui.selectedJobId && !next.jobs.some((j) => j.job_id === ui.selectedJobId)) {
    ui.selectedJobId = null;
    ui.selectedDetail = null;
    ui.selectedAiHighlights.clear();
    ui.sub = [];
  }
  render();
}

async function refreshModels(): Promise<void> {
  try {
    ui.models = await api.listModels();
    ui.modelsLoaded = true;
    render();
  } catch {
    ui.modelsLoaded = true;
  }
}

async function refreshInputDevices(): Promise<void> {
  try {
    ui.inputDevices = await api.listInputDevices();
    render();
  } catch {
    ui.inputDevices = [];
  }
}

async function runMicrophoneTest(): Promise<void> {
  if (!snapshot) return;
  if (!(snapshot.settings.tips_seen ?? []).includes(TIP_IDS.setupMic)) {
    const next = withTipSeen(snapshot.settings, TIP_IDS.setupMic);
    snapshot.settings = next;
    void api.saveSettings(next).catch(() => {});
  }
  ui.micTestState = "listening";
  ui.micTestPeak = 0;
  ui.micTestMessage = "Listening for four seconds. Say a few words";
  render();
  try {
    await refreshInputDevices();
    const res = await api.testMicrophone(snapshot.settings.input_device ?? null);
    ui.micTestPeak = res.peak;
    if (res.heard) {
      ui.micTested = true;
      ui.micTestState = "heard";
      ui.micTestMessage = "Talaris hears you";
      showToast({ message: "Talaris hears you", iconName: "circle-check" });
    } else {
      ui.micTested = false;
      ui.micTestState = "silent";
      ui.micTestMessage = "No sound yet. Try another microphone or check it is not muted.";
      render();
    }
  } catch (e) {
    ui.micTested = false;
    ui.micTestState = "silent";
    ui.micTestMessage = String(e);
    render();
  }
}

async function saveSettingsNow(patch: Partial<SettingsDto>): Promise<boolean> {
  if (!snapshot) return false;
  try {
    ui.shortcutError = null;
    const updated = await api.saveSettings({ ...snapshot.settings, ...patch });
    setSnapshot(updated);
    return true;
  } catch (e) {
    ui.shortcutError = String(e);
    render();
    return false;
  }
}

async function loadSelectedDetail(jobId: string): Promise<void> {
  const detail = await api.getJobDetail(jobId);
  if (ui.selectedJobId !== jobId) return;
  ui.selectedDetail = detail;
  const checked = detail.highlights.filter((h) => h.checked);
  const valid = new Set(checked.map((h) => h.index));
  ui.selectedAiHighlights = new Set([...ui.selectedAiHighlights].filter((i) => valid.has(i)));
  if (!initializedAiJobs.has(jobId)) {
    initializedAiJobs.add(jobId);
    for (const h of checked) ui.selectedAiHighlights.add(h.index);
  }
}

async function updateAiPreview(): Promise<void> {
  if (!ui.selectedJobId) return;
  const reqJob = ui.selectedJobId;
  if (!ui.selectedDetail || ui.selectedDetail.job_id !== reqJob) {
    await loadSelectedDetail(reqJob);
  }
  if (ui.selectedJobId !== reqJob) return;
  const chosen = [...ui.selectedAiHighlights];
  if (chosen.length === 0) {
    invalidateAiPreview("Select at least one quote first.");
    render();
    return;
  }
  const seq = ++previewSeq;
  ui.aiPreviewReady = false;
  ui.aiPreviewStatus = "Updating preview...";
  render();
  try {
    const pack = await api.previewPromptPack(reqJob, chosen, ui.redactions);
    if (seq !== previewSeq || ui.selectedJobId !== reqJob) return;
    ui.aiPreviewText = pack;
    ui.aiPreviewReady = true;
    ui.aiPreviewStatus = "";
  } catch (e) {
    if (seq !== previewSeq) return;
    ui.aiPreviewText = "";
    ui.aiPreviewReady = false;
    ui.aiPreviewStatus = String(e);
  }
  render();
}

async function exportWithFormat(jobId: string, format: ExportFormat): Promise<void> {
  const notesFolder = snapshot?.settings.notes_folder;
  const ext = format === "markdown" ? "md" : format;
  const defaultPath =
    format === "markdown" && notesFolder ? `${notesFolder}\\${jobId}.${ext}` : `${jobId}.${ext}`;
  const dest = await save({
    defaultPath,
    filters: [{ name: format.toUpperCase(), extensions: [ext] }],
  });
  if (!dest) return;
  try {
    await api.exportJob(jobId, format, dest);
    showToast({ message: notesFolder ? `Saved to ${notesFolder.split(/[\\/]/).pop()}` : "Saved", iconName: "circle-check" });
    setSnapshot(await api.getSnapshot());
  } catch (e) {
    ui.problemMessage = String(e);
    render();
  }
}

async function handlePrivateCopy(text: string, quoteIndex: number | null, forAi = false): Promise<void> {
  try {
    const res = await api.copyPrivately(text);
    if (res.ok) {
      ui.copyFailedMessage = null;
      ui.copyFailedText = "";
      ui.aiCopyFailedMessage = null;
      ui.pendingCopyQuoteIndex = null;
      showToast({
        message: forAi ? "Copied. Names stay hidden" : quoteIndex !== null ? "Copied with its source" : "Copied the full text",
        iconName: "circle-check",
      });
      return;
    }
    if (forAi) {
      ui.aiCopyFailedMessage = res.message;
    } else {
      ui.copyFailedMessage = res.message;
      ui.copyFailedText = res.text;
      ui.pendingCopyQuoteIndex = quoteIndex;
      if (!ui.sub.includes("quotes")) ui.sub = ["item", "quotes"];
    }
    render();
  } catch (e) {
    if (forAi) {
      ui.aiCopyFailedMessage = String(e);
    } else {
      ui.copyFailedMessage = String(e);
      ui.copyFailedText = text;
      ui.pendingCopyQuoteIndex = quoteIndex;
    }
    render();
  }
}

function openMenu(kind: NonNullable<PanelMenuKind>, trigger: HTMLElement): void {
  if (ui.menu === kind) {
    ui.menu = null;
    render();
    return;
  }
  const shellRect = root!.getBoundingClientRect();
  const rect = trigger.getBoundingClientRect();
  const openUp = rect.bottom - shellRect.top > shellRect.height - 260;
  const right = Math.max(8, shellRect.right - rect.right);
  ui.menu = kind;
  ui.menuStyle = `right:${right}px;${openUp ? `bottom:${shellRect.bottom - rect.top + 8}px` : `top:${rect.bottom - shellRect.top + 8}px`};transform-origin:${openUp ? "bottom" : "top"} right;`;
  render();
  root!.querySelector<HTMLElement>(".panel-menu button")?.focus();
}

async function handleAction(el: HTMLElement): Promise<void> {
  const action = el.dataset.action;
  if (!action || !snapshot) return;

  if (action === "menu-fmt" || action === "menu-job" || action === "menu-lang" || action === "menu-mic") {
    if (action === "menu-mic") void refreshInputDevices();
    const kind = action.replace("menu-", "") as NonNullable<PanelMenuKind>;
    openMenu(kind, el);
    return;
  }

  ui.menu = null;

  if (action === "tab") {
    ui.tab = el.dataset.tab as PanelTab;
    ui.sub = [];
    ui.savedDismissed = true;
    ui.capturingShortcut = null;
    ui.shortcutError = null;
    if (ui.tab === "set") {
      void refreshModels();
      void refreshInputDevices();
    }
    render();
    return;
  }

  if (action === "back") {
    ui.sub.pop();
    ui.copyFailedMessage = null;
    ui.aiCopyFailedMessage = null;
    render();
    return;
  }

  if (action === "start-record" || action === "record-part-2") {
    if (ui.recordTransitionInFlight || Date.now() < stopCooldownUntil) return;
    const partName = action === "record-part-2" ? el.dataset.partName : undefined;
    ui.recordTransitionInFlight = true;
    ui.problemMessage = null;
    ui.stoppedPart = null;
    ui.savedDismissed = true;
    ui.firstRunDismissed = true;
    render();
    try {
      const next = await api.startRecording(partName);
      setSnapshot(next);
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    } finally {
      ui.recordTransitionInFlight = false;
      render();
    }
    return;
  }

  if (action === "stop-record") {
    if (ui.recordTransitionInFlight || Date.now() < stopCooldownUntil) return;
    ui.recordTransitionInFlight = true;
    try {
      const next = await api.stopRecording();
      ui.savedDismissed = false;
      ui.stoppedPart = null;
      setSnapshot(next);
    } catch (e) {
      const msg = String(e);
      const match = /^The microphone stopped at ([0-9:]+)\.[\s\S]*?becomes (.+)\.?$/i.exec(msg.trim());
      if (match) {
        ui.stoppedPart = {
          interviewName: match[2].replace(/\.$/, ""),
          stoppedAtText: match[1],
          nextName: match[2].replace(/\.$/, ""),
        };
      } else {
        ui.problemMessage = msg;
      }
      render();
    } finally {
      stopCooldownUntil = Date.now() + 700;
      ui.recordTransitionInFlight = false;
      render();
    }
    return;
  }

  if (action === "change-mic") {
    ui.stoppedPart = null;
    ui.problemMessage = null;
    ui.tab = "set";
    ui.sub = [];
    void refreshInputDevices();
    render();
    return;
  }

  if (action === "mark-moment") {
    try {
      const next = await api.markMoment();
      setSnapshot(next);
      showToast({ message: `Moment marked at ${formatClock(next.recording.duration_ms)}`, iconName: "bookmark" });
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    }
    return;
  }

  if (action === "dismiss-problem") {
    ui.problemMessage = null;
    render();
    return;
  }

  if (action === "dismiss-recovery") {
    await api.dismissRecovery();
    setSnapshot(await api.getSnapshot());
    return;
  }

  if (action === "recover-job") {
    const jobId = el.dataset.jobId;
    await api.dismissRecovery();
    if (jobId) {
      try {
        setSnapshot(await api.enqueueTranscription(jobId));
        showToast({ message: "Recovered. Transcribing now", iconName: "circle-check" });
      } catch (e) {
        ui.problemMessage = String(e);
        render();
      }
    }
    return;
  }

  if (action === "import-audio") {
    const picked = await open({
      multiple: true,
      filters: [{ name: "Audio", extensions: [...SUPPORTED_AUDIO_EXTENSIONS] }],
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    await handleIncomingAudioPaths(paths);
    return;
  }

  if (action === "voice-note-sender") {
    const idx = Number(el.dataset.index);
    const sender = el.dataset.sender as VoiceNoteSender | undefined;
    if (!ui.voiceNotes || !Number.isInteger(idx) || !ui.voiceNotes[idx]) return;
    if (sender !== "participant" && sender !== "me") return;
    ui.voiceNotes = ui.voiceNotes.map((n, i) => (i === idx ? { ...n, sender } : n));
    render();
    return;
  }

  if (action === "voice-note-move-up" || action === "voice-note-move-down") {
    const idx = Number(el.dataset.index);
    if (!ui.voiceNotes || !Number.isInteger(idx)) return;
    const to = action === "voice-note-move-up" ? idx - 1 : idx + 1;
    ui.voiceNotes = moveVoiceNote(ui.voiceNotes, idx, to);
    render();
    return;
  }

  if (action === "voice-note-use-remaining") {
    ui.voiceNoteFailures = [];
    if ((ui.voiceNotes?.length ?? 0) > 0) {
      ui.tab = "rec";
      ui.sub = ["voice-notes"];
    }
    render();
    return;
  }

  if (action === "voice-note-leave-it") {
    ui.voiceNoteFailures = [];
    ui.voiceNotes = [];
    ui.sub = [];
    ui.tab = "rec";
    render();
    return;
  }

  if (action === "voice-notes-keep-separate") {
    const notes = ui.voiceNotes ?? [];
    if (notes.length === 0) return;
    const failures = [];
    let imported = 0;
    for (const note of notes) {
      try {
        setSnapshot(await api.importAudio(note.path, true));
        imported += 1;
      } catch (e) {
        failures.push(describeVoiceNoteFailure(note.fileName, String(e)));
      }
    }
    ui.voiceNoteFailures = failures;
    ui.voiceNotes = [];
    ui.sub = [];
    ui.tab = "rec";
    if (imported > 0) {
      showToast({
        message: `Imported ${imported} ${imported === 1 ? "note" : "notes"}. Transcribing now`,
        iconName: "import",
      });
    } else {
      render();
    }
    return;
  }

  if (action === "voice-notes-make-one") {
    const notes = ui.voiceNotes ?? [];
    if (notes.length === 0) return;
    try {
      const result = await api.importVoiceNotes(
        notes.map((n) => ({ path: n.path, sender: n.sender })),
        true,
      );
      setSnapshot(result.snapshot);
      ui.voiceNoteFailures = result.failures.map((f) =>
        describeVoiceNoteFailure(f.file_name, f.reason),
      );
      ui.voiceNotes = [];
      ui.sub = [];
      ui.tab = "rec";
      if (result.joined_count > 0) {
        showToast({
          message: `Joined ${result.joined_count} voice notes. Transcribing now`,
          iconName: "import",
        });
      } else {
        render();
      }
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    }
    return;
  }

  if (action === "open-job") {
    const jobId = el.dataset.jobId;
    if (!jobId) return;
    ui.selectedJobId = jobId;
    ui.selectedDetail = null;
    ui.copyFailedMessage = null;
    ui.tab = "list";
    ui.sub = ["item"];
    render();
    return;
  }

  if (action === "enqueue-job") {
    const jobId = el.dataset.jobId;
    if (!jobId) return;
    try {
      setSnapshot(await api.enqueueTranscription(jobId));
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    }
    return;
  }

  if (action === "queue-pause") {
    setSnapshot(await api.pauseQueue());
    return;
  }

  if (action === "queue-resume") {
    try {
      setSnapshot(await api.resumeQueue());
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    }
    return;
  }

  if (action === "queue-cancel") {
    setSnapshot(await api.cancelQueue());
    showToast({ message: "Stopped. The audio is kept", iconName: "circle-check" });
    return;
  }

  if (action === "set-mode") {
    const mode = el.dataset.mode as QueueMode;
    setSnapshot(await api.setQueueMode(mode));
    return;
  }

  if (action === "set-desktop-glass") {
    const enabled = el.dataset.enabled === "true";
    await saveSettingsNow({ desktop_glass: enabled });
    return;
  }

  if (action === "set-language") {
    const language = el.dataset.language ?? "auto";
    await saveSettingsNow({ language });
    return;
  }

  if (action === "set-input-device") {
    const raw = el.dataset.device ?? "";
    const input_device = raw.trim() ? raw.trim() : null;
    ui.micTestState = "idle";
    ui.micTestMessage = null;
    await saveSettingsNow({ input_device });
    return;
  }

  if (action === "open-review") {
    const jobId = el.dataset.jobId ?? ui.selectedJobId ?? undefined;
    await api.openReviewWindow(jobId).catch((e) => {
      ui.problemMessage = String(e);
      render();
    });
    return;
  }

  if (action === "quick-export") {
    const jobId = el.dataset.jobId;
    const format = (el.dataset.format ?? "docx") as ExportFormat;
    if (jobId) await exportWithFormat(jobId, format);
    return;
  }

  if (action === "export-primary") {
    if (!ui.selectedJobId) return;
    const job = snapshot.jobs.find((j) => j.job_id === ui.selectedJobId);
    const fmt = job?.last_export_format ?? snapshot.settings.last_export_format;
    await exportWithFormat(ui.selectedJobId, fmt);
    return;
  }

  if (action === "export-format") {
    if (!ui.selectedJobId) return;
    const fmt = (el.dataset.format ?? "docx") as ExportFormat;
    await exportWithFormat(ui.selectedJobId, fmt);
    return;
  }

  if (action === "go-quotes") {
    if (!ui.selectedJobId) return;
    ui.copyFailedMessage = null;
    ui.sub.push("quotes");
    render();
    await loadSelectedDetail(ui.selectedJobId).catch((e) => {
      ui.problemMessage = String(e);
    });
    render();
    return;
  }

  if (action === "copy-quote") {
    if (!ui.selectedJobId) return;
    const index = Number(el.dataset.highlightIndex);
    try {
      const quote = await api.getCodedQuote(ui.selectedJobId, index);
      await handlePrivateCopy(quote, index, false);
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    }
    return;
  }

  if (action === "retry-copy") {
    if (ui.copyFailedText) {
      await handlePrivateCopy(ui.copyFailedText, ui.pendingCopyQuoteIndex, false);
    }
    return;
  }

  if (action === "copy-all") {
    if (!ui.selectedJobId) return;
    try {
      const text = await api.getJobTextPreview(ui.selectedJobId, "txt");
      await handlePrivateCopy(text, null, false);
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    }
    return;
  }

  if (action === "go-ai") {
    if (!ui.selectedJobId) return;
    ui.aiCopyFailedMessage = null;
    ui.sub.push("ai");
    invalidateAiPreview("Loading checked quotes...");
    render();
    await loadSelectedDetail(ui.selectedJobId).catch((e) => invalidateAiPreview(String(e)));
    await updateAiPreview();
    return;
  }

  if (action === "remove-redaction") {
    const idx = Number(el.dataset.index);
    if (!Number.isNaN(idx)) {
      ui.redactions.splice(idx, 1);
      await updateAiPreview();
    }
    return;
  }

  if (action === "copy-ai") {
    if (!ui.aiPreviewReady || !ui.aiPreviewText) return;
    await handlePrivateCopy(ui.aiPreviewText, null, true);
    return;
  }

  if (action === "go-models" || action === "go-storage" || action === "go-help" || action === "go-listening" || action === "go-my-words") {
    const page: PanelSubpage =
      action === "go-models"
        ? "models"
        : action === "go-storage"
          ? "storage"
          : action === "go-listening"
            ? "listening"
            : action === "go-my-words"
              ? "my-words"
              : "help";
    if (page === "my-words" && snapshot) {
      ui.myWordsText = myWordsToText(snapshot.settings.my_words);
      ui.myWordsOverrides = {};
      ui.myWordsMode = snapshot.settings.word_match_mode ?? "auto";
    }
    ui.sub.push(page);
    render();
    if (page === "models" || page === "storage") void refreshModels();
    return;
  }

  if (action === "toggle-my-word") {
    const key = el.dataset.key;
    if (key && snapshot) {
      const raw = ui.myWordsText ?? myWordsToText(snapshot.settings.my_words);
      const current = parseMyWordsText(raw, ui.myWordsOverrides ?? {}, snapshot.settings.my_words ?? []);
      const found = current.find((e) => e.text.toLowerCase() === key);
      if (found) {
        ui.myWordsOverrides = { ...(ui.myWordsOverrides ?? {}), [key]: !found.hidden };
        render();
      }
    }
    return;
  }

  if (action === "set-my-words-mode") {
    ui.myWordsMode = el.dataset.mode === "hear" ? "hear" : "auto";
    render();
    return;
  }

  if (action === "save-my-words") {
    const fromFirstOpen = ui.sub.length === 0 && ui.tab === "rec";
    const raw = ui.myWordsText ?? myWordsToText(snapshot.settings.my_words);
    const entries = parseMyWordsText(raw, ui.myWordsOverrides ?? {}, snapshot.settings.my_words ?? []);
    const mode = ui.myWordsMode ?? snapshot.settings.word_match_mode ?? "auto";
    if (fromFirstOpen) ui.firstRunDismissed = true;
    const ok = await saveSettingsNow({
      my_words: entries,
      word_match_mode: mode,
      my_words_setup_done: true,
      mic_setup_done: true,
    });
    if (ok) {
      ui.myWordsOverrides = {};
      if (!fromFirstOpen) ui.sub.pop();
      showToast({
        message: "Saved. Talaris listens for these in every interview.",
        iconName: "circle-check",
      });
    }
    return;
  }

  if (action === "skip-my-words") {
    ui.firstRunDismissed = true;
    await saveSettingsNow({
      my_words_setup_done: true,
      mic_setup_done: true,
    });
    return;
  }

  if (action === "pick-listening") {
    const choice = el.dataset.choice === "accurate" ? "accurate" : "fast";
    const fromFirstOpen = ui.sub.length === 0 && ui.tab === "rec";
    const needsMyWords = fromFirstOpen && !snapshot.settings.my_words_setup_done;
    ui.firstRunDismissed = fromFirstOpen && !needsMyWords ? true : ui.firstRunDismissed;
    const ok = await saveSettingsNow({
      listening_choice: choice,
      listening_setup_done: true,
      mic_setup_done: true,
    });
    if (ok && !fromFirstOpen) {
      ui.sub.pop();
      showToast({
        message: `New interviews will use ${choice === "accurate" ? "More accurate" : "Fast"}`,
        iconName: "circle-check",
      });
    }
    return;
  }

  if (action === "go-list-tab" || action === "go-record-tab") {
    ui.tab = action === "go-list-tab" ? "list" : "rec";
    ui.sub = [];
    render();
    return;
  }

  if (action === "finish-first-run" || action === "skip-first-run") {
    const needsNext =
      action === "finish-first-run" &&
      ((Boolean(snapshot.bundled_both_ready) && !snapshot.settings.listening_setup_done) ||
        !snapshot.settings.my_words_setup_done);
    ui.micTestState = "idle";
    ui.micTestMessage = null;
    if (!needsNext) {
      ui.firstRunDismissed = true;
    }
    await saveSettingsNow({ mic_setup_done: true });
    return;
  }

  if (action === "open-sound-settings") {
    await api.openWindowsSoundSettings().catch((e) => {
      ui.problemMessage = String(e);
      render();
    });
    return;
  }

  if (action === "open-practice") {
    await api.openReviewWindow(PRACTICE_JOB_ID).catch((e) => {
      ui.problemMessage = String(e);
      render();
    });
    return;
  }

  if (action === "open-notes-folder") {
    await api.openNotesFolder().catch((e) => {
      ui.problemMessage = String(e);
      render();
    });
    return;
  }

  if (action === "reset-tips") {
    const ok = await saveSettingsNow({ tips_seen: [] });
    if (ok) showToast({ message: "The tips are back", iconName: "circle-check" });
    return;
  }

  if (action === "select-model") {
    const modelName = el.dataset.model;
    if (modelName) await saveSettingsNow({ model_name: modelName });
    return;
  }

  if (action === "import-model" || action === "first-run-model") {
    const picked = await open({
      filters: [{ name: "Whisper model", extensions: ["bin"] }],
    });
    if (typeof picked !== "string") return;
    try {
      await api.importModel(picked);
      await refreshModels();
      showToast({ message: "Speech model added", iconName: "circle-check" });
    } catch (e) {
      ui.problemMessage = String(e);
      render();
    }
    return;
  }

  if (action === "first-run-mic" || action === "test-mic") {
    await runMicrophoneTest();
    return;
  }

  if (action === "pick-notes") {
    const picked = await open({ directory: true });
    if (typeof picked === "string") await saveSettingsNow({ notes_folder: picked });
    return;
  }

  if (action === "pick-engine") {
    const picked = await open({ filters: [{ name: "Executable", extensions: ["exe"] }] });
    if (typeof picked === "string") await saveSettingsNow({ whisper_cli_path: picked });
    return;
  }

  if (action === "open-folder") {
    await api.openJobFolder().catch((e) => {
      ui.problemMessage = String(e);
      render();
    });
    return;
  }

  if (action === "capture-shortcut") {
    const which = el.dataset.which as "wake" | "mark";
    ui.capturingShortcut = ui.capturingShortcut === which ? null : which;
    ui.shortcutError = null;
    render();
  }
}

async function init(): Promise<void> {
  setSnapshot(await api.getSnapshot());
  void refreshModels();
  void refreshInputDevices();

  const stopGlassObserver = observeGlassPieces(root!);

  await api.onStateChanged((s) => {
    setSnapshot(s);
    if (ui.selectedJobId && ui.sub.includes("ai")) {
      void loadSelectedDetail(ui.selectedJobId).then(() => {
        if (!ui.aiPreviewReady) render();
      });
    }
  });

  await api.onJobChanged((jobId) => {
    if (ui.selectedJobId === jobId) {
      // The rows stay as they are until the new reading of them arrives.
      if (ui.sub.at(-1) === "item") {
        void loadSelectedDetail(jobId).then(() => render());
        return;
      }
      ui.selectedDetail = null;
      if (ui.sub.includes("ai")) {
        invalidateAiPreview("Interview changed in Review. Updating preview...");
        void updateAiPreview();
      } else if (ui.sub.includes("quotes")) {
        void loadSelectedDetail(jobId).then(() => render());
      }
    }
  });

  // Level meter steps at most ten times a second (100ms interval) using transform only.
  recordTick = window.setInterval(async () => {
    if (!snapshot?.recording.active) return;
    try {
      const rec = await api.getRecordingStatus();
      snapshot.recording = rec;
      applyRecordingTelemetry(rec);
    } catch {
      // Ignore transient poll errors while closing
    }
  }, 100);

  window.addEventListener("beforeunload", () => {
    if (recordTick !== null) window.clearInterval(recordTick);
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    stopGlassObserver();
  });

  const webview = getCurrentWebviewWindow();
  await webview.onDragDropEvent(async (event) => {
    if (event.payload.type === "over" || event.payload.type === "enter") {
      if (!ui.dropping) {
        ui.dropping = true;
        render();
      }
    } else if (event.payload.type === "leave") {
      if (ui.dropping) {
        ui.dropping = false;
        render();
      }
    } else if (event.payload.type === "drop") {
      ui.dropping = false;
      render();
      await handleIncomingAudioPaths(event.payload.paths);
    }
  });

  root!.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".voice-note-row[data-note-index]");
    if (!row || row.getAttribute("draggable") !== "true") return;
    draggingNoteIndex = Number(row.dataset.noteIndex);
    row.classList.add("is-dragging");
  });

  root!.addEventListener("dragover", (event) => {
    if (draggingNoteIndex === null) return;
    const row = (event.target as HTMLElement).closest<HTMLElement>(".voice-note-row[data-note-index]");
    if (!row) return;
    event.preventDefault();
    for (const el of root!.querySelectorAll(".voice-note-row.is-drop-before")) {
      el.classList.remove("is-drop-before");
    }
    row.classList.add("is-drop-before");
  });

  root!.addEventListener("drop", (event) => {
    if (draggingNoteIndex === null) return;
    const row = (event.target as HTMLElement).closest<HTMLElement>(".voice-note-row[data-note-index]");
    const from = draggingNoteIndex;
    draggingNoteIndex = null;
    if (!row || !ui.voiceNotes) return;
    event.preventDefault();
    const to = Number(row.dataset.noteIndex);
    if (Number.isInteger(to)) {
      ui.voiceNotes = moveVoiceNote(ui.voiceNotes, from, to);
      render();
    }
  });

  root!.addEventListener("dragend", () => {
    draggingNoteIndex = null;
    for (const el of root!.querySelectorAll(".voice-note-row.is-dragging, .voice-note-row.is-drop-before")) {
      el.classList.remove("is-dragging", "is-drop-before");
    }
  });

  root!.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (actionEl) {
      void handleAction(actionEl);
      return;
    }
    if (!target.closest(".panel-menu") && ui.menu) {
      ui.menu = null;
      render();
    }
  });

  root!.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.dataset.aiHighlight !== undefined) {
      const index = Number(target.dataset.aiHighlight);
      if (target.checked) ui.selectedAiHighlights.add(index);
      else ui.selectedAiHighlights.delete(index);
      void updateAiPreview();
    }
  });

  window.addEventListener("input", (event) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLTextAreaElement && target.dataset.field === "my-words") {
      const start = target.selectionStart;
      const end = target.selectionEnd;
      ui.myWordsText = target.value;
      render();
      const restored = root.querySelector<HTMLTextAreaElement>("#my-words-input");
      if (restored) {
        restored.focus({ preventScroll: true });
        restored.setSelectionRange(start, end);
      }
    }
  });

  window.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;

    if (ui.capturingShortcut && !["Control", "Shift", "Alt", "Meta"].includes(event.key)) {
      event.preventDefault();
      if (event.key === "Escape") {
        ui.capturingShortcut = null;
        ui.shortcutError = null;
        render();
        return;
      }
      const combo = [
        event.ctrlKey ? "Ctrl" : "",
        event.altKey ? "Alt" : "",
        event.shiftKey ? "Shift" : "",
        event.key.length === 1 ? event.key.toUpperCase() : event.key,
      ]
        .filter(Boolean)
        .join("+");
      const which = ui.capturingShortcut;
      const other = which === "wake" ? snapshot?.settings.mark_shortcut : snapshot?.settings.wake_shortcut;
      if (!event.ctrlKey && !event.altKey) {
        ui.shortcutError = "Include Ctrl or Alt in the shortcut.";
        render();
        return;
      }
      if (combo === other) {
        ui.shortcutError = "Another action uses that shortcut.";
        render();
        return;
      }
      ui.capturingShortcut = null;
      const patch = which === "wake" ? { wake_shortcut: combo } : { mark_shortcut: combo };
      void saveSettingsNow(patch);
      return;
    }

    if (target.id === "ai-redaction-input" && event.key === "Enter") {
      const input = target as HTMLInputElement;
      const term = input.value.trim();
      if (term) {
        event.preventDefault();
        if (!ui.redactions.includes(term)) ui.redactions.push(term);
        input.value = "";
        void updateAiPreview();
      }
      return;
    }

    const noteRow = target.closest<HTMLElement>(".voice-note-row[data-note-index]");
    if (
      noteRow &&
      !ui.voiceNotesOrderedByName &&
      ui.voiceNotes &&
      event.altKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      event.preventDefault();
      const idx = Number(noteRow.dataset.noteIndex);
      const to = event.key === "ArrowUp" ? idx - 1 : idx + 1;
      ui.voiceNotes = moveVoiceNote(ui.voiceNotes, idx, to);
      render();
      return;
    }

    const menuEl = target.closest(".panel-menu");
    if (menuEl && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const items = [...menuEl.querySelectorAll<HTMLButtonElement>("button")];
      const idx = items.indexOf(target as HTMLButtonElement);
      if (idx >= 0 && items.length > 0) {
        const next = event.key === "ArrowDown" ? (idx + 1) % items.length : (idx + items.length - 1) % items.length;
        items[next].focus();
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      if (ui.menu) {
        ui.menu = null;
        render();
      } else if (ui.sub.length > 0) {
        ui.sub.pop();
        render();
      } else {
        api.hidePanel().catch(() => {});
      }
    }
  });
}

applyAppearance();
init().catch((err) => {
  ui.problemMessage = String(err);
  if (snapshot) render();
  else root!.textContent = String(err);
});
