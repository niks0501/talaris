import { plain, plainError } from "./plain.ts";
import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import { TIP_IDS, withTipSeen } from "./practice";
import { stopPlaybackTicker } from "./review-listening";
import { clearToast, render, showError, showToast } from "./review-screen";
import { root, state, themeUndoStack, ui } from "./review-state";
import { autoScrollDelta, insertThemeKeyAfter, themeKeyOf } from "./theme-table";
import { createInitialThemeTableUiState, type ThemeTableUiState } from "./theme-table-view";
import { type ThemeQuoteDto, type ThemeUndoEntryDto } from "./types";

export function getThemeState(): ThemeTableUiState {
  if (!ui.themeTable) {
    ui.themeTable = createInitialThemeTableUiState(window.innerWidth || 1280);
  }
  return ui.themeTable;
}

export function stopThemeQuotePlayback(): void {
  if (state.themePlayTimer !== null) {
    window.clearTimeout(state.themePlayTimer);
    state.themePlayTimer = null;
  }
  const ts = getThemeState();
  if (ts.playingKey !== null) {
    ts.playingKey = null;
    void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
  }
}

export function stopDragAutoScroll(): void {
  if (state.dragScrollRaf !== null) {
    window.cancelAnimationFrame(state.dragScrollRaf);
    state.dragScrollRaf = null;
  }
}

export function stepDragAutoScroll(): void {
  const ts = getThemeState();
  if (!ts.drag) {
    stopDragAutoScroll();
    return;
  }
  const scrollEl = root.querySelector<HTMLElement>(".rev-scroll");
  if (scrollEl) {
    const rect = scrollEl.getBoundingClientRect();
    const delta = autoScrollDelta(ts.drag.pointerY, rect.top, rect.bottom, ts.drag.movedPx);
    if (delta !== 0) {
      scrollEl.scrollTop += delta;
      updateThemeDragTarget(ts.drag.pointerX, ts.drag.pointerY);
    }
  }
  state.dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
}

export function updateThemeDragTarget(clientX: number, clientY: number): void {
  const ts = getThemeState();
  if (!ts.drag) return;
  const el = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
  const newZone = el?.closest<HTMLElement>("[data-tt-new-theme-drop]");
  if (ts.drag.kind === "quote" && newZone) {
    ts.drag.targetNewTheme = true;
    ts.drag.targetThemeKey = null;
    return;
  }
  ts.drag.targetNewTheme = false;
  const rowEl = el?.closest<HTMLElement>("[data-tt-row-key]");
  const rowKey = rowEl?.dataset.ttRowKey ?? null;
  ts.drag.targetThemeKey = rowKey && rowKey !== ts.drag.sourceThemeKey ? rowKey : null;
}

export function updateDragHighlightDom(): void {
  const ts = getThemeState();
  const drag = ts.drag;
  root.querySelectorAll<HTMLElement>("[data-tt-row-key]").forEach((row) => {
    const rKey = row.dataset.ttRowKey ?? "";
    const isDropTheme = Boolean(
      drag && drag.kind === "theme" && drag.targetThemeKey === rKey && rKey !== drag.sourceThemeKey,
    );
    row.classList.toggle("is-drop-theme", isDropTheme);
  });
  root.querySelectorAll<HTMLElement>("[data-tt-cell-row]").forEach((cell) => {
    const rKey = cell.dataset.ttCellRow ?? "";
    const person = cell.dataset.ttCellPerson ?? "";
    const isDropCell = Boolean(
      drag &&
        drag.kind === "quote" &&
        drag.quote?.speaker_code === person &&
        drag.targetThemeKey === rKey &&
        rKey !== drag.sourceThemeKey,
    );
    cell.classList.toggle("is-drop-cell", isDropCell);
  });
  const newZone = root.querySelector<HTMLElement>("[data-tt-new-theme-drop]");
  if (newZone) {
    newZone.classList.toggle("is-drop-active", Boolean(drag?.targetNewTheme));
  }
}

async function markTipSeen(tipId: string): Promise<void> {
  if (!state.snapshot) return;
  if ((state.snapshot.settings.tips_seen ?? []).includes(tipId)) return;
  await bestEffort(
    api.saveSettings(withTipSeen(state.snapshot.settings, tipId)).then((next) => {
      state.snapshot = next;
    }),
    "A missed hint preference only repeats the hint.",
  );
}

export async function openThemeTableView(): Promise<void> {
  stopPlaybackTicker();
  stopThemeQuotePlayback();
  ui.menu = null;
  ui.aiOpen = false;
  ui.helpOpen = false;
  ui.whoOpen = false;
  ui.view = "themes";
  const ts = getThemeState();
  ts.loading = true;
  ts.frozenOrder = null;
  ts.renamingThemeKey = null;
  ts.newThemePrompt = null;
  ts.drag = null;
  ts.proofPackOpen = false;
  ts.saveError = null;
  ts.viewportWidth = window.innerWidth || 1280;
  render();
  try {
    const table = await api.getThemeTable();
    ts.table = table;
    ts.frozenOrder = table.rows.map((r) => r.key);
  } catch (e) {
    showError("The theme table did not open", plainError(e));
  } finally {
    ts.loading = false;
    render();
  }
}

export async function runThemeSave(
  format: "docx" | "csv" | "pack",
  destPath: string,
  wordsMode: "spoken" | "trimmed",
  saveAsCopy: boolean,
): Promise<void> {
  const ts = getThemeState();
  ts.saveBusy = true;
  render();
  try {
    const result =
      format === "docx"
        ? await api.exportThemeTableDocx(destPath, wordsMode, saveAsCopy)
        : format === "csv"
          ? await api.exportThemeTableCsv(destPath, wordsMode, saveAsCopy)
          : await api.exportDefenseProofPack(destPath, wordsMode, saveAsCopy);
    if (result.ok) {
      ts.saveError = null;
      ts.proofPackOpen = false;
      state.lastSavedFolderPath = result.folder_path;
      const message =
        format === "docx"
          ? `Saved in the ${result.folder_name} folder`
          : `${result.file_name} is saved in the ${result.folder_name} folder`;
      showToast({
        message,
        iconName: "folder",
        actionLabel: "Open folder",
        actionId: "tt-open-saved-folder",
      });
    } else {
      ts.proofPackOpen = false;
      ts.saveError = {
        kind: result.error_kind ?? "other",
        format,
        destPath,
        wordsMode,
        fileName: result.file_name,
        message: result.error_message ?? plain("Could not save the file. Nothing in Talaris changed."),
      };
    }
  } catch (e) {
    ts.saveError = {
      kind: "other",
      format,
      destPath,
      wordsMode,
      fileName: format === "docx" ? "Theme table.docx" : format === "csv" ? "Theme table.csv" : "Defense proof pack",
      message: plainError(e),
    };
  } finally {
    ts.saveBusy = false;
    render();
  }
}

export function findThemeQuote(
  themeKey: string,
  jobId: string,
  highlightId: string,
): { rowName: string; quote: ThemeQuoteDto } | null {
  const ts = getThemeState();
  const row = ts.table?.rows.find((r) => r.key === themeKey);
  if (!row) return null;
  const quote = row.quotes.find((q) => q.job_id === jobId && q.highlight_id === highlightId);
  if (!quote) return null;
  return { rowName: row.name, quote };
}

function restoreFocusToQuote(themeKey: string, jobId: string, highlightId: string): void {
  const target = root.querySelector<HTMLElement>(
    `[data-tt-quote="true"][data-theme-key="${CSS.escape(themeKey)}"][data-job-id="${CSS.escape(jobId)}"][data-highlight-id="${CSS.escape(highlightId)}"]`,
  );
  target?.focus({ preventScroll: true });
}

function pushThemeUndo(
  entries: ThemeUndoEntryDto[],
  prevFrozenOrder: string[],
  label: string,
  afterMessage?: string,
): void {
  const undoFn = async () => {
    const nextTable = await api.restoreThemeLabels(entries);
    const ts = getThemeState();
    ts.table = nextTable;
    ts.frozenOrder = prevFrozenOrder;
    clearToast();
    showToast({ message: `Undid: ${label}.`, iconName: "rotate-ccw" });
  };
  themeUndoStack.push({ undo: undoFn });
  showToast(
    {
      message: afterMessage ?? label,
      iconName: "circle-check",
      actionLabel: "Undo",
      actionId: "toast-undo",
    },
    async () => {
      const top = themeUndoStack.pop();
      if (top) await top.undo();
    },
  );
}

export async function applyMoveThemeQuote(
  quote: ThemeQuoteDto,
  sourceThemeKey: string,
  sourceThemeName: string,
  targetThemeName: string | null,
  mode: "move" | "also" | "remove",
  insertAfterKey?: string | null,
): Promise<void> {
  const ts = getThemeState();
  const prevFrozen = ts.frozenOrder ? [...ts.frozenOrder] : (ts.table?.rows.map((r) => r.key) ?? []);
  const from = mode === "also" ? null : sourceThemeName;
  const to = mode === "remove" ? null : targetThemeName;
  const res = await api.moveThemeQuote(
    quote.job_id,
    quote.highlight_index,
    quote.highlight_id,
    from,
    to,
  );
  await markTipSeen(TIP_IDS.themeMoveQuote);
  const targetKey = res.canonical_name ? themeKeyOf(res.canonical_name) : null;
  ts.table = res.table;
  if (insertAfterKey && targetKey && !prevFrozen.includes(targetKey)) {
    ts.frozenOrder = insertThemeKeyAfter(prevFrozen, insertAfterKey, targetKey);
  } else {
    ts.frozenOrder = prevFrozen;
  }

  let message: string;
  const sourceStillExists = res.table.rows.some((r) => r.key === sourceThemeKey);
  if (mode === "remove") {
    message = `Took ${quote.speaker_code}\u2019s quote out of ${sourceThemeName}.`;
  } else if (mode === "also") {
    message = `Also put ${quote.speaker_code}\u2019s quote in ${res.canonical_name}.`;
  } else {
    message = `Moved ${quote.speaker_code}\u2019s quote to ${res.canonical_name}.`;
  }
  if (mode !== "also" && !sourceStillExists) {
    message += ` ${sourceThemeName} left the table.`;
  }
  if (targetKey && mode !== "remove") {
    const newRow = res.table.rows.find((r) => r.key === targetKey);
    const cellCount =
      newRow?.quotes.filter((q) => q.speaker_code === quote.speaker_code).length ?? 0;
    if (cellCount > 1) {
      ts.overviewChoice[`${targetKey}::${quote.speaker_code}`] = `${quote.job_id}:${quote.highlight_id}`;
      if (ts.viewMode === "overview") {
        message += " Detailed shows all their quotes.";
      }
    }
  }
  pushThemeUndo(res.undo, prevFrozen, message, message);
  if (targetKey && mode !== "remove") {
    restoreFocusToQuote(targetKey, quote.job_id, quote.highlight_id);
  }
}

export async function applyCombineThemes(sourceKey: string, sourceName: string, targetName: string): Promise<void> {
  const ts = getThemeState();
  const prevFrozen = ts.frozenOrder ? [...ts.frozenOrder] : (ts.table?.rows.map((r) => r.key) ?? []);
  const res = await api.combineThemeRows(sourceName, targetName);
  await markTipSeen(TIP_IDS.themeCombine);
  ts.table = res.table;
  ts.frozenOrder = prevFrozen.filter((k) => k !== sourceKey);
  const msg = `Combined ${sourceName} with ${res.canonical_name}.`;
  pushThemeUndo(res.undo, prevFrozen, msg, msg);
}

export async function applyRenameTheme(oldKey: string, oldName: string, newName: string): Promise<void> {
  const trimmed = newName.trim();
  const ts = getThemeState();
  ts.renamingThemeKey = null;
  if (!trimmed || trimmed === oldName) {
    render();
    return;
  }
  const prevFrozen = ts.frozenOrder ? [...ts.frozenOrder] : (ts.table?.rows.map((r) => r.key) ?? []);
  const res = await api.renameThemeRow(oldName, trimmed);
  ts.table = res.table;
  const newKey = themeKeyOf(res.canonical_name);
  if (res.joined_existing) {
    ts.frozenOrder = prevFrozen.filter((k) => k !== oldKey);
    const msg = `Joined ${oldName} into ${res.canonical_name}.`;
    pushThemeUndo(res.undo, prevFrozen, msg, msg);
  } else {
    ts.frozenOrder = prevFrozen.map((k) => (k === oldKey ? newKey : k));
    const msg = `Renamed ${oldName} to ${res.canonical_name}.`;
    pushThemeUndo(res.undo, prevFrozen, msg, msg);
  }
}
