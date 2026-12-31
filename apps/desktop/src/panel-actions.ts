import {
  onCopyAll,
  onCopyQuote,
  onExportFormat,
  onExportPrimary,
  onGoQuotes,
  onQuickExport,
  onRetryCopy,
} from "./panel-actions-export";
import {
  onImportAudio,
  onMoveVoiceNote,
  onVoiceNoteLeaveIt,
  onVoiceNoteSender,
  onVoiceNoteUseRemaining,
  onVoiceNotesKeepSeparate,
  onVoiceNotesMakeOne,
} from "./panel-actions-import";
import { onBack, onGoAi, onOpenMenu, onOpenReview, onTab } from "./panel-actions-menus";
import { onEnqueueJob, onOpenJob, onQueueCancel, onQueuePause, onQueueResume } from "./panel-actions-queue";
import {
  onChangeMic,
  onDismissProblem,
  onDismissRecovery,
  onMarkMoment,
  onRecoverJob,
  onStartRecord,
  onStopRecord,
} from "./panel-actions-recording";
import {
  onCaptureShortcut,
  onCloseSpeechFiles,
  onDismissKeyReminder,
  onFinishFirstRun,
  onFirstRunMic,
  onGoListTab,
  onGoRecoveryKey,
  onImportModel,
  onOpenFolder,
  onOpenMicrophoneSettings,
  onOpenNotesFolder,
  onOpenPractice,
  onOpenSoundSettings,
  onOpenWebPage,
  onPickEngine,
  onPickListening,
  onPickNotes,
  onRemindMakeKey,
  onResetTips,
  onSaveMyWords,
  onSelectModel,
  onSetDesktopGlass,
  onSetInputDevice,
  onSetLanguage,
  onSetMode,
  onSetMyWordsMode,
  onSettingsPage,
  onSkipMyWords,
  onSkipSpeechFiles,
  onToggleMyWord,
  onUseSpeechWay,
} from "./panel-actions-settings";
import { render, showToast } from "./panel-screen";
import { protectionUi, state, ui } from "./panel-state";
import { handleProtectionAction } from "./protection-actions";

export async function handleAction(el: HTMLElement): Promise<void> {
  const action = el.dataset.action;
  if (!action || !state.snapshot) return;

  if (action === "menu-fmt" || action === "menu-job" || action === "menu-lang" || action === "menu-mic") return onOpenMenu(state, el, action);
  ui.menu = null;

  const protectionHandled = await handleProtectionAction(action, protectionUi, {
    render,
    toast: (message) => showToast({ message, iconName: "circle-check" }),
    fail: (message) => {
      ui.problemMessage = message;
    },
  });
  if (protectionHandled) return;

  if (action === "tab") return onTab(state, el);
  if (action === "back") return onBack(state);
  if (action === "start-record" || action === "record-part-2") return onStartRecord(state, el, action);
  if (action === "stop-record") return onStopRecord(state);
  if (action === "change-mic") return onChangeMic(state);
  if (action === "mark-moment") return onMarkMoment(state);
  if (action === "dismiss-problem") return onDismissProblem(state);
  if (action === "dismiss-recovery") return onDismissRecovery();
  if (action === "recover-job") return onRecoverJob(state, el);
  if (action === "import-audio") return onImportAudio();
  if (action === "voice-note-sender") return onVoiceNoteSender(state, el);
  if (action === "voice-note-move-up" || action === "voice-note-move-down") return onMoveVoiceNote(state, el, action);
  if (action === "voice-note-use-remaining") return onVoiceNoteUseRemaining(state);
  if (action === "voice-note-leave-it") return onVoiceNoteLeaveIt(state);
  if (action === "voice-notes-keep-separate") return onVoiceNotesKeepSeparate(state);
  if (action === "voice-notes-make-one") return onVoiceNotesMakeOne(state);
  if (action === "open-job") return onOpenJob(state, el);
  if (action === "enqueue-job") return onEnqueueJob(state, el);
  if (action === "queue-pause") return onQueuePause();
  if (action === "queue-resume") return onQueueResume(state);
  if (action === "queue-cancel") return onQueueCancel();
  if (action === "set-mode") return onSetMode(state, el);
  if (action === "set-desktop-glass") return onSetDesktopGlass(state, el);
  if (action === "set-language") return onSetLanguage(state, el);
  if (action === "set-input-device") return onSetInputDevice(state, el);
  if (action === "open-review") return onOpenReview(state, el);
  if (action === "quick-export") return onQuickExport(state, el);
  if (action === "export-primary") return onExportPrimary(state);
  if (action === "export-format") return onExportFormat(state, el);
  if (action === "go-quotes") return onGoQuotes(state);
  if (action === "copy-quote") return onCopyQuote(state, el);
  if (action === "retry-copy") return onRetryCopy(state);
  if (action === "copy-all") return onCopyAll(state);
  if (action === "go-ai") return onGoAi(state);
  if (action === "dismiss-key-reminder") return onDismissKeyReminder();
  if (action === "remind-make-key") return onRemindMakeKey(state);
  if (action === "go-recovery-key") return onGoRecoveryKey(state);
  if (action === "go-models" || action === "go-speech-files" || action === "go-storage" || action === "go-help" || action === "go-listening" || action === "go-my-words") return onSettingsPage(state, el, action);
  if (action === "toggle-my-word") return onToggleMyWord(state, el);
  if (action === "set-my-words-mode") return onSetMyWordsMode(state, el);
  if (action === "save-my-words") return onSaveMyWords(state);
  if (action === "skip-my-words") return onSkipMyWords(state);
  if (action === "pick-listening") return onPickListening(state, el);
  if (action === "skip-speech-files") return onSkipSpeechFiles(state);
  if (action === "use-speech-way") return onUseSpeechWay(state, el);
  if (action === "close-speech-files") return onCloseSpeechFiles(state);
  if (action === "go-list-tab" || action === "go-record-tab") return onGoListTab(state, el, action);
  if (action === "finish-first-run" || action === "skip-first-run") return onFinishFirstRun(state, el, action);
  if (action === "open-sound-settings") return onOpenSoundSettings(state);
  if (action === "open-microphone-settings") return onOpenMicrophoneSettings(state);
  if (action === "open-practice") return onOpenPractice(state);
  if (action === "open-notes-folder") return onOpenNotesFolder(state);
  if (action === "reset-tips") return onResetTips();
  if (action === "select-model") return onSelectModel(state, el);
  if (action === "import-model") return onImportModel(state);
  if (action === "first-run-mic" || action === "test-mic") return onFirstRunMic();
  if (action === "pick-notes") return onPickNotes();
  if (action === "pick-engine") return onPickEngine();
  if (action === "open-web-page") return onOpenWebPage(state, el);
  if (action === "open-folder") return onOpenFolder(state);
  if (action === "capture-shortcut") return onCaptureShortcut(state, el);
}
