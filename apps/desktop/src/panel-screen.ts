import { bestEffort } from "./best-effort.ts";
import logoLight from "../../../assets/brand/talaris-logo.svg";
import logoDark from "../../../assets/brand/talaris-logo-dark.svg";
import { api, formatClock } from "./api";
import { bendGlass } from "./glass";
import { placeMenu } from "./panel-geometry";
import { protectionUi, root, state, ui } from "./panel-state";
import {
  currentPanelView,
  importedMessage,
  noticesAfter,
  renderPanelHtml,
  sameControl,
  type PanelMenuKind,
  type PanelToast,
} from "./panel-view";
import { TIP_IDS, withTipSeen } from "./practice";
import { type AppSnapshotDto, type ExportFormat, type RecordingStatusDto, type SettingsDto } from "./types";
import {
  describeVoiceNoteFailure,
  nextParticipantCode,
  parseVoiceNoteFileName,
  shouldOpenVoiceNotesSheet,
  sortVoiceNotes,
} from "./voice-notes";
import { save } from "@tauri-apps/plugin-dialog";

export async function handleIncomingAudioPaths(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  if (shouldOpenVoiceNotesSheet(paths)) {
    const parsed = paths.map((p) => parseVoiceNoteFileName(p));
    const { notes, allOrderedByName } = sortVoiceNotes(parsed);
    ui.voiceNotes = notes;
    ui.voiceNotesOrderedByName = allOrderedByName;
    ui.voiceNotesParticipantCode = nextParticipantCode(state.snapshot?.jobs.length ?? 0);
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
      message: importedMessage(state.snapshot!, imported === 1 ? "Imported" : `Imported ${imported} notes`),
      iconName: "import",
    });
  } else {
    render();
  }
}

const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

export function showToast(toast: PanelToast): void {
  ui.toast = toast;
  if (state.toastTimer !== null) window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => {
    ui.toast = null;
    state.toastTimer = null;
    render();
  }, 5000);
  render();
}

export function render(): void {
  if (!state.snapshot) return;
  // The key is on screen only while its page is.
  if (currentPanelView(ui) !== "recovery-key") {
    protectionUi.shownKey = null;
    protectionUi.confirmNewKey = false;
  }
  const active = document.activeElement as HTMLElement | null;
  const focusKey = active?.dataset.action || active?.id || null;
  const prevScroll = root.querySelector<HTMLElement>(".sheet-inner")?.scrollTop ?? 0;
  const prevMenu = root.querySelector<HTMLElement>(".panel-menu");
  const prevMenuKind = prevMenu?.dataset.glassPiece?.replace("menu-", "");
  const prevMenuScroll = prevMenu?.querySelector(".panel-menu-list")?.scrollTop ?? 0;
  const menuIndex = prevMenu && active ? [...prevMenu.querySelectorAll("button")].indexOf(active as HTMLButtonElement) : -1;

  root.classList.toggle("is-recording", state.snapshot.recording.active);
  root.classList.toggle("is-dropping", ui.dropping);
  root.innerHTML = renderPanelHtml(state.snapshot, ui, { light: logoLight, dark: logoDark });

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
      (active?.dataset.action ? root.querySelector<HTMLElement>(sameControl(active.dataset)) : null) ??
      root.querySelector<HTMLElement>(`#${CSS.escape(focusKey)}`);
    restore?.focus({ preventScroll: true });
  }

  const menu = ui.menu ? placeOpenMenu() : null;
  if (menu && prevMenuKind === ui.menu) {
    // A refresh under an open menu keeps the person's place in it.
    const list = menu.querySelector(".panel-menu-list");
    if (list) list.scrollTop = prevMenuScroll;
    if (menuIndex >= 0) menu.querySelectorAll("button")[menuIndex]?.focus({ preventScroll: true });
  } else if (!menu && menuIndex >= 0) {
    // Focus was in the menu that just closed: give it back to the button that opened it.
    root.querySelector<HTMLElement>(`[data-action="menu-${prevMenuKind}"]`)?.focus({ preventScroll: true });
  }
  loadListenRows();
}

/** The interview sheet's listen rows need the interview itself, not only its summary. */
function loadListenRows(): void {
  const jobId = ui.selectedJobId;
  if (ui.sub.at(-1) !== "item" || !jobId || ui.selectedDetail?.job_id === jobId || state.listenRowsAsked === jobId) return;
  if (!state.snapshot?.jobs.find((j) => j.job_id === jobId)?.has_raw_transcript) return;
  state.listenRowsAsked = jobId;
  // A read that failed is not asked again: every render would repeat it.
  void loadSelectedDetail(jobId).then(
    () => {
      state.listenRowsAsked = null;
      render();
    },
    (e) => {
      ui.problemMessage = String(e);
      render();
    },
  );
}

export function applyRecordingTelemetry(rec: RecordingStatusDto): void {
  const timer = document.getElementById("rec-timer");
  const level = document.getElementById("rec-level");
  const marksEl = document.getElementById("rec-marks");
  if (timer) timer.textContent = formatClock(rec.duration_ms);
  if (marksEl && state.snapshot) {
    const activeJob = rec.job_id ? state.snapshot.jobs.find((j) => j.job_id === rec.job_id) : undefined;
    const marks = activeJob?.mark_count ?? 0;
    marksEl.textContent = marks > 0 ? String(marks) : "Mark";
  }
  if (level && !reducedMotionQuery.matches && !document.documentElement.classList.contains("reduced-motion")) {
    state.levelStepCounter += 1;
    const amp = Math.min(1, Math.max(0, rec.input_level));
    const bars = level.children;
    for (let i = 0; i < bars.length; i++) {
      const wave = 0.2 + Math.abs(Math.sin(state.levelStepCounter * 0.65 + i * 0.9)) * 0.8;
      const scale = Math.max(0.18, Math.min(1, amp * wave + (amp > 0.02 ? 0.12 : 0.02)));
      (bars[i] as HTMLElement).style.transform = `scaleY(${scale.toFixed(2)})`;
    }
  }
}

export function setSnapshot(next: AppSnapshotDto): void {
  const wasRecording = state.snapshot?.recording.active ?? false;
  // The model list says which files are usable, so it follows these two.
  const filesChanged =
    state.snapshot !== null &&
    (state.snapshot.speech_files_checking !== next.speech_files_checking ||
      String(state.snapshot.damaged_model_files) !== String(next.damaged_model_files));
  state.snapshot = next;
  if (filesChanged) void refreshModels();
  if (next.recording.saved_banner && wasRecording && !next.recording.active) {
    ui.savedDismissed = false;
  }
  if (noticesAfter(ui, next, wasRecording)) void bestEffort(api.trayFailureTaken(), "The panel has already displayed the tray warning.");
  if (ui.selectedJobId && !next.jobs.some((j) => j.job_id === ui.selectedJobId)) {
    ui.selectedJobId = null;
    ui.selectedDetail = null;
    ui.sub = [];
  }
  render();
}

export async function refreshModels(): Promise<void> {
  try {
    ui.models = await api.listModels();
    ui.modelsLoaded = true;
    render();
  } catch {
    ui.modelsLoaded = true;
  }
}

export async function refreshInputDevices(): Promise<void> {
  try {
    ui.inputDevices = await api.listInputDevices();
    render();
  } catch {
    ui.inputDevices = [];
  }
}

export async function runMicrophoneTest(): Promise<void> {
  if (!state.snapshot) return;
  if (!(state.snapshot.settings.tips_seen ?? []).includes(TIP_IDS.setupMic)) {
    const next = withTipSeen(state.snapshot.settings, TIP_IDS.setupMic);
    state.snapshot.settings = next;
    void bestEffort(api.saveSettings(next), "A missed hint preference only repeats the hint.");
  }
  ui.micTestState = "listening";
  ui.micTestPeak = 0;
  ui.micTestMessage = "Listening for four seconds. Say a few words";
  render();
  try {
    await refreshInputDevices();
    const res = await api.testMicrophone(state.snapshot.settings.input_device ?? null);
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
    ui.micTestState = "failed";
    ui.micTestMessage = String(e);
    render();
  }
}

const shortcutSymbols: Record<string, string> = {
  Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/",
};

export function shortcutKey(event: KeyboardEvent): string {
  // Shift is already a modifier. The parser needs the base key, not the resulting character (like ! or +).
  if (event.shiftKey) {
    if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(-1);
    const symbol = shortcutSymbols[event.code];
    if (symbol) return symbol;
  }
  if (event.key === " ") return "Space";
  return event.key.length === 1 ? event.key.toUpperCase() : event.key;
}

export async function saveSettingsNow(patch: Partial<SettingsDto>): Promise<boolean> {
  if (!state.snapshot) return false;
  try {
    ui.shortcutError = null;
    const updated = await api.saveSettings({ ...state.snapshot.settings, ...patch });
    setSnapshot(updated);
    return true;
  } catch (e) {
    if (patch.wake_shortcut || patch.mark_shortcut) {
      ui.capturingShortcut = patch.wake_shortcut ? "wake" : "mark";
      ui.shortcutError = "Talaris couldn’t save this shortcut. Try different keys.";
    } else {
      ui.shortcutError = String(e);
    }
    render();
    return false;
  }
}

export async function loadSelectedDetail(jobId: string): Promise<void> {
  const detail = await api.getJobDetail(jobId);
  if (ui.selectedJobId !== jobId) return;
  ui.selectedDetail = detail;
}

export async function exportWithFormat(jobId: string, format: ExportFormat): Promise<void> {
  const notesFolder = state.snapshot?.settings.notes_folder;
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

export async function handlePrivateCopy(text: string, quoteIndex: number | null): Promise<void> {
  try {
    const res = await api.copyPrivately(text);
    if (res.ok) {
      ui.copyFailedMessage = null;
      ui.copyFailedText = "";
      ui.pendingCopyQuoteIndex = null;
      showToast({
        message: quoteIndex !== null ? "Copied with its source" : "Copied the full text",
        iconName: "circle-check",
      });
      return;
    }
    ui.copyFailedMessage = res.message;
    ui.copyFailedText = res.text;
    ui.pendingCopyQuoteIndex = quoteIndex;
    if (!ui.sub.includes("quotes")) ui.sub = ["item", "quotes"];
    render();
  } catch (e) {
    ui.copyFailedMessage = String(e);
    ui.copyFailedText = text;
    ui.pendingCopyQuoteIndex = quoteIndex;
    render();
  }
}

/** Places the open menu from its laid-out size, so it stays inside the window. */
function placeOpenMenu(): HTMLElement | null {
  const menu = root!.querySelector<HTMLElement>(".panel-menu");
  const trigger = root!.querySelector<HTMLElement>(`[data-action="menu-${ui.menu}"]`);
  if (!menu || !trigger) return menu;
  const shell = root!.getBoundingClientRect();
  const at = trigger.getBoundingClientRect();
  const place = placeMenu(
    { top: at.top - shell.top, bottom: at.bottom - shell.top, right: at.right - shell.left },
    // Layout size, which an opening transform does not change.
    { width: menu.offsetWidth, height: menu.offsetHeight },
    { width: shell.width, height: shell.height },
  );
  menu.style.left = `${place.left}px`;
  menu.style.top = `${place.top}px`;
  menu.style.maxHeight = `${place.maxHeight}px`;
  menu.style.transformOrigin = `${place.opensUp ? "bottom" : "top"} right`;
  return menu;
}

export function openMenu(kind: NonNullable<PanelMenuKind>): void {
  if (ui.menu === kind) {
    ui.menu = null;
    render();
    return;
  }
  ui.menu = kind;
  render();
  root!.querySelector<HTMLElement>(".panel-menu button")?.focus();
}
