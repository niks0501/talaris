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
  onStartRecordFromReview,
  onToggleMarkedOnly,
  onTranscribeJob,
} from "./review-actions-interviews";
import {
  onCheckSpots,
  onFindAudio,
  onNextPassage,
  onPlayPassage,
  onPlayTurn,
  onPlayerToggle,
  onReplayBoundary,
  onReplayMark,
  onSelectTurn,
  onToggleFix,
} from "./review-actions-listening";
import {
  onAsk,
  onDismissGuideHint,
  onGuide,
  onMenuFmt,
  onMenuMore,
  onMenuSpeaker,
  onShowAnswered,
  onToastUndo,
  onToggleAi,
  onToggleHelp,
} from "./review-actions-menus";
import {
  onAddLabel,
  onCantTell,
  onCantTellSelection,
  onCopyQuote,
  onFocusLabel,
  onJumpPin,
  onQuotePassage,
  onRemoveHighlight,
  onRemoveLabel,
  onShowFinish,
  onSoundsRight,
  onToggleHiddenWord,
  onToggleHiding,
  onToggleHighlight,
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
import { render, showError, showToast } from "./review-screen";
import { state, ui } from "./review-state";

export async function handleAction(action: string, el: HTMLElement): Promise<void> {
  if (!state.snapshot) return;
  // It answers the last Copy; whatever is pressed next may make it untrue.
  ui.copyRefusal = null;

  const protectionHandled = await handleProtectionAction(action, ui.protection!, {
    render,
    toast: (message) => showToast({ message, iconName: "circle-check" }),
    fail: showError,
  });
  if (protectionHandled) return;

  if (action === "open-theme-table") return onOpenThemeTable();
  if (action === "open-chapter-note") return onOpenChapterNote(state);
  if (action === "close-chapter-note") return onCloseChapterNote(state);
  if (action === "copy-chapter-note") return onCopyChapterNote(state);
  if (action === "tt-menu-save") return onTtMenuSave(state, el);
  if (action === "tt-save-word") return onTtSaveWord(state);
  if (action === "tt-save-csv") return onTtSaveCsv(state);
  if (action === "tt-open-proof-pack") return onTtOpenProofPack(state);
  if (action === "tt-close-proof-pack") return onTtCloseProofPack();
  if (action === "tt-save-pack") return onTtSavePack();
  if (action === "tt-save-retry") return onTtSaveRetry();
  if (action === "tt-save-copy") return onTtSaveCopy();
  if (action === "tt-save-error-dismiss") return onTtSaveErrorDismiss();
  if (action === "tt-open-saved-folder") return onTtOpenSavedFolder(state);
  if (action === "tt-view-mode") return onTtViewMode(state, el);
  if (action === "tt-words-mode") return onTtWordsMode(state, el);
  if (action === "tt-sort-most-people") return onTtSortMostPeople();
  if (action === "tt-next-quote") return onTtNextQuote(state, el);
  if (action === "tt-play-quote") return onTtPlayQuote(state, el);
  if (action === "tt-quote-handle" || action === "tt-quote-menu") return onTtQuoteHandle(state, el, action);
  if (action === "tt-theme-handle") return onTtThemeHandle(state, el);
  if (action === "tt-open-move-list" && ui.menu?.type === "tt-quote") return onTtOpenMoveList(state);
  if (action === "tt-open-also-list" && ui.menu?.type === "tt-quote") return onTtOpenAlsoList(state);
  if (action === "tt-move-quote-to" && ui.menu?.type === "tt-quote") return onTtMoveQuoteTo(state, el);
  if (action === "tt-also-put-in" && ui.menu?.type === "tt-quote") return onTtAlsoPutIn(state, el);
  if (action === "tt-take-out" && ui.menu?.type === "tt-quote") return onTtTakeOut(state);
  if (action === "tt-new-theme-from-menu" && ui.menu?.type === "tt-quote") return onTtNewThemeFromMenu(state, el);
  if (action === "tt-confirm-new-theme") return onTtConfirmNewTheme();
  if (action === "tt-cancel-new-theme") return onTtCancelNewTheme();
  if (action === "tt-combine-with" && ui.menu?.type === "tt-theme") return onTtCombineWith(state, el);
  if (action === "tt-start-rename" || action === "tt-start-rename-menu") return onTtStartRename(state, el);
  if (action === "tt-open-in-interview" && ui.menu?.type === "tt-quote") return onTtOpenInInterview(state, el);
  if (action === "tt-go-left-out") return onTtGoLeftOut();
  if (action === "toggle-help" || action === "guide-close") return onToggleHelp(state);
  if (action === "dismiss-guide-hint") return onDismissGuideHint(state);
  if (action.startsWith("guide-") && ui.guide) return onGuide(state, el, action);
  if (action === "toggle-match-aside") return onToggleMatchAside(state);
  if (action === "play-specific-match") return onPlaySpecificMatch(state, el);
  if (action === "play-current-match") return onPlayCurrentMatch();
  if (action === "accept-current-match") return onAcceptCurrentMatch();
  if (action === "refuse-current-match") return onRefuseCurrentMatch();
  if (action === "undo-word-match") return onUndoWordMatch(state, el);
  if (action === "open-practice") return onOpenPractice(state);
  if (action === "open-notes-folder") return onOpenNotesFolder();
  if (action === "reset-tips") return onResetTips(state);
  if (action === "start-record-from-review") return onStartRecordFromReview(state);
  if (action === "import-audio-review") return onImportAudioReview(state);
  if (action === "open-study" || action.startsWith("study-")) return onStudy(state, el, action);
  if (action === "go-list") return onGoList(state);
  if (action === "open-job") return onOpenJob(state, el);
  if (action === "continue-job") return onContinueJob(state, el);
  if (action === "next-passage") return onNextPassage();
  if (action === "check-spots") return onCheckSpots(state);
  if (action === "play-passage") return onPlayPassage();
  if (action === "sounds-right") return onSoundsRight();
  if (action === "quote-passage") return onQuotePassage();
  if (action === "cant-tell") return onCantTell(state, el);
  if (action === "cant-tell-selection") return onCantTellSelection(state, el);
  if (action === "jump-pin") return onJumpPin(state, el);
  if (action === "show-finish") return onShowFinish();
  if (action === "open-who") return onOpenWho(state);
  if (action === "close-who") return onCloseWho(state);
  if (action === "swap-voices") return onSwapVoices(state);
  if (action === "play-voice-sample") return onPlayVoiceSample(state, el);
  if (action === "save-who") return onSaveWho(state);
  if (action === "find-audio") return onFindAudio(state);
  if (action === "open-fix-words") return onOpenFixWords(state, el);
  if (action === "cancel-fix") return onCancelFix(state);
  if (action === "save-fix") return onSaveFix(state, el);
  if (action === "add-my-word") return onAddMyWord(state);
  if (action === "pick-reading") return onPickReading(state, el);
  if (action === "undo-fix") return onUndoFix(state, el);
  if (action === "unlock-highlight") return onUnlockHighlight(state, el);
  if (action === "focus-label") return onFocusLabel(state, el);
  if (action === "add-label") return onAddLabel(state, el);
  if (action === "remove-label") return onRemoveLabel(state, el);
  if (action === "menu-fmt") return onMenuFmt(state, el);
  if (action === "menu-more") return onMenuMore(state, el);
  if (action === "menu-speaker") return onMenuSpeaker(state, el);
  if (action === "export-primary") return onExportPrimary(state);
  if (action === "export-format") return onExportFormat(state, el);
  if (action === "pick-notes-folder") return onPickNotesFolder(state);
  if (action === "open-web-page") return onOpenWebPage(state, el);
  if (action === "open-folder") return onOpenFolder(state);
  if (action === "export-portable") return onExportPortable(state);
  if (action === "close-copy-sheet") return onCloseCopySheet(state);
  if (action === "copy-choose-folder") return onCopyChooseFolder(state);
  if (action === "toggle-marked-only") return onToggleMarkedOnly(state);
  if (action === "open-speech-page") return onOpenSpeechPage(state, el);
  if (action === "transcribe-job") return onTranscribeJob(state);
  if (action === "open-delete") return onOpenDelete(state);
  if (action === "cancel-delete" || action === "cancel-delete-backdrop") return onCancelDelete(state);
  if (action === "confirm-delete") return onConfirmDelete(state);
  if (action === "select-turn") return onSelectTurn(state, el);
  if (action === "toggle-fix") return onToggleFix(state);
  if (action === "rename-job") return onRenameJob(state);
  if (action === "toggle-hiding") return onToggleHiding(state, el);
  if (action === "toggle-hidden-word") return onToggleHiddenWord(state, el);
  if (action === "remove-highlight") return onRemoveHighlight(state, el);
  if (action === "play-turn" || action === "play-start") return onPlayTurn(state, el, action);
  if (action === "replay-mark") return onReplayMark(state, el);
  if (action === "replay-boundary") return onReplayBoundary(state, el);
  if (action === "player-toggle") return onPlayerToggle(state);
  if (action === "move-word-next" || action === "move-word-prev") return onMoveWordNext(state, el, action);
  if (action === "toggle-highlight") return onToggleHighlight(state, el);
  if (action === "copy-quote") return onCopyQuote(state, el);
  if (action === "assign-speaker") return onAssignSpeaker(state, el);
  if (action === "save-speaker-code") return onSaveSpeakerCode(state, el);
  if (action === "toggle-ai") return onToggleAi(state);
  if (action === "show-answered") return onShowAnswered(state);
  if (action.startsWith("ask-")) return onAsk(state, el, action);
  if (action === "toast-undo") return onToastUndo(state);
}
