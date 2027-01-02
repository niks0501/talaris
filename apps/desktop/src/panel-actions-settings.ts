import { plain, plainError } from "./plain.ts";
import type { PanelAction } from "./panel-actions";
import { api } from "./api";
import { myWordsToText, parseMyWordsText } from "./my-words";
import { chooseMicrophone, stopMicrophoneTest, toggleMicrophoneTest } from "./panel-microphone";
import { refreshModels, render, saveSettingsNow, setSnapshot, showToast } from "./panel-screen";
import { protectionUi, type PanelState } from "./panel-state";
import { needsSpeechFilesStep, revealSpeechFileError, type PanelSubpage } from "./panel-view";
import { PRACTICE_JOB_ID } from "./practice";
import { handleProtectionAction } from "./protection-actions";
import { type QueueMode, type WebPage } from "./types";
import { open } from "@tauri-apps/plugin-dialog";

export async function onSetMode(_state: PanelState, el: HTMLElement): Promise<void> {
  const mode = el.dataset.mode as QueueMode;
  setSnapshot(await api.setQueueMode(mode));
}

export async function onSetDesktopGlass(_state: PanelState, el: HTMLElement): Promise<void> {
  const enabled = el.dataset.enabled === "true";
  await saveSettingsNow({ desktop_glass: enabled });
}

export async function onSetLanguage(_state: PanelState, el: HTMLElement): Promise<void> {
  const language = el.dataset.language ?? "auto";
  await saveSettingsNow({ language });
}

export async function onSetInputDevice(_state: PanelState, el: HTMLElement): Promise<void> {
  const raw = el.dataset.device ?? "";
  await chooseMicrophone(raw.trim() ? raw.trim() : null);
}

export async function onDismissKeyReminder(): Promise<void> {
  await saveSettingsNow({ recovery_reminder_dismissed: true });
}

export async function onRemindMakeKey(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.tab = "set";
  ui.sub = ["storage", "recovery-key"];
  protectionUi.code = "";
  protectionUi.error = null;
  await handleProtectionAction("make-recovery-key", protectionUi, {
    render,
    toast: (message) => showToast({ message, iconName: "circle-check" }),
    fail: (message) => {
      ui.problemMessage = { heading: plain("The recovery key step did not finish"), message };
    },
  });
}

export function onGoRecoveryKey(state: PanelState): void {
  const { ui } = state;
  protectionUi.code = "";
  protectionUi.error = null;
  ui.sub.push("recovery-key");
  render();
}

export function onSettingsPage(state: PanelState, _el: HTMLElement, action: PanelAction): void {
  const { ui } = state;
  if (!state.snapshot) return;
  ui.speechFileError = null;
  const page: PanelSubpage =
    action === "go-models"
      ? "models"
      : action === "go-speech-files"
        ? "speech-files"
      : action === "go-storage"
        ? "storage"
        : action === "go-listening"
          ? "listening"
          : action === "go-my-words"
            ? "my-words"
            : "help";
  if (page === "my-words" && state.snapshot) {
    ui.myWordsText = myWordsToText(state.snapshot.settings.my_words);
    ui.myWordsOverrides = {};
    ui.myWordsMode = state.snapshot.settings.word_match_mode ?? "auto";
  }
  ui.sub.push(page);
  render();
  if (page === "models" || page === "storage") void refreshModels();
}

export function onToggleMyWord(state: PanelState, el: HTMLElement): void {
  const { ui } = state;
  if (!state.snapshot) return;
  const key = el.dataset.key;
  if (key && state.snapshot) {
    const raw = ui.myWordsText ?? myWordsToText(state.snapshot.settings.my_words);
    const current = parseMyWordsText(raw, ui.myWordsOverrides ?? {}, state.snapshot.settings.my_words ?? []);
    const found = current.find((e) => e.text.toLowerCase() === key);
    if (found) {
      ui.myWordsOverrides = { ...(ui.myWordsOverrides ?? {}), [key]: !found.hidden };
      render();
    }
  }
}

export function onSetMyWordsMode(state: PanelState, el: HTMLElement): void {
  const { ui } = state;
  ui.myWordsMode = el.dataset.mode === "hear" ? "hear" : "auto";
  render();
}

export async function onSaveMyWords(state: PanelState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  const fromFirstOpen = ui.sub.length === 0 && ui.tab === "rec";
  const raw = ui.myWordsText ?? myWordsToText(state.snapshot.settings.my_words);
  const entries = parseMyWordsText(raw, ui.myWordsOverrides ?? {}, state.snapshot.settings.my_words ?? []);
  const mode = ui.myWordsMode ?? state.snapshot.settings.word_match_mode ?? "auto";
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
      message: "Saved. Talaris listens for these in every recording.",
      iconName: "circle-check",
    });
  }
}

export async function onSkipMyWords(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.firstRunDismissed = true;
  await saveSettingsNow({
    my_words_setup_done: true,
    mic_setup_done: true,
  });
}

export async function onPickListening(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  const choice = el.dataset.choice === "accurate" ? "accurate" : "fast";
  const fromFirstOpen = ui.sub.length === 0 && ui.tab === "rec";
  const needsMyWords = fromFirstOpen && !state.snapshot.settings.my_words_setup_done;
  ui.firstRunDismissed = fromFirstOpen && !needsMyWords ? true : ui.firstRunDismissed;
  const ok = await saveSettingsNow({
    listening_choice: choice,
    listening_setup_done: true,
    mic_setup_done: true,
  });
  if (ok && !fromFirstOpen) {
    ui.sub.pop();
    showToast({
      message: `New recordings will use ${choice === "accurate" ? "More accurate" : "Fast"}`,
      iconName: "circle-check",
    });
  }
}

export async function onSkipSpeechFiles(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.speechFileError = null;
  await saveSettingsNow({ speech_files_setup_done: true, mic_setup_done: true });
}

export async function onUseSpeechWay(_state: PanelState, el: HTMLElement): Promise<void> {
  const choice = el.dataset.choice === "accurate" ? "accurate" : "fast";
  if (await saveSettingsNow({ listening_choice: choice })) {
    showToast({
      message: `New recordings will use ${choice === "accurate" ? "More accurate" : "Fast"}`,
      iconName: "circle-check",
    });
  }
}

export function onCloseSpeechFiles(state: PanelState): void {
  const { ui } = state;
  ui.sub.pop();
  render();
}

export function onGoListTab(state: PanelState, _el: HTMLElement, action: PanelAction): void {
  const { ui } = state;
  ui.tab = action === "go-list-tab" ? "list" : "rec";
  ui.sub = [];
  render();
}

export async function onFinishFirstRun(state: PanelState, _el: HTMLElement, action: PanelAction): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  const needsNext =
    action === "finish-first-run" &&
    (needsSpeechFilesStep(state.snapshot) ||
      (Boolean(state.snapshot.bundled_both_ready) && !state.snapshot.settings.listening_setup_done) ||
      !state.snapshot.settings.my_words_setup_done);
  stopMicrophoneTest();
  ui.micTestState = "idle";
  ui.micTestMessage = null;
  if (!needsNext) {
    ui.firstRunDismissed = true;
  }
  await saveSettingsNow({ mic_setup_done: true });
}

export async function onOpenSoundSettings(state: PanelState): Promise<void> {
  const { ui } = state;
  await api.openWindowsSoundSettings().catch((e) => {
    ui.problemMessage = { heading: plain("Sound settings did not open"), message: plainError(e) };
    render();
  });
}

export async function onOpenMicrophoneSettings(state: PanelState): Promise<void> {
  const { ui } = state;
  await api.openWindowsMicrophoneSettings().catch((e) => {
    ui.problemMessage = { heading: plain("Microphone settings did not open"), message: plainError(e) };
    render();
  });
}

export async function onOpenPractice(state: PanelState): Promise<void> {
  const { ui } = state;
  if (ui.micTestRunning) {
    stopMicrophoneTest();
    render();
  }
  await api.openReviewWindow(PRACTICE_JOB_ID).catch((e) => {
    ui.problemMessage = { heading: plain("The practice interview did not open"), message: plainError(e) };
    render();
  });
}

export async function onOpenNotesFolder(state: PanelState): Promise<void> {
  const { ui } = state;
  await api.openNotesFolder().catch((e) => {
    ui.problemMessage = { heading: plain("The folder did not open"), message: plainError(e) };
    render();
  });
}

export async function onResetTips(): Promise<void> {
  const ok = await saveSettingsNow({ tips_seen: [] });
  if (ok) showToast({ message: "The tips are back", iconName: "circle-check" });
}

export async function onSelectModel(_state: PanelState, el: HTMLElement): Promise<void> {
  const modelName = el.dataset.model;
  if (modelName) await saveSettingsNow({ model_name: modelName });
}

export async function onImportModel(state: PanelState): Promise<void> {
  const { ui } = state;
  const picked = await open({
    filters: [{ name: "Whisper model", extensions: ["bin"] }],
  });
  if (typeof picked !== "string") return;
  ui.speechFileBusy = true;
  ui.speechFileError = null;
  render();
  try {
    await api.importModel(picked);
    await refreshModels();
    setSnapshot(await api.getSnapshot());
    showToast({ message: "Speech file added", iconName: "circle-check" });
  } catch (e) {
    ui.speechFileError = plainError(e);
  } finally {
    ui.speechFileBusy = false;
    render();
    revealSpeechFileError();
  }
}

export async function onFirstRunMic(): Promise<void> {
  await toggleMicrophoneTest();
}

export async function onPickNotes(): Promise<void> {
  const picked = await open({ directory: true });
  if (typeof picked === "string") await saveSettingsNow({ notes_folder: picked });
}

export async function onPickEngine(): Promise<void> {
  const picked = await open({ filters: [{ name: "Executable", extensions: ["exe"] }] });
  if (typeof picked === "string") await saveSettingsNow({ whisper_cli_path: picked });
}

export async function onOpenWebPage(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  await api.openWebPage(el.dataset.page as WebPage).catch((e) => {
    ui.problemMessage = { heading: plain("The page did not open"), message: plainError(e) };
    render();
  });
}

export async function onOpenFolder(state: PanelState): Promise<void> {
  const { ui } = state;
  await api.openJobFolder().catch((e) => {
    ui.problemMessage = { heading: plain("The folder did not open"), message: plainError(e) };
    render();
  });
}

export function onCaptureShortcut(state: PanelState, el: HTMLElement): void {
  const { ui } = state;
  const which = el.dataset.which as "wake" | "mark";
  ui.capturingShortcut = ui.capturingShortcut === which ? null : which;
  ui.shortcutError = null;
  render();
}
