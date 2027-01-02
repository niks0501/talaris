import { findKey, moveFind } from "./review-actions-find";
import { reviewSearch, reviewSearchKey } from "./review-actions-search";
import { closeHighlights } from "./review-actions-highlights";
import { plainError, type Plain } from "./plain.ts";
import type { Heading } from "./details.ts";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import { applyAppearance } from "./appearance";
import { clampSelectionToSameSpeaker, passageInHand, resolveCheckQuoteKey } from "./check-quotes";
import { trapModalFocus } from "./folders";
import { handleAction } from "./review-actions";
import { onReviewMoveJobToFolder } from "./review-actions-folders";
import { importReviewAudioPaths } from "./review-actions-interviews";
import { focusAskButton, openAsk, selectJob, selectJobAtWord } from "./review-interviews";
import { dropPassage, goToTurn, labelPassage, playPassage, quoteOnTurn, stopPlaybackTicker, tabOn } from "./review-listening";
import {
  acceptCurrentWordMatch,
  cantTell,
  openFixEditorForTurn,
  playCurrentWordMatch,
  quotePassage,
  refreshJob,
  refuseCurrentWordMatch,
  soundsRight,
} from "./review-quotes";
import { announceAnswers, asking, closeHelp, render, reviewGated, showError } from "./review-screen";
import { root, state, themeUndoStack, ui } from "./review-state";
import { STUDY_HIDE_FAILED, hideStudyWord, leaveStudy, refreshStudy, STUDY_READ_FAILED } from "./review-study";
import {
  applyCombineThemes,
  applyMoveThemeQuote,
  applyRenameTheme,
  findThemeQuote,
  getThemeState,
  stepDragAutoScroll,
  stopDragAutoScroll,
  updateDragHighlightDom,
  updateThemeDragTarget,
} from "./review-themes";
import { orderThemeRows } from "./theme-table";
import { isCombinableJob, moveVoiceNote } from "./voice-notes";

// WHY: Scrolling does not bubble, so it is caught on the way down.
root.addEventListener(
  "scroll",
  (ev) => {
    const scrolled = ev.target as HTMLElement;
    if (scrolled.id !== "ask-text" && !scrolled.matches?.(".ask-sheet .rev-side-body")) return;
    const box = document.getElementById("ask-text");
    if (box) asking.measure(box);
  },
  true,
);

root.addEventListener("input", (ev) => {
  const target = ev.target as HTMLInputElement | HTMLTextAreaElement;
  if (target.id === "rev-find" && ui.find) {
    ui.find.query = target.value;
    moveFind(0);
  }
  if (target.id === "rev-lib-search") {
    reviewSearch.schedule(target.value);
  }
  if (["own", "answer", "hide"].includes(target.dataset.ask ?? "")) asking.typed(target);
});

for (const change of ["focus", "online", "offline"]) {
  window.addEventListener(change, () => {
    if (ui.aiOpen) asking.resumed().catch((e) => showError("Ask AI did not update", plainError(e)));
  });
}

root.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target) return;

  const actionEl = target.closest<HTMLElement>("[data-action]");
  if (!actionEl) {
    if (ui.menu && !target.closest(".rev-menu")) {
      ui.menu = null;
      render();
    }
    return;
  }

  const action = actionEl.dataset.action;
  if (!action) return;
  if (action === "cancel-delete-backdrop" && target !== actionEl) return;
  if (action === "cancel-new-folder-backdrop" && target !== actionEl) return;
  if (action === "rev-import-cancel-backdrop" && target !== actionEl) return;
  handleAction(action, actionEl, ev).catch((e) => showError("That did not finish", plainError(e)));
});

root.addEventListener("mousedown", (ev) => {
  const wordEl = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".rev-word");
  if (wordEl && wordEl.dataset.wordIndex !== undefined) {
    state.dragAnchorWord = Number(wordEl.dataset.wordIndex);
  }
});

root.addEventListener("mouseup", (ev) => {
  if (state.dragAnchorWord === null || !ui.detail) return;
  const wordEl = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".rev-word");
  const focusWord = wordEl?.dataset.wordIndex !== undefined ? Number(wordEl.dataset.wordIndex) : null;
  const anchor = state.dragAnchorWord;
  state.dragAnchorWord = null;
  if (wordEl?.dataset.action === "toggle-hidden-word") return;
  if (focusWord === null || focusWord === anchor) return;
  const clamped = clampSelectionToSameSpeaker(ui.detail, anchor, focusWord);
  if (clamped) {
    ui.selectedWordRange = clamped;
    if (ui.study) {
      ui.study.highlightId = null;
      delete ui.hint;
    }
    const hitTurn = ui.detail.turns.find(
      (t) => clamped.first >= t.first_word && clamped.first <= t.last_word,
    );
    if (hitTurn) ui.selectedTurnIndex = hitTurn.index;
    render();
  }
});

root.addEventListener("dblclick", (ev) => {
  const wordEl = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".rev-word");
  if (!wordEl || wordEl.dataset.action === "toggle-hidden-word" || !ui.detail || !ui.detail.has_audio || !(ui.fixWordsEnabled ?? true)) return;
  const turnIdx = Number(wordEl.dataset.turnIndex);
  const wordIdx = Number(wordEl.dataset.wordIndex);
  if (!Number.isNaN(turnIdx) && !Number.isNaN(wordIdx)) {
    openFixEditorForTurn(turnIdx, wordIdx);
  }
});

root.addEventListener("input", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (target?.dataset.field === "recovery-code") {
    ui.protection!.code = (target as HTMLTextAreaElement).value;
  } else if (target?.id === "rev-fix-input") {
    ui.fixDraftText = (target as HTMLTextAreaElement).value;
  } else if (target?.id === "rev-title-rename-input") {
    ui.renameDraft = (target as HTMLInputElement).value;
    const saveBtn = root.querySelector<HTMLButtonElement>('[data-action="review-rename-save"]');
    if (saveBtn) saveBtn.disabled = !ui.renameDraft.trim();
  } else if (target?.id === "rev-folder-name-input" && ui.folderModal) {
    ui.folderModal.draft = (target as HTMLInputElement).value;
    if (ui.folderModal.error) {
      ui.folderModal.error = null;
      root.querySelector(".folder-modal-error")?.remove();
    }
    const createBtn = root.querySelector<HTMLButtonElement>('[data-action="create-new-folder"]');
    if (createBtn) createBtn.disabled = !ui.folderModal.draft.trim();
  } else if (target?.id === "rev-folder-rename-input") {
    ui.folderRenameDraft = (target as HTMLInputElement).value;
    const saveBtn = root.querySelector<HTMLButtonElement>('[data-action="folder-rename-save"]');
    if (saveBtn) saveBtn.disabled = !ui.folderRenameDraft.trim();
  } else if (target?.id === "rev-combine-name-input") {
    ui.combineNameDraft = (target as HTMLInputElement).value;
  } else if (target?.id === "rev-multi-import-name" && ui.multiImport) {
    ui.multiImport = { ...ui.multiImport, nameDraft: (target as HTMLInputElement).value };
  } else if (target?.id === "tt-rename-input") {
    getThemeState().renameDraft = (target as HTMLInputElement).value;
  } else if (target?.id === "tt-new-theme-input" && getThemeState().newThemePrompt) {
    getThemeState().newThemePrompt!.draftName = (target as HTMLInputElement).value;
  }
});

root.addEventListener("pointerdown", (ev) => {
  if (ui.view !== "themes" || ev.button !== 0) return;
  const target = ev.target as HTMLElement | null;
  if (!target) return;
  if (target.closest("button:not([data-tt-quote-handle]):not([data-tt-theme-handle]), input, textarea")) {
    return;
  }
  const themeHandle = target.closest<HTMLElement>("[data-tt-theme-handle]");
  const quoteHandle = target.closest<HTMLElement>("[data-tt-quote-handle]");
  const quoteCard = target.closest<HTMLElement>("[data-tt-quote]");
  const ts = getThemeState();

  if (themeHandle) {
    const key = themeHandle.dataset.themeKey ?? "";
    const name = themeHandle.dataset.themeName ?? "";
    if (!key) return;
    state.dragStartX = ev.clientX;
    state.dragStartY = ev.clientY;
    state.dragWasMoved = false;
    ts.drag = {
      kind: "theme",
      sourceThemeKey: key,
      sourceThemeName: name,
      movedPx: 0,
      pointerX: ev.clientX,
      pointerY: ev.clientY,
      targetThemeKey: null,
      targetNewTheme: false,
    };
    return;
  }

  const canDragQuote = quoteHandle || (quoteCard && ev.pointerType === "mouse");
  if (canDragQuote) {
    const srcEl = quoteHandle ?? quoteCard!;
    const themeKey = srcEl.dataset.themeKey ?? "";
    const jobId = srcEl.dataset.jobId ?? "";
    const highlightId = srcEl.dataset.highlightId ?? "";
    const found = findThemeQuote(themeKey, jobId, highlightId);
    if (!found) return;
    state.dragStartX = ev.clientX;
    state.dragStartY = ev.clientY;
    state.dragWasMoved = false;
    ts.drag = {
      kind: "quote",
      sourceThemeKey: themeKey,
      sourceThemeName: found.rowName,
      quote: found.quote,
      movedPx: 0,
      pointerX: ev.clientX,
      pointerY: ev.clientY,
      targetThemeKey: null,
      targetNewTheme: false,
    };
  }
});

window.addEventListener("pointermove", (ev) => {
  const ts = getThemeState();
  if (!ts.drag) return;
  const dist = Math.hypot(ev.clientX - state.dragStartX, ev.clientY - state.dragStartY);
  ts.drag.movedPx = dist;
  ts.drag.pointerX = ev.clientX;
  ts.drag.pointerY = ev.clientY;
  if (dist >= 6 && !state.dragWasMoved) {
    state.dragWasMoved = true;
    render();
    state.dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
  }
  if (!state.dragWasMoved) return;
  updateThemeDragTarget(ev.clientX, ev.clientY);
  updateDragHighlightDom();
  const ghost = root.querySelector<HTMLElement>(".tt-drag-ghost");
  if (ghost) {
    ghost.style.left = `${Math.round(ev.clientX + 14)}px`;
    ghost.style.top = `${Math.round(ev.clientY + 14)}px`;
    const rows = ts.table ? orderThemeRows(ts.table.rows, ts.frozenOrder).orderedRows : [];
    ghost.textContent =
      ts.drag.kind === "quote" && ts.drag.quote
        ? ts.drag.targetNewTheme
          ? `Move ${ts.drag.quote.speaker_code}\u2019s quote to New theme`
          : ts.drag.targetThemeKey
            ? `Move ${ts.drag.quote.speaker_code}\u2019s quote to ${rows.find((r) => r.key === ts.drag!.targetThemeKey)?.name ?? "theme"}`
            : `Moving ${ts.drag.quote.speaker_code}\u2019s quote`
        : ts.drag.targetThemeKey
          ? `Combine ${ts.drag.sourceThemeName} with ${rows.find((r) => r.key === ts.drag!.targetThemeKey)?.name ?? "theme"}`
          : `Combining ${ts.drag.sourceThemeName}`;
  }
});

window.addEventListener("pointerup", () => {
  const ts = getThemeState();
  if (!ts.drag) return;
  stopDragAutoScroll();
  const drag = ts.drag;
  ts.drag = null;
  if (!state.dragWasMoved) {
    return;
  }
  state.suppressNextThemeClick = true;
  if (drag.kind === "quote" && drag.quote) {
    if (drag.targetNewTheme) {
      ts.newThemePrompt = {
        afterThemeKey: drag.sourceThemeKey,
        sourceThemeName: drag.sourceThemeName,
        quote: drag.quote,
        mode: "move",
        draftName: "",
      };
      render();
      document.getElementById("tt-new-theme-input")?.focus();
      return;
    }
    if (drag.targetThemeKey && drag.targetThemeKey !== drag.sourceThemeKey) {
      const targetRow = ts.table?.rows.find((r) => r.key === drag.targetThemeKey);
      if (targetRow) {
        void applyMoveThemeQuote(
          drag.quote,
          drag.sourceThemeKey,
          drag.sourceThemeName,
          targetRow.name,
          "move",
        ).catch((e) => showError("The themes were not combined", plainError(e)));
        return;
      }
    }
  } else if (drag.kind === "theme" && drag.targetThemeKey && drag.targetThemeKey !== drag.sourceThemeKey) {
    const targetRow = ts.table?.rows.find((r) => r.key === drag.targetThemeKey);
    if (targetRow) {
      void applyCombineThemes(drag.sourceThemeKey, drag.sourceThemeName, targetRow.name).catch(
        (e) => showError("The themes were not combined", plainError(e)),
      );
      return;
    }
  }
  render();
});

window.addEventListener("resize", () => {
  if (ui.view === "themes") {
    getThemeState().viewportWidth = window.innerWidth || 1280;
    render();
  }
});

root.addEventListener("change", (ev) => {
  const target = ev.target as HTMLInputElement | null;
  if (!target) return;
  if (target instanceof HTMLSelectElement && target.dataset.field === "rev-row-folder" && target.dataset.jobId) {
    void onReviewMoveJobToFolder(state, target.dataset.jobId, target.value || null);
    return;
  }
  if (target.dataset.noteHighlight !== undefined && ui.detail && !ui.isPractice) {
    const hlIdx = Number(target.dataset.noteHighlight);
    void api
      .setHighlightNote(ui.detail.job_id, hlIdx, target.value.trim())
      .then((next) => {
        ui.detail = next;
        render();
      })
      .catch((e) => showError("The themes were not changed", plainError(e)));
    return;
  }
  if (target.dataset.ask !== undefined && target.type !== "text") {
    void asking.change(target).catch((e) => showError("Ask AI did not update", plainError(e)));
  }
});

function handleEditorKey(ev: KeyboardEvent, target: HTMLElement | null): boolean {
  if (reviewGated()) {
    if (ev.key === "Enter" && target?.dataset.field === "recovery-code") {
      ev.preventDefault();
      root.querySelector<HTMLElement>('[data-action="unlock-interviews"]')?.click();
    }
    return true;
  }

  if (ui.multiImport) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      if (!ui.multiImportBusy) {
        ui.multiImport = null;
        render();
      }
      return true;
    }
    const noteRow = target?.closest<HTMLElement>(".multi-import-modal .voice-note-row[data-note-index]");
    if (
      noteRow &&
      !ui.multiImport.allOrderedByName &&
      !ui.multiImportBusy &&
      ev.altKey &&
      (ev.key === "ArrowUp" || ev.key === "ArrowDown")
    ) {
      ev.preventDefault();
      const idx = Number(noteRow.dataset.noteIndex);
      const to = ev.key === "ArrowUp" ? idx - 1 : idx + 1;
      ui.multiImport = { ...ui.multiImport, notes: moveVoiceNote(ui.multiImport.notes, idx, to) };
      render();
      root.querySelector<HTMLElement>(`.multi-import-modal .voice-note-row[data-note-index="${Math.max(0, Math.min(ui.multiImport.notes.length - 1, to))}"]`)?.focus({ preventScroll: true });
      return true;
    }
    if (ev.key === "Enter" && target?.id === "rev-multi-import-name") {
      ev.preventDefault();
      if (!ui.multiImportBusy) {
        const btn = root.querySelector<HTMLElement>('[data-action="rev-import-combine"]');
        if (btn && !btn.hasAttribute("disabled")) {
          handleAction("rev-import-combine", btn).catch((e) =>
            showError("The recordings were not combined", plainError(e)),
          );
        }
      }
      return true;
    }
    return true;
  }

  if (ui.helpOpen && ui.guide && !ui.menu && !ui.deleteDialogOpen) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeHelp();
      return true;
    }
    if (!target?.matches("input, textarea")) return true;
  }

  if (ev.key !== "Escape" && target?.closest(".ask-sheet, .hl-sheet, .ask-pick")) {
    if (ev.key === "Enter" && target.id === "ask-hide") {
      ev.preventDefault();
      void asking.hide(target as HTMLInputElement);
    }
    return true;
  }

  if (ev.key === "Enter" && target?.dataset.labelTurn !== undefined && ui.detail) {
    ev.preventDefault();
    const input = target as HTMLInputElement;
    const label = input.value.trim();
    const turnIdx = Number(target.dataset.labelTurn);
    const turn = ui.detail.turns.find((t) => t.index === turnIdx);
    if (label && turn) {
      input.value = "";
      void (async () => {
        if (await labelPassage(turnIdx, label)) render();
      })().catch((e) => showError("The label was not saved", plainError(e)));
    }
    return true;
  }

  if (target?.id === "rev-fix-input") {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      const saveBtn = root.querySelector<HTMLElement>('[data-action="save-fix"]');
      if (saveBtn) handleAction("save-fix", saveBtn).catch((e) => showError("The line was not saved", plainError(e)));
      return true;
    }
    if (ev.key === " " && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      if (ui.fixTurnIndex !== null && ui.fixTurnIndex !== undefined) {
        ui.selectedTurnIndex = ui.fixTurnIndex;
        void playPassage();
      }
      return true;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      ui.fixTurnIndex = null;
      delete ui.fixDraftText;
      render();
      return true;
    }
    return true;
  }

  const button = (ev.key === "Enter" || ev.key === " ") && target?.closest("button");
  if (button && (ui.study || button.dataset.action === "open-study")) return true;
  return false;
}

function handleWordKey(ev: KeyboardEvent, target: HTMLElement | null): boolean {
  if (
    !ui.study &&
    ui.matchAsideOpen &&
    state.snapshot?.settings.word_match_mode === "hear" &&
    (ui.detail?.word_matches?.length ?? 0) > 0 &&
    !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    !ev.altKey
  ) {
    const k = ev.key.toLowerCase();
    const matches = ui.detail?.word_matches ?? [];
    const cur = matches[Math.min(Math.max(0, ui.matchIndex ?? 0), matches.length - 1)];
    if (!cur) return false;
    const heard = Boolean(ui.matchHeard?.[`${cur.entry.toLowerCase()}:${cur.first}-${cur.last}`]);
    if (k === " ") {
      ev.preventDefault();
      void playCurrentWordMatch();
      return true;
    }
    if (k === "n" && heard) {
      ev.preventDefault();
      void refuseCurrentWordMatch();
      return true;
    }
    if (k === "enter" && heard && target?.dataset.action !== "refuse-current-match" && target?.dataset.action !== "play-current-match") {
      ev.preventDefault();
      void acceptCurrentWordMatch();
      return true;
    }
  }

  if (
    (ev.key === "1" || ev.key === "2") &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    !ev.altKey &&
    !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
    ui.detail &&
    ui.selectedTurnIndex !== null
  ) {
    const choice = root.querySelectorAll<HTMLElement>(
      ".rev-pair.is-next [data-action='pick-reading'], .sl-card [data-action='pick-reading']",
    )[ev.key === "1" ? 0 : 1];
    if (choice) {
      ev.preventDefault();
      void handleAction("pick-reading", choice);
      return true;
    }
  }

  if (ev.key === "Enter" && target?.id === "rev-study-redaction") {
    ev.preventDefault();
    const input = target as HTMLInputElement;
    const val = input.value.trim();
    input.value = "";
    if (val) hideStudyWord(val).catch(() => showError("Study cues did not update", STUDY_HIDE_FAILED));
    return true;
  }

  if (ev.key === "Enter" && target?.id === "rev-speaker-code-input") {
    ev.preventDefault();
    const saveBtn = root.querySelector<HTMLElement>('[data-action="save-speaker-code"]');
    if (saveBtn) handleAction("save-speaker-code", saveBtn).catch((e) => showError("The speaker code was not saved", plainError(e)));
    return true;
  }

  if (ev.key === "Enter" && target?.id === "rev-rename-input") {
    ev.preventDefault();
    const saveBtn = root.querySelector<HTMLElement>('[data-action="rename-job"]');
    if (saveBtn) handleAction("rename-job", saveBtn).catch((e) => showError("The recording was not renamed", plainError(e)));
    return true;
  }
  if (ev.key === "Enter" && target?.id === "rev-title-rename-input") {
    ev.preventDefault();
    const saveBtn = root.querySelector<HTMLElement>('[data-action="review-rename-save"]');
    if (saveBtn) handleAction("review-rename-save", saveBtn).catch((e) => showError("The recording was not renamed", plainError(e)));
    return true;
  }
  if (ev.key === "Enter" && target?.id === "rev-combine-name-input") {
    ev.preventDefault();
    const btn = root.querySelector<HTMLElement>('[data-action="combine-selected"]');
    if (btn && !btn.hasAttribute("disabled")) handleAction("combine-selected", btn).catch((e) => showError("The recordings were not combined", plainError(e)));
    return true;
  }
  return false;
}

function handleOverlayKey(ev: KeyboardEvent, target: HTMLElement | null): boolean {
  if (ev.key === "Escape") {
    if (ui.view === "detail") state.tabReleased = true;
    if (ui.view === "themes") {
      const ts = getThemeState();
      if (ts.drag) {
        stopDragAutoScroll();
        ts.drag = null;
        state.dragWasMoved = false;
        render();
        return true;
      }
      if (ts.newThemePrompt) {
        ts.newThemePrompt = null;
        render();
        return true;
      }
      if (ts.renamingThemeKey) {
        ts.renamingThemeKey = null;
        render();
        return true;
      }
    }
    if (ui.multiImport) {
      if (!ui.multiImportBusy) {
        ui.multiImport = null;
        render();
      }
      return true;
    }
    if (ui.deleteDialogOpen) {
      ui.deleteDialogOpen = false;
      render();
      return true;
    }
    if (ui.selectMode && ui.view === "list") {
      ui.selectMode = false;
      ui.selectedJobIds = [];
      ui.combineNameDraft = "";
      render();
      return true;
    }
    if (ui.renamingJobId) {
      ui.renamingJobId = null;
      ui.renameDraft = "";
      ui.focusTitleRename = false;
      render();
      root.querySelector<HTMLElement>('[data-action="review-rename-start"]')?.focus({ preventScroll: true });
      return true;
    }
    if (ui.menu) {
      ui.menu = null;
      render();
      return true;
    }
    if (ui.themeTable?.proofPackOpen) {
      ui.themeTable.proofPackOpen = false;
      render();
      return true;
    }
    if (ui.chapterNote) {
      ui.chapterNote = null;
      render();
      return true;
    }
    if (ui.aiOpen) {
      ui.aiOpen = false;
      render();
      focusAskButton();
      return true;
    }
    if (ui.helpOpen) {
      ui.helpOpen = false;
      render();
      return true;
    }
    if (ui.picks?.open) {
      closeHighlights();
      return true;
    }
    if (ui.copyingJobId) {
      ui.copyingJobId = null;
      render();
      return true;
    }
    if (ui.hidingTurn != null && ui.hidingTurn === ui.selectedTurnIndex) {
      ui.hidingTurn = null;
      render();
      root.querySelector<HTMLElement>('[data-action="toggle-hiding"]')?.focus();
      return true;
    }
    if (ui.study) {
      leaveStudy().catch((e) => showError("Study did not close", plainError(e)));
      return true;
    }
    if (ui.selectedTurnIndex !== null) {
      if (ui.playingTurn != null) {
        dropPassage();
        if (!ui.isPractice) void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
      }
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      delete ui.hint;
      state.tabReleased = true;
      render();
      (document.activeElement as HTMLElement | null)?.blur();
      return true;
    }
    if (ui.isListening) {
      stopPlaybackTicker();
      void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
      render();
      return true;
    }
  }

  if (ui.view === "themes") {
    if (ev.key === "Enter" && target?.id === "tt-rename-input") {
      ev.preventDefault();
      const input = target as HTMLInputElement;
      const oldKey = input.dataset.ttRenameKey ?? "";
      const oldName = input.dataset.ttRenameOld ?? "";
      void applyRenameTheme(oldKey, oldName, input.value).catch((e) => showError("The theme was not renamed", plainError(e)));
      return true;
    }
    if (ev.key === "Enter" && target?.id === "tt-new-theme-input") {
      ev.preventDefault();
      const btn = root.querySelector<HTMLElement>('[data-action="tt-confirm-new-theme"]');
      if (btn) void handleAction("tt-confirm-new-theme", btn).catch((e) => showError("The theme was not added", plainError(e)));
      return true;
    }
    const inInput = /^(INPUT|TEXTAREA)$/.test(target?.tagName ?? "");
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z" && !inInput) {
      const top = themeUndoStack.pop();
      if (top) {
        ev.preventDefault();
        void top.undo().catch((e) => showError("Undo did not finish", plainError(e)));
        return true;
      }
    }
  }
  return false;
}

document.addEventListener("keydown", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (ui.folderModal) {
    const modal = root.querySelector<HTMLElement>(".folder-modal-card");
    if (modal && trapModalFocus(modal, ev)) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      root.querySelector<HTMLElement>('[data-action="cancel-new-folder"]')?.click();
      return;
    }
    if (ev.key === "Enter" && target?.id === "rev-folder-name-input") {
      ev.preventDefault();
      root.querySelector<HTMLElement>('[data-action="create-new-folder"]')?.click();
      return;
    }
    return;
  }
  if (target?.id === "rev-folder-rename-input") {
    if (ev.key === "Enter") {
      ev.preventDefault();
      root.querySelector<HTMLElement>('[data-action="folder-rename-save"]')?.click();
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      root.querySelector<HTMLElement>('[data-action="folder-rename-cancel"]')?.click();
      return;
    }
    return;
  }
  if (!reviewGated() && reviewSearchKey(ev, target)) return;
  if (!reviewGated() && findKey(ev, target)) return;
  if (handleEditorKey(ev, target) || handleWordKey(ev, target) || handleOverlayKey(ev, target)) return;

  const onPreview = Boolean(ui.study && ui.study.mode !== "list");
  if (ui.view === "detail" && ui.detail && ui.detail.has_raw_transcript && !onPreview && !ui.menu && !ui.deleteDialogOpen && !ui.multiImport && !ui.whoOpen) {
    const inInput = /^(INPUT|TEXTAREA)$/.test(target?.tagName ?? "");
    const activeTurnIdx = ui.selectedTurnIndex;
    const activeTurn = activeTurnIdx !== null ? ui.detail.turns.find((t) => t.index === activeTurnIdx) : undefined;
    const activeHl = activeTurn ? quoteOnTurn(activeTurn.index) : null;
    const own = ["play-passage", "sounds-right", "select-turn"];
    const action = target?.closest<HTMLElement>("[data-action]")?.dataset.action;
    const onButton = target?.tagName === "BUTTON" && !own.includes(action ?? "");
    if ((ev.key === "Enter" || ev.key === " ") && onButton) return;
    if (ev.key === "Enter" && action === "select-turn" && Number(target?.dataset.turnIndex) !== activeTurnIdx) {
      ev.preventDefault();
      target!.click();
      return;
    }
    const onText = target === document.body || own.includes(action ?? "");
    const keyAction = resolveCheckQuoteKey(ev.key, {
      ctrlOrMeta: ev.ctrlKey || ev.metaKey,
      shiftKey: ev.shiftKey,
      inInput,
      isFixInput: target?.id === "rev-fix-input",
      fixWordsEnabled: ui.fixWordsEnabled ?? true,
      hasNext: onText && !state.tabReleased && (ui.detail.queue?.length ?? 0) > 0,
      isLocked: Boolean(activeHl?.checked),
      hasAudio: ui.detail.has_audio,
    });
    if (keyAction.type === "undo" && state.undoAction) {
      ev.preventDefault();
      void state.undoAction().catch((e) => showError("Undo did not finish", plainError(e)));
      return;
    }
    if (keyAction.type === "next") {
      ev.preventDefault();
      void tabOn().catch((e) => showError("The next passage did not open", plainError(e)));
      return;
    }
    if (keyAction.type === "sounds_right") {
      ev.preventDefault();
      if (!ev.repeat) void soundsRight().catch((e) => showError("The check was not saved", plainError(e)));
      return;
    }
    if (activeTurn && activeTurnIdx !== null) {
      if (keyAction.type === "replay") {
        ev.preventDefault();
        void playPassage();
        return;
      }
      if (keyAction.type === "quote") {
        ev.preventDefault();
        state.tabReleased = false;
        if (!ev.repeat) void quotePassage().catch((e) => showError("The quote was not saved", plainError(e)));
        return;
      }
      if (keyAction.type === "cant_tell") {
        ev.preventDefault();
        void cantTell();
        return;
      }
      if (keyAction.type === "fix") {
        ev.preventDefault();
        openFixEditorForTurn(activeTurnIdx);
        return;
      }
      if (keyAction.type === "label") {
        ev.preventDefault();
        document.getElementById(`rev-label-input-${activeTurnIdx}`)?.focus();
        return;
      }
      if (keyAction.type === "note" && activeHl) {
        ev.preventDefault();
        document.getElementById(`rev-note-input-${activeHl.index}`)?.focus();
        return;
      }
      if (keyAction.type === "extend_end") {
        ev.preventDefault();
        const base = passageInHand(ui.detail, activeTurnIdx, ui.selectedWordRange)!;
        const baseFirst = base.first;
        const baseLast = base.last;
        const nextLast = Math.max(baseFirst, Math.min(activeTurn.last_word, baseLast + keyAction.delta));
        ui.selectedWordRange = { first: baseFirst, last: nextLast };
        render();
        return;
      }
      if (keyAction.type === "move_turn") {
        const nextIdx = activeTurnIdx + keyAction.delta;
        if (ui.detail.turns.some((t) => t.index === nextIdx)) {
          ev.preventDefault();
          void goToTurn(nextIdx).catch((e) => showError("The passage did not open", plainError(e)));
          return;
        }
      }
    }
  }

  if ((ev.key === "ArrowDown" || ev.key === "ArrowUp") && ui.menu) {
    const items = [...root.querySelectorAll<HTMLElement>('.rev-menu [role="menuitem"]')];
    if (items.length === 0) return;
    ev.preventDefault();
    const idx = items.indexOf(document.activeElement as HTMLElement);
    const nextIdx =
      ev.key === "ArrowDown"
        ? (idx + 1) % items.length
        : (idx - 1 + items.length) % items.length;
    items[nextIdx]?.focus();
  }
});

async function init(): Promise<void> {
  state.snapshot = await api.getSnapshot();
  await api.onStateChanged((next) => {
    const before = state.snapshot;
    state.snapshot = next;
    announceAnswers(before, next);
    if (ui.selectedJobIds?.length) {
      const combinable = new Set(next.jobs.filter((j) => isCombinableJob(j)).map((j) => j.job_id));
      ui.selectedJobIds = ui.selectedJobIds.filter((id) => combinable.has(id));
    }
    if (ui.selectMode && next.jobs.length < 2) {
      ui.selectMode = false;
      ui.selectedJobIds = [];
      ui.combineNameDraft = "";
    }
    if (ui.detail && !ui.isPractice) {
      const updated = next.jobs.find((j) => j.job_id === ui.detail!.job_id);
      if (!updated) {
        ui.detail = null;
        ui.selectedJobId = null;
        ui.view = "list";
        ui.aiOpen = false;
        stopPlaybackTicker();
      } else if (updated.has_raw_transcript && !ui.detail.has_raw_transcript) {
        if (ui.study?.mode === "times") {
          ui.study.textReady = true;
          render();
          return;
        }
        selectJob(updated.job_id).catch((e) => showError("This interview did not open", plainError(e)));
        return;
      }
    }
    render();
  });
  const own = getCurrentWebview().label;
  await api.onJobChanged((jobId, by) => {
    const current = () => ui.detail?.job_id === jobId && state.deletingJobId !== jobId;
    if (!current()) return;
    const report = (heading: Heading, message: Plain) => {
      if (current()) showError(heading, message);
    };
    if (by?.window !== own) refreshJob(jobId).catch((e) => report("This interview did not update", plainError(e)));
    if (ui.detail?.has_raw_transcript && !ui.study) return;
    refreshStudy()
      .then(render)
      .catch(() => report("Study cues did not open", STUDY_READ_FAILED));
  });
  await api.onSelectJob((jobId) => {
    selectJob(jobId).catch((e) => showError("This interview did not open", plainError(e)));
  });
  await api.onOpenWord((jobId, firstWord) => {
    selectJobAtWord(jobId, firstWord).catch((e) => showError("This interview did not open", plainError(e)));
  });
  await api.onAskChanged((jobId) => {
    asking.changed(jobId).catch((e) => showError("Ask AI did not update", plainError(e)));
  });
  await api.onOpenAsk((jobId) => {
    openAsk(jobId).catch((e) => showError("Ask AI did not open", plainError(e)));
  });

  await getCurrentWebview().onDragDropEvent((event) => {
    if (reviewGated()) return;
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
      importReviewAudioPaths(state, event.payload.paths).catch((e) =>
        showError("The audio did not import", plainError(e)),
      );
    }
  });

  const params = new URLSearchParams(window.location.search);
  const initialJob = params.get("job");
  const initialWordRaw = params.get("word");
  if (initialJob) {
    const initialWord = initialWordRaw !== null ? Number(initialWordRaw) : NaN;
    if (params.has("ask")) await openAsk(initialJob);
    else if (Number.isInteger(initialWord) && initialWord >= 0) await selectJobAtWord(initialJob, initialWord);
    else await selectJob(initialJob);
  }
  state.reviewArrived = true;
  render();
}

root.addEventListener("dragstart", (ev) => {
  if (!ui.multiImport || ui.multiImportBusy) return;
  const row = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".multi-import-modal .voice-note-row[data-note-index]");
  if (!row || row.getAttribute("draggable") !== "true") return;
  state.draggingNoteIndex = Number(row.dataset.noteIndex);
  row.classList.add("is-dragging");
});

root.addEventListener("dragover", (ev) => {
  if (state.draggingNoteIndex === null || !ui.multiImport) return;
  const row = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".multi-import-modal .voice-note-row[data-note-index]");
  if (!row) return;
  ev.preventDefault();
  for (const el of root.querySelectorAll(".multi-import-modal .voice-note-row.is-drop-before")) {
    el.classList.remove("is-drop-before");
  }
  row.classList.add("is-drop-before");
});

root.addEventListener("drop", (ev) => {
  if (state.draggingNoteIndex === null || !ui.multiImport) return;
  const row = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".multi-import-modal .voice-note-row[data-note-index]");
  const from = state.draggingNoteIndex;
  state.draggingNoteIndex = null;
  if (!row || ui.multiImportBusy) return;
  ev.preventDefault();
  const to = Number(row.dataset.noteIndex);
  if (Number.isInteger(to)) {
    ui.multiImport = { ...ui.multiImport, notes: moveVoiceNote(ui.multiImport.notes, from, to) };
    render();
  }
});

root.addEventListener("dragend", () => {
  state.draggingNoteIndex = null;
  for (const el of root.querySelectorAll(".multi-import-modal .voice-note-row.is-dragging, .multi-import-modal .voice-note-row.is-drop-before")) {
    el.classList.remove("is-dragging", "is-drop-before");
  }
});

applyAppearance();
init().catch((e) => showError("Review did not open", plainError(e)));
