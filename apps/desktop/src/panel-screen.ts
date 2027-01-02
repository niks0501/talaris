import { plainError, plain } from "./plain.ts";
import { bestEffort } from "./best-effort.ts";
import logoLight from "../../../assets/brand/talaris-logo.svg";
import logoDark from "../../../assets/brand/talaris-logo-dark.svg";
import { api, formatClock } from "./api";
import { syncInertBackground } from "./folders";
import { bendGlass } from "./glass";
import { syncSearchScopeFolder } from "./library-search";
import { placeMenu } from "./panel-geometry";
import { stopMicrophoneTest } from "./panel-microphone";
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
import { type AppSnapshotDto, type ExportFormat, type RecordingStatusDto, type SettingsDto } from "./types";
import {
  nextParticipantCode,
  parseVoiceNoteFileName,
  shouldOpenVoiceNotesSheet,
  sortVoiceNotes, unreadVoiceNote } from "./voice-notes";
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
  if (paths.length === 1) {
    const onlyPath = paths[0]!;
    try {
      const jobId = await api.importAudioNamed(onlyPath, true);
      const next = await api.getSnapshot();
      const suggestedName = await api.suggestNameFromFilename(onlyPath).catch(() => null);
      ui.savedNotice = { jobId, kind: "imported", suggestedName };
      ui.savedNameDraft = "";
      ui.savedDismissed = false;
      ui.focusSavedName = true;
      setSnapshot(next);
      return;
    } catch (e) {
      ui.problemMessage = { heading: plain("The audio did not import"), message: plainError(e) };
      render();
      return;
    }
  }
  ui.savedNotice = null;
  ui.savedNameDraft = "";
  for (const p of paths) {
    try {
      setSnapshot(await api.importAudio(p, true));
      imported += 1;
    } catch (e) {
      failures.push(unreadVoiceNote(p, plainError(e)));
    }
  }
  if (failures.length > 0) ui.voiceNoteFailures = failures;
  if (imported > 0) {
    showToast({
      message: importedMessage(state.snapshot!, `Imported ${imported} recordings`),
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

  // WHY: Every way to another page draws one without the bar, so the test ends here.
  if (ui.micTestRunning && !root.querySelector(".mic-meter")) stopMicrophoneTest();

  const nextInner = root.querySelector<HTMLElement>(".sheet-inner");
  if (nextInner && prevScroll > 0) nextInner.scrollTop = prevScroll;

  if (
    !document.documentElement.classList.contains("desktop-glass") &&
    !document.documentElement.classList.contains("frosted") &&
    !document.documentElement.classList.contains("solid")
  ) {
    bendGlass(root, { overText: false });
  }

  syncInertBackground(root, Boolean(ui.folderModal));
  if (ui.folderModal?.focus) {
    ui.folderModal.focus = false;
    root.querySelector<HTMLInputElement>("#panel-folder-name-input")?.focus({ preventScroll: true });
  } else if (ui.focusSavedName) {
    ui.focusSavedName = false;
    root.querySelector<HTMLInputElement>("#saved-name-input")?.focus({ preventScroll: true });
  } else if (ui.focusPanelRename) {
    ui.focusPanelRename = false;
    const renameInput = root.querySelector<HTMLInputElement>("#panel-rename-input");
    if (renameInput) {
      renameInput.focus({ preventScroll: true });
      renameInput.select();
    }
  } else if (focusKey) {
    const restore =
      (active?.dataset.action ? root.querySelector<HTMLElement>(sameControl(active.dataset)) : null) ??
      root.querySelector<HTMLElement>(`#${CSS.escape(focusKey)}`);
    restore?.focus({ preventScroll: true });
  }

  const menu = ui.menu ? placeOpenMenu() : null;
  if (menu && prevMenuKind === ui.menu) {
    const list = menu.querySelector(".panel-menu-list");
    if (list) list.scrollTop = prevMenuScroll;
    if (menuIndex >= 0) menu.querySelectorAll("button")[menuIndex]?.focus({ preventScroll: true });
  } else if (!menu && menuIndex >= 0) {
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
  void loadSelectedDetail(jobId).then(
    () => {
      state.listenRowsAsked = null;
      render();
    },
    (e) => {
      ui.problemMessage = { heading: plain("The listening choices did not load"), message: plainError(e) };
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
  const filesChanged =
    state.snapshot !== null &&
    (state.snapshot.speech_files_checking !== next.speech_files_checking ||
      String(state.snapshot.damaged_model_files) !== String(next.damaged_model_files));
  state.snapshot = next;
  if (filesChanged) void refreshModels();
  if (next.recording.saved_banner && wasRecording && !next.recording.active) {
    ui.savedNotice = null;
    ui.savedNameDraft = "";
    ui.savedDismissed = false;
  }
  if (ui.savedNotice && !next.jobs.some((j) => j.job_id === ui.savedNotice?.jobId)) {
    ui.savedNotice = null;
    ui.savedNameDraft = "";
  }
  if (ui.panelRenamingJobId && !next.jobs.some((j) => j.job_id === ui.panelRenamingJobId)) {
    ui.panelRenamingJobId = null;
    ui.panelRenameDraft = "";
  }
  if (
    ui.folderFilter &&
    ui.folderFilter !== "all" &&
    ui.folderFilter !== "none" &&
    !(next.folders ?? []).some((f) => f.id === ui.folderFilter)
  ) {
    ui.folderFilter = "all";
  }
  if (ui.search) {
    const filter = ui.folderFilter ?? "all";
    const scoped =
      filter !== "all" && filter !== "none"
        ? ((next.folders ?? []).find((f) => f.id === filter) ?? null)
        : null;
    syncSearchScopeFolder(ui.search, scoped);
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

const shortcutSymbols: Record<string, string> = {
  Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/",
};

export function shortcutKey(event: KeyboardEvent): string {
  // WHY: Shift is already a modifier. The parser needs the base key, not the resulting character
  // (like ! or +).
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
      ui.shortcutError = plain("Talaris couldn’t save this shortcut. Try different keys.");
    } else {
      ui.shortcutError = plainError(e);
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
    ui.problemMessage = { heading: plain("The file was not saved"), message: plainError(e) };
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
    ui.copyFailedMessage = plainError(e);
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
