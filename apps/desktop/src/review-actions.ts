import { closeFind, moveFind, openFind } from "./review-actions-find";
import {
  onCombineSelected,
  onRevImportCancel,
  onRevImportCombine,
  onRevImportKeepSeparate,
  onRevImportMove,
  onRevImportSender,
  onToggleSelectJob,
  onToggleSelectMode,
} from "./review-actions-combine";
import {
  addHighlight,
  addSelectedWords,
  showHighlight,
  closeHighlights,
  copyHighlights,
  openHighlights,
  removeHighlight,
  toggleHighlight,
} from "./review-actions-highlights";
import { plainError } from "./plain.ts";
import { api } from "./api";
import { handleProtectionAction } from "./protection-actions";
import {
  onCloseCopySheet,
  onCopyChooseFolder,
  onExportFormat,
  onExportPortable,
  onExportPrimary,
  onOpenFolder,
  onOpenWebPage,
  onPickNotesFolder,
} from "./review-actions-export";
import {
  onOpenSearchHit,
  onRevSearchClear,
  onRevSearchScope,
} from "./review-actions-search";
import {
  onCancelNewFolder,
  onCancelRenameFolder,
  onCloseFolderView,
  onCreateNewFolder,
  onDeleteFolder,
  onOpenFolderView,
  onOpenNewFolder,
  onRemoveJobFromFolder,
  onSaveRenameFolder,
  onStartRenameFolder,
} from "./review-actions-folders";
import {
  onCancelDelete,
  onConfirmDelete,
  onContinueJob,
  onGoList,
  onImportAudioReview,
  onOpenDelete,
  onOpenJob,
  onOpenNotesFolder,
  onOpenPractice,
  onOpenSpeechPage,
  onRenameJob,
  onResetTips,
  onReviewRenameCancel,
  onReviewRenameSave,
  onReviewRenameStart,
  onStartRecordFromReview,
  onToggleMarkedOnly,
  onTranscribeJob,
} from "./review-actions-interviews";
import {
  onCheckSpots,
  onFindAudio,
  onNextPassage,
  onPlayPassage,
  onPlayStart,
  onPlayerToggle,
  onReplayBoundary,
  onSelectTurn,
  onToggleFix,
} from "./review-actions-listening";
import {
  onAsk,
  onCopyDetails,
  onDismissGuideHint,
  onGuide,
  onMenuFmt,
  onMenuMore,
  onMenuSpeaker,
  onShowAnswered,
  onSummarize,
  onToastUndo,
  onToggleAi,
  onToggleHelp,
} from "./review-actions-menus";
import {
  onAddLabel,
  onCantTell,
  onCantTellSelection,
  onCopyQuote,
  onJumpPin,
  onQuotePassage,
  onRemoveHighlight,
  onRemoveLabel,
  onShowFinish,
  onSoundsRight,
  onToggleHiddenWord,
  onToggleHiding,
  onUnlockHighlight,
} from "./review-actions-quotes";
import {
  onAssignSpeaker,
  onCloseWho,
  onOpenWho,
  onPlayVoiceSample,
  onSaveSpeakerCode,
  onSaveWho,
  onSwapVoices,
} from "./review-actions-speakers";
import { onStudy } from "./review-actions-study";
import {
  onCloseChapterNote,
  onCopyChapterNote,
  onOpenChapterNote,
  onOpenThemeTable,
  onTtAlsoPutIn,
  onTtCancelNewTheme,
  onTtCloseProofPack,
  onTtCombineWith,
  onTtConfirmNewTheme,
  onTtGoLeftOut,
  onTtMenuSave,
  onTtMoveQuoteTo,
  onTtNewThemeFromMenu,
  onTtNextQuote,
  onTtOpenAlsoList,
  onTtOpenInInterview,
  onTtOpenMoveList,
  onTtOpenProofPack,
  onTtOpenSavedFolder,
  onTtPlayQuote,
  onTtQuoteHandle,
  onTtSaveCopy,
  onTtSaveCsv,
  onTtSaveErrorDismiss,
  onTtSavePack,
  onTtSaveRetry,
  onTtSaveWord,
  onTtSortMostPeople,
  onTtStartRename,
  onTtTakeOut,
  onTtThemeHandle,
  onTtViewMode,
  onTtWordsMode,
} from "./review-actions-themes";
import {
  onAcceptCurrentMatch,
  onAddMyWord,
  onCancelFix,
  onMoveWordNext,
  onOpenFixWords,
  onPickReading,
  onPlayCurrentMatch,
  onPlaySpecificMatch,
  onRefuseCurrentMatch,
  onSaveFix,
  onToggleMatchAside,
  onUndoFix,
  onUndoWordMatch,
} from "./review-actions-words";
import { startPlaybackTicker } from "./review-listening";
import { render, showError, showToast } from "./review-screen";
import { state, type ReviewState, ui } from "./review-state";

async function onProtection(state: ReviewState, _el: HTMLElement, action: ReviewAction): Promise<void> {
  const { ui } = state;
  await handleProtectionAction(action, ui.protection!, {
    render,
    toast: (message) => showToast({ message, iconName: "circle-check" }),
    fail: (message) => showError("The recovery key step did not finish", message),
  });
}

function onSeek(state: ReviewState, seekBtn: HTMLElement, _action: ReviewAction, ev?: MouseEvent): void {
  const { ui, playPositions } = state;
  if (!ev || !ui.detail?.has_audio) return;
  const rect = seekBtn.getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
  const targetMs = Math.round(pct * ui.detail.duration_ms);
  playPositions.set(ui.detail.job_id, targetMs);
  api.playFrom(ui.detail.job_id, targetMs).catch((e) => showError("The recording did not play", plainError(e)));
  startPlaybackTicker(targetMs);
}

type Handler = (state: ReviewState, el: HTMLElement, action: ReviewAction, event?: MouseEvent) => void | Promise<void>;

export const handlers = {
  "open-theme-table": onOpenThemeTable,
  "open-chapter-note": onOpenChapterNote,
  "close-chapter-note": onCloseChapterNote,
  "copy-chapter-note": onCopyChapterNote,
  "tt-menu-save": onTtMenuSave,
  "tt-save-word": onTtSaveWord,
  "tt-save-csv": onTtSaveCsv,
  "tt-open-proof-pack": onTtOpenProofPack,
  "tt-close-proof-pack": onTtCloseProofPack,
  "tt-save-pack": onTtSavePack,
  "tt-save-retry": onTtSaveRetry,
  "tt-save-copy": onTtSaveCopy,
  "tt-save-error-dismiss": onTtSaveErrorDismiss,
  "tt-open-saved-folder": onTtOpenSavedFolder,
  "tt-view-mode": onTtViewMode,
  "tt-words-mode": onTtWordsMode,
  "tt-sort-most-people": onTtSortMostPeople,
  "tt-next-quote": onTtNextQuote,
  "tt-play-quote": onTtPlayQuote,
  "tt-quote-handle": onTtQuoteHandle,
  "tt-quote-menu": onTtQuoteHandle,
  "tt-theme-handle": onTtThemeHandle,
  "tt-open-move-list": onTtOpenMoveList,
  "tt-open-also-list": onTtOpenAlsoList,
  "tt-move-quote-to": onTtMoveQuoteTo,
  "tt-also-put-in": onTtAlsoPutIn,
  "tt-take-out": onTtTakeOut,
  "tt-new-theme-from-menu": onTtNewThemeFromMenu,
  "tt-confirm-new-theme": onTtConfirmNewTheme,
  "tt-cancel-new-theme": onTtCancelNewTheme,
  "tt-combine-with": onTtCombineWith,
  "tt-start-rename": onTtStartRename,
  "tt-start-rename-menu": onTtStartRename,
  "tt-open-in-interview": onTtOpenInInterview,
  "tt-go-left-out": onTtGoLeftOut,

  "toggle-help": onToggleHelp,
  "guide-close": onToggleHelp,
  "dismiss-guide-hint": onDismissGuideHint,
  "guide-next": onGuide,
  "guide-back": onGuide,
  "guide-all": onGuide,
  "guide-return": onGuide,

  "toggle-match-aside": onToggleMatchAside,
  "play-specific-match": onPlaySpecificMatch,
  "play-current-match": onPlayCurrentMatch,
  "accept-current-match": onAcceptCurrentMatch,
  "refuse-current-match": onRefuseCurrentMatch,
  "undo-word-match": onUndoWordMatch,

  "open-practice": onOpenPractice,
  "open-notes-folder": onOpenNotesFolder,
  "reset-tips": onResetTips,
  "start-record-from-review": onStartRecordFromReview,
  "import-audio-review": onImportAudioReview,
  "toggle-select-mode": onToggleSelectMode,
  "toggle-select-job": onToggleSelectJob,
  "combine-selected": onCombineSelected,
  "rev-import-move-up": onRevImportMove,
  "rev-import-move-down": onRevImportMove,
  "rev-import-sender": onRevImportSender,
  "rev-import-combine": onRevImportCombine,
  "rev-import-keep-separate": onRevImportKeepSeparate,
  "rev-import-cancel": onRevImportCancel,
  "rev-import-cancel-backdrop": onRevImportCancel,

  "study-back": onStudy,
  "study-context": onStudy,
  "study-times": onStudy,
  "study-preview": onStudy,
  "study-refresh": onStudy,
  "study-copy": onStudy,
  "study-unhide": onStudy,
  "study-choose": onStudy,
  "study-remove": onStudy,
  "study-open-cue": onStudy,
  "study-reload": onStudy,
  "study-step": onStudy,
  "study-open-transcript": onStudy,
  "open-study": onStudy,

  "go-list": onGoList,
  "open-job": onOpenJob,
  "continue-job": onContinueJob,
  "rev-search-clear": onRevSearchClear,
  "rev-search-scope": onRevSearchScope,
  "open-search-hit": onOpenSearchHit,

  "next-passage": onNextPassage,
  "check-spots": onCheckSpots,
  "play-passage": onPlayPassage,

  "sounds-right": onSoundsRight,
  "quote-passage": onQuotePassage,
  "cant-tell": onCantTell,
  "cant-tell-selection": onCantTellSelection,
  "jump-pin": onJumpPin,
  "show-finish": onShowFinish,

  "open-who": onOpenWho,
  "close-who": onCloseWho,
  "swap-voices": onSwapVoices,
  "play-voice-sample": onPlayVoiceSample,
  "save-who": onSaveWho,

  "find-audio": onFindAudio,

  "open-fix-words": onOpenFixWords,
  "cancel-fix": onCancelFix,
  "save-fix": onSaveFix,
  "add-my-word": onAddMyWord,
  "pick-reading": onPickReading,
  "undo-fix": onUndoFix,

  "unlock-highlight": onUnlockHighlight,
  "add-label": onAddLabel,
  "remove-label": onRemoveLabel,

  "menu-fmt": onMenuFmt,
  "menu-more": onMenuMore,
  "menu-speaker": onMenuSpeaker,

  "export-primary": onExportPrimary,
  "export-format": onExportFormat,
  "pick-notes-folder": onPickNotesFolder,
  "open-web-page": onOpenWebPage,
  "open-folder": onOpenFolder,
  "export-portable": onExportPortable,
  "close-copy-sheet": onCloseCopySheet,
  "copy-choose-folder": onCopyChooseFolder,

  "open-find": openFind,
  "close-find": closeFind,
  "find-previous": () => moveFind(-1),
  "find-next": () => moveFind(1),
  "toggle-marked-only": onToggleMarkedOnly,
  "open-highlights": openHighlights,
  "close-highlights": closeHighlights,
  "toggle-highlight": toggleHighlight,
  "highlight-add": addHighlight,
  "highlight-words": addSelectedWords,
  "highlight-remove": removeHighlight,
  "highlight-show": showHighlight,
  "highlight-copy": copyHighlights,
  "open-speech-page": onOpenSpeechPage,
  "transcribe-job": onTranscribeJob,
  "open-delete": onOpenDelete,
  "cancel-delete": onCancelDelete,
  "cancel-delete-backdrop": onCancelDelete,
  "confirm-delete": onConfirmDelete,

  "select-turn": onSelectTurn,
  "toggle-fix": onToggleFix,

  "rename-job": onRenameJob,
  "review-rename-start": onReviewRenameStart,
  "review-rename-save": onReviewRenameSave,
  "review-rename-cancel": onReviewRenameCancel,
  "open-new-folder": onOpenNewFolder,
  "cancel-new-folder": onCancelNewFolder,
  "cancel-new-folder-backdrop": onCancelNewFolder,
  "create-new-folder": onCreateNewFolder,
  "open-folder-view": onOpenFolderView,
  "close-folder-view": onCloseFolderView,
  "folder-rename-start": onStartRenameFolder,
  "folder-rename-save": onSaveRenameFolder,
  "folder-rename-cancel": onCancelRenameFolder,
  "delete-folder": onDeleteFolder,
  "remove-job-from-folder": onRemoveJobFromFolder,

  "toggle-hiding": onToggleHiding,
  "toggle-hidden-word": onToggleHiddenWord,
  "remove-highlight": onRemoveHighlight,

  "play-start": onPlayStart,
  "replay-boundary": onReplayBoundary,
  "player-toggle": onPlayerToggle,

  "move-word-next": onMoveWordNext,
  "move-word-prev": onMoveWordNext,

  "copy-quote": onCopyQuote,

  "assign-speaker": onAssignSpeaker,
  "save-speaker-code": onSaveSpeakerCode,

  "toggle-ai": onToggleAi,
  "show-answered": onShowAnswered,
  "ask-cancel-sign-in": onAsk,
  "ask-sign-in": onAsk,
  "ask-back": onAsk,
  "ask-go": onAsk,
  "ask-get-program": onAsk,
  "ask-answer": onAsk,
  "ask-send-draft": onAsk,
  "ask-show-text": onAsk,
  "ask-discard-draft": onAsk,
  "ask-waiting": onAsk,
  "ask-record": onAsk,
  "ask-claude": onAsk,
  "ask-chatgpt": onAsk,
  "ask-antigravity": onAsk,
  "ask-other": onAsk,
  "ask-use": onAsk,
  "ask-recheck": onAsk,
  "ask-scope": onAsk,
  "ask-summarize": onSummarize,
  "ask-unhide": onAsk,
  "ask-kind": onAsk,
  "ask-fix-need": onAsk,
  "ask-paste": onAsk,
  "ask-setup": onAsk,
  "ask-training-help": onAsk,
  "ask-stop": onAsk,
  "ask-check": onAsk,
  "ask-quote": onAsk,
  "ask-report-cancel": onAsk,
  "ask-report-open": onAsk,
  "ask-another": onAsk,
  "ask-report": onAsk,
  "toast-undo": onToastUndo,
  "copy-details": onCopyDetails,

  "unlock-interviews": onProtection,
  "ask-start-fresh": onProtection,
  "keep-locked": onProtection,
  "start-fresh": onProtection,

  "player-seek": onSeek,
};

export type ReviewAction = keyof typeof handlers;

function isAction(value: string): value is ReviewAction {
  return Object.hasOwn(handlers, value);
}

export async function handleAction(action: string, el: HTMLElement, event?: MouseEvent): Promise<void> {
  if (!state.snapshot) return;
  // WHY: Copying the details leaves the message they belong to on screen.
  if (action !== "player-seek" && action !== "copy-details") ui.copyRefusal = null;
  if (!isAction(action)) return;
  const handle: Handler = handlers[action];
  await handle(state, el, action, event);
}
