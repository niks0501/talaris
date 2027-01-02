import { plain, plainError, type Plain } from "./plain.ts";
import { detailsButton } from "./details.ts";
import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import { applyAppearance } from "./appearance";
import { trapModalFocus } from "./folders";
import { syncSearchScopeFolder } from "./library-search";
import { canStartPanelDrag } from "./panel-common";
import { handleAction } from "./panel-actions";
import { panelSearch } from "./panel-actions-search";
import { onPanelMoveJobToFolder } from "./panel-actions-folders";
import { observeGlassPieces } from "./panel-geometry";
import {
  applyRecordingTelemetry,
  handleIncomingAudioPaths,
  loadSelectedDetail,
  refreshInputDevices,
  refreshModels,
  render,
  saveSettingsNow,
  setSnapshot,
  shortcutKey,
} from "./panel-screen";
import { protectionUi, root, state, ui } from "./panel-state";
import { moveVoiceNote } from "./voice-notes";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

async function init(): Promise<void> {
  setSnapshot(await api.getSnapshot());
  void refreshModels();
  void refreshInputDevices();

  const stopGlassObserver = observeGlassPieces(root!);

  await api.onStateChanged((s) => {
    setSnapshot(s);
  });

  const showAskedPage = async () => {
    const page = await api.takeAskedPage();
    if (!page) return;
    ui.speechFileError = null;
    ui.tab = "set";
    ui.sub = [page];
    render();
    if (page === "models") void refreshModels();
  };
  await api.onPageAsked(() => void showAskedPage());
  await showAskedPage();

  await api.onJobChanged((jobId) => {
    if (ui.selectedJobId === jobId) {
      if (ui.sub.at(-1) === "item") {
        void loadSelectedDetail(jobId).then(() => render());
        return;
      }
      ui.selectedDetail = null;
      if (ui.sub.includes("quotes")) {
        void loadSelectedDetail(jobId).then(() => render());
      }
    }
  });

  state.recordTick = window.setInterval(() => {
    if (!state.snapshot?.recording.active) return;
    void bestEffort(
      api.getRecordingStatus().then((rec) => {
        if (!state.snapshot) return;
        const redraw = rec.problem !== state.snapshot.recording.problem || rec.active !== state.snapshot.recording.active;
        state.snapshot.recording = rec;
        if (redraw) render();
        applyRecordingTelemetry(rec);
      }),
      "The next poll replaces a missed sample unless the panel is closing.",
    );
  }, 100);

  window.addEventListener("beforeunload", () => {
    if (state.recordTick !== null) window.clearInterval(state.recordTick);
    if (state.toastTimer !== null) window.clearTimeout(state.toastTimer);
    panelSearch.cancelTimer();
    stopGlassObserver();
  });

  const webview = getCurrentWebviewWindow();
  await webview.onDragDropEvent((event) => {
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
      handleIncomingAudioPaths(event.payload.paths).catch((error) => {
        ui.problemMessage = { heading: plain("The audio did not import"), message: plainError(error) };
        render();
      });
    }
  });
  bindVoiceNoteDrag();
  bindControls(webview);
}

function bindVoiceNoteDrag(): void {
  root!.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".voice-note-row[data-note-index]");
    if (!row || row.getAttribute("draggable") !== "true") return;
    state.draggingNoteIndex = Number(row.dataset.noteIndex);
    row.classList.add("is-dragging");
  });

  root!.addEventListener("dragover", (event) => {
    if (state.draggingNoteIndex === null) return;
    const row = (event.target as HTMLElement).closest<HTMLElement>(".voice-note-row[data-note-index]");
    if (!row) return;
    event.preventDefault();
    for (const el of root!.querySelectorAll(".voice-note-row.is-drop-before")) {
      el.classList.remove("is-drop-before");
    }
    row.classList.add("is-drop-before");
  });

  root!.addEventListener("drop", (event) => {
    if (state.draggingNoteIndex === null) return;
    const row = (event.target as HTMLElement).closest<HTMLElement>(".voice-note-row[data-note-index]");
    const from = state.draggingNoteIndex;
    state.draggingNoteIndex = null;
    if (!row || !ui.voiceNotes) return;
    event.preventDefault();
    const to = Number(row.dataset.noteIndex);
    if (Number.isInteger(to)) {
      ui.voiceNotes = moveVoiceNote(ui.voiceNotes, from, to);
      render();
    }
  });

  root!.addEventListener("dragend", () => {
    state.draggingNoteIndex = null;
    for (const el of root!.querySelectorAll(".voice-note-row.is-dragging, .voice-note-row.is-drop-before")) {
      el.classList.remove("is-dragging", "is-drop-before");
    }
  });
}

function handleNamingInput(target: HTMLElement): boolean {
  if (!(target instanceof HTMLInputElement)) return false;
  if (target.dataset.field === "saved-name") {
    ui.savedNameDraft = target.value;
    const saveBtn = root.querySelector<HTMLButtonElement>('[data-action="saved-name-save"]');
    if (saveBtn) saveBtn.disabled = !target.value.trim();
    return true;
  }
  if (target.dataset.field === "panel-rename") {
    ui.panelRenameDraft = target.value;
    const saveBtn = root.querySelector<HTMLButtonElement>('[data-action="panel-rename-save"]');
    if (saveBtn) saveBtn.disabled = !target.value.trim();
    return true;
  }
  if (target.dataset.field === "voice-notes-name") {
    ui.voiceNotesNameDraft = target.value;
    return true;
  }
  if (target.id === "panel-lib-search") {
    panelSearch.schedule(target.value);
    return true;
  }
  return false;
}

function handleNamingKey(event: KeyboardEvent, target: HTMLElement): boolean {
  if (target.dataset.field === "saved-name") {
    if (event.key === "Enter") {
      event.preventDefault();
      const action = target instanceof HTMLInputElement && target.value.trim() ? "saved-name-save" : "saved-name-keep";
      root.querySelector<HTMLElement>(`[data-action="${action}"]`)?.click();
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      root.querySelector<HTMLElement>('[data-action="saved-name-keep"]')?.click();
      return true;
    }
  }
  if (target.dataset.field === "panel-rename") {
    if (event.key === "Enter") {
      event.preventDefault();
      root.querySelector<HTMLElement>('[data-action="panel-rename-save"]')?.click();
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      root.querySelector<HTMLElement>('[data-action="panel-rename-cancel"]')?.click();
      return true;
    }
  }
  if (event.key === "Enter" && target.dataset.field === "voice-notes-name") {
    event.preventDefault();
    root.querySelector<HTMLElement>('[data-action="voice-notes-make-one"]')?.click();
    return true;
  }
  if (target.id === "panel-lib-search") {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      void panelSearch.runNow();
      return true;
    }
    if (event.key === "Escape" && ui.search?.query) {
      event.preventDefault();
      panelSearch.clear();
      return true;
    }
  }
  return false;
}

function handleFolderModalInput(target: HTMLElement): boolean {
  if (!(target instanceof HTMLInputElement) || target.id !== "panel-folder-name-input" || !ui.folderModal) {
    return false;
  }
  ui.folderModal.draft = target.value;
  if (ui.folderModal.error) {
    ui.folderModal.error = null;
    root.querySelector(".folder-modal-error")?.remove();
  }
  const createBtn = root.querySelector<HTMLButtonElement>('[data-action="panel-folder-create"]');
  if (createBtn) createBtn.disabled = !target.value.trim();
  return true;
}

function handleFolderModalKey(event: KeyboardEvent, target: HTMLElement): boolean {
  if (!ui.folderModal) return false;
  const modal = root.querySelector<HTMLElement>(".folder-modal-card");
  if (modal && trapModalFocus(modal, event)) return true;
  if (event.key === "Escape") {
    event.preventDefault();
    root.querySelector<HTMLElement>('[data-action="panel-folder-cancel"]')?.click();
    return true;
  }
  if (event.key === "Enter" && target.id === "panel-folder-name-input") {
    event.preventDefault();
    root.querySelector<HTMLElement>('[data-action="panel-folder-create"]')?.click();
    return true;
  }
  return false;
}

function handlePanelFolderChange(event: Event): void {
  const target = event.target as HTMLElement;
  if (!(target instanceof HTMLSelectElement)) return;
  if (target.dataset.field === "panel-folder-filter") {
    ui.folderFilter = target.value;
    const folder =
      target.value !== "all" && target.value !== "none"
        ? ((state.snapshot?.folders ?? []).find((f) => f.id === target.value) ?? null)
        : null;
    if (ui.search) syncSearchScopeFolder(ui.search, folder);
    render();
    if (ui.search?.query.trim()) void panelSearch.runNow();
    return;
  }
  if (target.dataset.field === "panel-item-folder" && target.dataset.jobId) {
    void onPanelMoveJobToFolder(state, target.dataset.jobId, target.value || null);
  }
}

function bindControls(webview: ReturnType<typeof getCurrentWebviewWindow>): void {
  root!.addEventListener("mousedown", (event) => {
    if (
      !canStartPanelDrag(event, event.target, {
        dropping: ui.dropping,
        reorderingVoiceNotes: state.draggingNoteIndex !== null,
      })
    ) {
      return;
    }
    event.preventDefault();
    void bestEffort(webview.startDragging(), "Native movement is unavailable while the panel is closing or dragging is refused.");
  });

  root!.addEventListener("dblclick", (event) => {
    if (event.target instanceof Element && event.target.closest("[data-panel-drag='true']")) {
      event.preventDefault();
    }
  });

  root!.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (actionEl) {
      if (actionEl.dataset.action === "panel-folder-backdrop" && target !== actionEl) return;
      void handleAction(actionEl);
      return;
    }
    if (!target.closest(".panel-menu") && ui.menu) {
      ui.menu = null;
      render();
    }
  });

  root!.addEventListener("change", handlePanelFolderChange);

  window.addEventListener("input", (event) => {
    const target = event.target as HTMLElement;
    if (handleFolderModalInput(target) || handleNamingInput(target)) return;
    if (target instanceof HTMLTextAreaElement && target.dataset.field === "recovery-code") {
      protectionUi.code = target.value;
      return;
    }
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

    if (handleFolderModalKey(event, target) || handleNamingKey(event, target)) return;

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
        shortcutKey(event),
      ]
        .filter(Boolean)
        .join("+");
      const which = ui.capturingShortcut;
      const other = which === "wake" ? state.snapshot?.settings.mark_shortcut : state.snapshot?.settings.wake_shortcut;
      if (!event.ctrlKey && !event.altKey) {
        ui.shortcutError = plain("Include Ctrl or Alt in the shortcut.");
        render();
        return;
      }
      if (combo === other) {
        ui.shortcutError = plain("Another action uses that shortcut.");
        render();
        return;
      }
      ui.capturingShortcut = null;
      const patch = which === "wake" ? { wake_shortcut: combo } : { mark_shortcut: combo };
      void saveSettingsNow(patch);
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
        items[next]?.focus();
      }
      return;
    }

    if (event.key === "Enter" && target.dataset.field === "recovery-code") {
      event.preventDefault();
      root!.querySelector<HTMLElement>('[data-action="unlock-interviews"]')?.click();
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      if (ui.menu) {
        ui.menu = null;
        render();
      } else if (ui.panelRenamingJobId) {
        ui.panelRenamingJobId = null;
        ui.panelRenameDraft = "";
        render();
      } else if (ui.sub.length > 0) {
        ui.sub.pop();
        render();
      } else {
        void bestEffort(api.hidePanel(), "The panel may already be closing.");
      }
    }
  });
}

/** Without a snapshot there is no panel to draw, only the words and their details. */
function showUnopened(failure: Plain): void {
  root!.textContent = failure.plain;
  root!.insertAdjacentHTML("beforeend", detailsButton("open Talaris", failure));
  const button = root!.querySelector("button");
  button?.addEventListener("click", () => {
    void bestEffort(api.copyPrivately(button.dataset.line ?? ""), "The words stay on screen.");
  });
}

applyAppearance();
init().catch((err) => {
  ui.problemMessage = { heading: plain("Talaris did not open"), message: plainError(err) };
  if (state.snapshot) render();
  else showUnopened(plainError(err));
});
