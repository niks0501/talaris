import { plain } from "./plain.ts";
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
import { onBack, onClosePanel, onCopyDetails, onGoAi, onOpenMenu, onOpenReview, onTab } from "./panel-actions-menus";
import {
  onPanelNewFolderCancel,
  onPanelNewFolderCreate,
  onPanelNewFolderOpen,
  onPanelUndoFolder,
} from "./panel-actions-folders";
import {
  onPanelRenameCancel,
  onPanelRenameSave,
  onPanelRenameStart,
  onSavedNameKeep,
  onSavedNameSave,
  onSavedNameUseChip,
  onUndoRename,
} from "./panel-actions-naming";
import {
  onPanelOpenSearchHit,
  onPanelSearchClear,
  onPanelSearchScope,
} from "./panel-actions-search";
import { onEnqueueJob, onOpenJob, onQueueCancel, onQueuePause, onQueueResume } from "./panel-actions-transcription";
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
import { state, type PanelState, ui } from "./panel-state";
import { handleProtectionAction } from "./protection-actions";

async function onProtection(state: PanelState, _el: HTMLElement, action: PanelAction): Promise<void> {
  const { ui } = state;
  await handleProtectionAction(action, ui.protection!, {
    render,
    toast: (message) => showToast({ message, iconName: "circle-check" }),
    fail: (message) => {
      ui.problemMessage = { heading: plain("The recovery key step did not finish"), message };
    },
  });
}

type Handler = (state: PanelState, el: HTMLElement, action: PanelAction) => void | Promise<void>;

export const handlers = {
  "menu-fmt": onOpenMenu,
  "menu-job": onOpenMenu,
  "menu-lang": onOpenMenu,
  "menu-mic": onOpenMenu,
  "tab": onTab,
  "back": onBack,
  "close-panel": onClosePanel,

  "start-record": onStartRecord,
  "record-part-2": onStartRecord,
  "stop-record": onStopRecord,
  "change-mic": onChangeMic,
  "mark-moment": onMarkMoment,
  "dismiss-problem": onDismissProblem,
  "dismiss-recovery": onDismissRecovery,
  "recover-job": onRecoverJob,
  "saved-name-save": onSavedNameSave,
  "saved-name-use-chip": onSavedNameUseChip,
  "saved-name-keep": onSavedNameKeep,
  "panel-rename-start": onPanelRenameStart,
  "panel-rename-save": onPanelRenameSave,
  "panel-rename-cancel": onPanelRenameCancel,
  "undo-rename": onUndoRename,
  "panel-new-folder": onPanelNewFolderOpen,
  "panel-folder-cancel": onPanelNewFolderCancel,
  "panel-folder-backdrop": onPanelNewFolderCancel,
  "panel-folder-create": onPanelNewFolderCreate,
  "panel-undo-folder": onPanelUndoFolder,

  "import-audio": onImportAudio,
  "voice-note-sender": onVoiceNoteSender,
  "voice-note-move-up": onMoveVoiceNote,
  "voice-note-move-down": onMoveVoiceNote,
  "voice-note-use-remaining": onVoiceNoteUseRemaining,
  "voice-note-leave-it": onVoiceNoteLeaveIt,
  "voice-notes-keep-separate": onVoiceNotesKeepSeparate,
  "voice-notes-make-one": onVoiceNotesMakeOne,

  "open-job": onOpenJob,
  "panel-search-clear": onPanelSearchClear,
  "panel-search-scope": onPanelSearchScope,
  "panel-open-search-hit": onPanelOpenSearchHit,
  "enqueue-job": onEnqueueJob,
  "queue-pause": onQueuePause,
  "queue-resume": onQueueResume,
  "queue-cancel": onQueueCancel,

  "set-mode": onSetMode,
  "set-desktop-glass": onSetDesktopGlass,
  "set-language": onSetLanguage,
  "set-input-device": onSetInputDevice,

  "open-review": onOpenReview,

  "quick-export": onQuickExport,
  "export-primary": onExportPrimary,
  "export-format": onExportFormat,
  "go-quotes": onGoQuotes,
  "copy-quote": onCopyQuote,
  "retry-copy": onRetryCopy,
  "copy-all": onCopyAll,

  "go-ai": onGoAi,
  "copy-details": onCopyDetails,

  "dismiss-key-reminder": onDismissKeyReminder,
  "remind-make-key": onRemindMakeKey,
  "go-recovery-key": onGoRecoveryKey,
  "go-models": onSettingsPage,
  "go-speech-files": onSettingsPage,
  "go-storage": onSettingsPage,
  "go-help": onSettingsPage,
  "go-listening": onSettingsPage,
  "go-my-words": onSettingsPage,
  "toggle-my-word": onToggleMyWord,
  "set-my-words-mode": onSetMyWordsMode,
  "save-my-words": onSaveMyWords,
  "skip-my-words": onSkipMyWords,
  "pick-listening": onPickListening,
  "skip-speech-files": onSkipSpeechFiles,
  "use-speech-way": onUseSpeechWay,
  "close-speech-files": onCloseSpeechFiles,
  "go-list-tab": onGoListTab,
  "go-record-tab": onGoListTab,
  "finish-first-run": onFinishFirstRun,
  "skip-first-run": onFinishFirstRun,
  "open-sound-settings": onOpenSoundSettings,
  "open-microphone-settings": onOpenMicrophoneSettings,
  "open-practice": onOpenPractice,
  "open-notes-folder": onOpenNotesFolder,
  "reset-tips": onResetTips,
  "select-model": onSelectModel,
  "import-model": onImportModel,
  "first-run-mic": onFirstRunMic,
  "test-mic": onFirstRunMic,
  "pick-notes": onPickNotes,
  "pick-engine": onPickEngine,
  "open-web-page": onOpenWebPage,
  "open-folder": onOpenFolder,
  "capture-shortcut": onCaptureShortcut,

  "unlock-interviews": onProtection,
  "ask-start-fresh": onProtection,
  "keep-locked": onProtection,
  "start-fresh": onProtection,
  "make-recovery-key": onProtection,
  "show-recovery-key": onProtection,
  "ask-new-recovery-key": onProtection,
  "keep-recovery-key": onProtection,
  "copy-recovery-key": onProtection,
  "save-recovery-key": onProtection,
};

export type PanelAction = keyof typeof handlers;

function isAction(value: string): value is PanelAction {
  return Object.hasOwn(handlers, value);
}

export async function handleAction(el: HTMLElement): Promise<void> {
  const action = el.dataset.action;
  if (!action || !state.snapshot) return;
  if (!isAction(action)) return;
  if (handlers[action] !== onOpenMenu) ui.menu = null;
  const handle: Handler = handlers[action];
  await handle(state, el, action);
}
