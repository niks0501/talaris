import logoDark from "../../../assets/brand/talaris-logo-dark.svg";
import logoLight from "../../../assets/brand/talaris-logo.svg";
import { open, save } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { createAskState, forInterview, hiddenFor, markLine } from "./ask-ai";
import { askController } from "./ask-ai-control";
import { handleProtectionAction } from "./protection-actions";
import { createProtectionUi } from "./protection-view";
import { chapterNoteText } from "./chapter-note";
import { applyAppearance } from "./appearance";
import { importedMessage, jobDisplayName } from "./panel-view";
import { bendGlass } from "./glass";
import {
  activeQueue,
  activeWordIndexAtMs,
  clampSelectionToSameSpeaker,
  firstUnclearRangeInTurn,
  isHeard,
  isSettled,
  nextInQueue,
  addedFixes,
  coveredWords,
  openPairs,
  reopenedQuotes,
  heldAfterEdit,
  passageInHand,
  quoteCovering,
  showsWholeLines,
  quoteInHand,
  studyTarget,
  studyJudgement,
  unclearOver,
  replayWindowMs,
  resolveCheckQuoteKey,
  resolveKeyMoments,
  resumeTurnIndex,
  turnNeedsSpeaker,
  turnWords,
  withPracticeQueue,
  wordToRemember,
} from "./check-quotes";
import { MAX_MY_WORDS, startsWithTitle } from "./my-words";
import {
  type ReviewMenuKind,
  type ReviewToast,
  type ReviewUiState,
  highlightRestoreMeta,
  renderReviewHtml,
  studyMasks,
  studyRedactions,
} from "./review-view";
import { STUDY_REFUSAL, studyDoneHint, type StudyUiState } from "./study-view";
import { PRACTICE_JOB_ID, TIP_IDS, createPracticeDetail, withTipSeen } from "./practice";
import {
  autoScrollDelta,
  insertThemeKeyAfter,
  nextOverviewQuoteKey,
  orderThemeRows,
  themeKeyOf,
} from "./theme-table";
import {
  type ThemeTableUiState,
  createInitialThemeTableUiState,
} from "./theme-table-view";
import type {
  JobDetailDto,
  AppSnapshotDto,
  CueKind,
  ExportFormat,
  ThemeQuoteDto,
  ThemeUndoEntryDto,
  QueueItemDto,
} from "./types";

const rootEl = document.getElementById("review-root");
if (!rootEl) throw new Error("Missing #review-root");
const root: HTMLElement = rootEl;

let snapshot: AppSnapshotDto | null = null;
let toastTimer: number | null = null;
let toastUntil = 0;
let playTimer: number | null = null;
let undoAction: (() => Promise<void>) | null = null;
const themeUndoStack: { undo: () => Promise<void> }[] = [];
let themePlayTimer: number | null = null;
let dragScrollRaf: number | null = null;
let dragStartX = 0;
let dragStartY = 0;
let dragWasMoved = false;
let suppressNextThemeClick = false;
let lastSavedFolderPath = "";
const playPositions = new Map<string, number>();
const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
/** How far below the top of the page a passage is put, so the eye finds it in one place. */
const PASSAGE_TOP_PX = 150;
/** Only the newest passage play may report back; a replaced one is ignored. */
let passageRun = 0;
/** Reopening lands on a passage without playing it, so the first Tab plays that one. */
let landed = false;
/** Escape hands Tab back to the page until the student returns to a passage. */
let tabReleased = false;
let pendingWord: string | null = null;

const ui: ReviewUiState = {
  view: "list",
  selectedJobId: null,
  detail: null,
  selectedTurnIndex: null,
  fixingBoundary: false,
  isListening: false,
  activePlayMs: 0,
  activeTurnIndex: null,
  activeWordIndex: null,
  showMarkedOnly: false,
  aiOpen: false,
  helpOpen: false,
  copyingJobId: null,
  protection: createProtectionUi(),
  guide: null,
  guideHint: false,
  whoOpen: false,
  isPractice: false,
  fixWordsEnabled: true,
  fixTurnIndex: null,
  fixDraftText: undefined,
  selectedWordRange: null,
  suggestedLabels: [],
  askingWhoForTurn: null,
  audioLengthWarning: null,
  ask: createAskState(),
  copyRefusal: null,
  menu: null,
  menuStyle: "",
  deleteDialogOpen: false,
  toast: null,
  errorMessage: null,
  themeTable: createInitialThemeTableUiState(window.innerWidth || 1280),
};

function getThemeState(): ThemeTableUiState {
  if (!ui.themeTable) {
    ui.themeTable = createInitialThemeTableUiState(window.innerWidth || 1280);
  }
  return ui.themeTable;
}

function stopThemeQuotePlayback(): void {
  if (themePlayTimer !== null) {
    window.clearTimeout(themePlayTimer);
    themePlayTimer = null;
  }
  const ts = getThemeState();
  if (ts.playingKey !== null) {
    ts.playingKey = null;
    api.stopPlayback().catch(() => {});
  }
}

function stopDragAutoScroll(): void {
  if (dragScrollRaf !== null) {
    window.cancelAnimationFrame(dragScrollRaf);
    dragScrollRaf = null;
  }
}

function stepDragAutoScroll(): void {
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
  dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
}

function updateThemeDragTarget(clientX: number, clientY: number): void {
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

function updateDragHighlightDom(): void {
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
  if (!snapshot) return;
  if ((snapshot.settings.tips_seen ?? []).includes(tipId)) return;
  try {
    snapshot = await api.saveSettings(withTipSeen(snapshot.settings, tipId));
  } catch {
    // Non-fatal: tip will simply reappear later.
  }
}

async function openThemeTableView(): Promise<void> {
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
    showError(String(e));
  } finally {
    ts.loading = false;
    render();
  }
}

async function runThemeSave(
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
      lastSavedFolderPath = result.folder_path;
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
        message: result.error_message ?? `Could not save ${result.file_name}. Nothing in Talaris changed.`,
      };
    }
  } catch (e) {
    ts.saveError = {
      kind: "other",
      format,
      destPath,
      wordsMode,
      fileName: format === "docx" ? "Theme table.docx" : format === "csv" ? "Theme table.csv" : "Defense proof pack",
      message: String(e),
    };
  } finally {
    ts.saveBusy = false;
    render();
  }
}

function findThemeQuote(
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

async function applyMoveThemeQuote(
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

  let message = "";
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

async function applyCombineThemes(sourceKey: string, sourceName: string, targetName: string): Promise<void> {
  const ts = getThemeState();
  const prevFrozen = ts.frozenOrder ? [...ts.frozenOrder] : (ts.table?.rows.map((r) => r.key) ?? []);
  const res = await api.combineThemeRows(sourceName, targetName);
  await markTipSeen(TIP_IDS.themeCombine);
  ts.table = res.table;
  ts.frozenOrder = prevFrozen.filter((k) => k !== sourceKey);
  const msg = `Combined ${sourceName} with ${res.canonical_name}.`;
  pushThemeUndo(res.undo, prevFrozen, msg, msg);
}

async function applyRenameTheme(oldKey: string, oldName: string, newName: string): Promise<void> {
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

function clearToast(): void {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  ui.toast = null;
  undoAction = null;
}

function showToast(toast: ReviewToast, undo?: () => Promise<void>, ms = 5000, onEnd?: () => void): void {
  clearToast();
  ui.toast = toast;
  undoAction = undo ?? null;
  toastUntil = Date.now() + ms;
  toastTimer = window.setTimeout(() => {
    clearToast();
    if (onEnd) onEnd();
    else render();
  }, ms);
  render();
}

function showError(msg: string | null): void {
  ui.errorMessage = msg;
  render();
}

// The top banner sits above a scrolled reader, out of sight of the control just pressed.
// A pending Undo outlives the failure that replaces its toast; `after` is what
// still holds once it has run out.
function showStudyError(message: string, after = message): void {
  const undo = undoAction;
  const left = ui.toast?.actionId === "toast-undo" ? toastUntil - Date.now() : 0;
  if (!undo || left <= 0) {
    showToast({ message: after, isError: true }, undefined, 10_000);
    return;
  }
  showToast({ message, isError: true, actionLabel: "Undo", actionId: "toast-undo" }, undo, left, () => showStudyError(after));
}

function stopPlaybackTicker(): void {
  if (playTimer !== null) {
    window.clearInterval(playTimer);
    playTimer = null;
  }
  ui.isListening = false;
  ui.activeWordIndex = null;
  ui.playingTurn = null;
}

function findTurnAtMs(ms: number): number | null {
  if (!ui.detail || ui.detail.turns.length === 0) return null;
  const hit = ui.detail.turns.find((t) => ms >= t.start_ms && ms <= t.end_ms);
  if (hit) return hit.index;
  const prior = [...ui.detail.turns].reverse().find((t) => t.start_ms <= ms);
  return prior ? prior.index : ui.detail.turns[0].index;
}

function scrollActiveTurnIntoView(): void {
  if (ui.activeTurnIndex === null) return;
  const el = root.querySelector<HTMLElement>(`.rev-turn[data-turn-index="${ui.activeTurnIndex}"]`);
  el?.scrollIntoView({
    behavior: reducedMotionQuery.matches ? "auto" : "smooth",
    block: "center",
  });
}

function startPlaybackTicker(startMs: number, stopAfterMs?: number, passage = false): void {
  stopPlaybackTicker();
  ui.isListening = true;
  ui.activePlayMs = Math.max(0, startMs);
  ui.activeTurnIndex = findTurnAtMs(ui.activePlayMs);
  const startedAt = Date.now();
  const initialMs = ui.activePlayMs;
  const maxDuration = ui.detail?.duration_ms ?? 0;

  render();
  // A passage is already where the student is looking.
  if (!passage) scrollActiveTurnIntoView();

  playTimer = window.setInterval(() => {
    if (!ui.isListening || !ui.detail) {
      stopPlaybackTicker();
      return;
    }
    const elapsed = Date.now() - startedAt;
    const nextMs = initialMs + elapsed;
    if (!passage && ((stopAfterMs !== undefined && elapsed >= stopAfterMs) || (maxDuration > 0 && nextMs >= maxDuration))) {
      ui.activePlayMs = Math.min(nextMs, maxDuration || nextMs);
      stopPlaybackTicker();
      api.stopPlayback().catch(() => {});
      render();
      return;
    }
    ui.activePlayMs = nextMs;
    playPositions.set(ui.detail.job_id, ui.activePlayMs);
    const nextTurn = findTurnAtMs(nextMs);
    const turnChanged = nextTurn !== ui.activeTurnIndex;
    ui.activeTurnIndex = nextTurn;
    const nextWord = ui.detail ? activeWordIndexAtMs(ui.detail, nextMs) : null;
    const wordChanged = nextWord !== ui.activeWordIndex;
    ui.activeWordIndex = nextWord;

    const timeEl = root.querySelector<HTMLElement>(".rev-player time");
    if (timeEl && ui.detail) {
      const formatMs = (ms: number) => {
        const sec = Math.floor(Math.max(0, ms) / 1000);
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        return h > 0
          ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
          : `${m}:${String(s).padStart(2, "0")}`;
      };
      timeEl.textContent = `${formatMs(ui.activePlayMs)} / ${formatMs(ui.detail.duration_ms)}`;
    }
    const playhead = root.querySelector<HTMLElement>(".rev-playhead");
    if (playhead && maxDuration > 0) {
      playhead.style.left = `${Math.max(0, Math.min(100, (ui.activePlayMs / maxDuration) * 100)).toFixed(2)}%`;
    }
    if (turnChanged) {
      root.querySelectorAll<HTMLElement>(".rev-turn").forEach((node) => {
        node.classList.toggle("is-now", Number(node.dataset.turnIndex) === ui.activeTurnIndex);
      });
      if (!passage) scrollActiveTurnIntoView();
    }
    if (wordChanged) {
      root.querySelectorAll<HTMLElement>(".rev-word").forEach((node) => {
        node.classList.toggle("is-now", Number(node.dataset.wordIndex) === ui.activeWordIndex);
      });
    }
  }, 80);
}

/** Which screen is in view; a guide or its hint belongs to one. */
function screenInView(): string {
  if (ui.view !== "detail") return ui.view;
  return [ui.selectedJobId, ui.whoOpen ? "who" : "", ui.study?.mode ?? ""].join(" ");
}

function reviewGated(): boolean {
  return Boolean(snapshot?.protection?.locked || snapshot?.protection?.preparing);
}

/** What the guide covered, to put back when it shuts. */
let guideOpening: {
  screen: string;
  scrollTop: number;
  aiOpen: boolean;
  matchAsideOpen: boolean;
  chapterNote: ReviewUiState["chapterNote"];
  proofPackOpen: boolean;
  copyingJobId: string | null;
} | null = null;

/** The screen the hint is showing on. */
let hintScreen: string | null = null;
/** A window opened on an interview, or on Ask AI, has not been seen until it gets there. */
let reviewArrived = false;

/** The hint is spent the moment it shows, so closing Review needs no last word. */
function heedGuideHint(): void {
  const covered = Boolean(
    reviewGated() ||
      ui.helpOpen || ui.aiOpen || ui.matchAsideOpen || ui.chapterNote || ui.menu || ui.deleteDialogOpen || ui.themeTable?.proofPackOpen,
  );
  if (ui.guideHint) {
    ui.guideHint = !covered && screenInView() === hintScreen;
    return;
  }
  if (!reviewArrived || covered || !snapshot || (snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewGuide)) return;
  ui.guideHint = true;
  hintScreen = screenInView();
  spendGuideHint();
}

function spendGuideHint(): void {
  if (!snapshot || (snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewGuide)) return;
  snapshot.settings = withTipSeen(snapshot.settings, TIP_IDS.reviewGuide);
  void api.saveSettings(snapshot.settings).catch(() => {});
}

/** A sheet opening or closing draws the page again; words not yet saved stay typed. */
function renderKeepingDrafts(): void {
  const fields = () => [
    ...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input[type="text"]:not([data-ask]), textarea:not([readonly]):not([data-ask])',
    ),
  ];
  const name = (el: HTMLElement) => el.id || el.dataset.whoLabel || "";
  const drafts = new Map(
    fields()
      .filter((el) => name(el) && el.value !== el.defaultValue)
      .map((el) => [name(el), el.value]),
  );
  render();
  for (const el of fields()) el.value = drafts.get(name(el)) ?? el.value;
}

function focusAction(action: string): void {
  root.querySelector<HTMLElement>(`[data-action="${action}"]`)?.focus({ preventScroll: true });
}

function openGuide(): void {
  guideOpening = {
    screen: screenInView(),
    scrollTop: root.querySelector<HTMLElement>(".rev-scroll")?.scrollTop ?? 0,
    aiOpen: ui.aiOpen,
    matchAsideOpen: Boolean(ui.matchAsideOpen),
    chapterNote: ui.chapterNote,
    proofPackOpen: Boolean(ui.themeTable?.proofPackOpen),
    copyingJobId: ui.copyingJobId ?? null,
  };
  spendGuideHint();
  ui.menu = null;
  ui.chapterNote = null;
  ui.aiOpen = false;
  ui.matchAsideOpen = false;
  ui.copyingJobId = null;
  if (ui.themeTable) ui.themeTable.proofPackOpen = false;
  ui.helpOpen = true;
  ui.guide = { step: 0, all: false };
  renderKeepingDrafts();
  showGuideStep();
}

function showGuideStep(): void {
  root.querySelector(".guide-step")?.classList.add("is-arriving");
  focusAction("guide-next");
}

function closeHelp(): void {
  const before = guideOpening;
  guideOpening = null;
  ui.helpOpen = false;
  ui.guide = null;
  ui.menu = null;
  if (before) {
    ui.aiOpen = before.aiOpen;
    ui.matchAsideOpen = before.matchAsideOpen;
    ui.chapterNote = before.chapterNote;
    ui.copyingJobId = before.copyingJobId;
    if (ui.themeTable) ui.themeTable.proofPackOpen = before.proofPackOpen;
  }
  renderKeepingDrafts();
  const scroll = root.querySelector<HTMLElement>(".rev-scroll");
  if (before && scroll) scroll.scrollTop = before.scrollTop;
  focusAction("toggle-help");
}

function render(): void {
  if (!snapshot) return;
  heedMasks();
  // The guide is about one screen, so leaving that screen shuts it.
  if (ui.helpOpen && guideOpening && screenInView() !== guideOpening.screen) ui.helpOpen = false;
  if (reviewGated()) ui.helpOpen = false;
  // Anything else that shuts the sheet ends the guide, with nothing to put back.
  if (!ui.helpOpen) {
    ui.guide = null;
    guideOpening = null;
  }
  heedGuideHint();
  if (ui.study && ui.study.highlightTurn !== ui.selectedTurnIndex) ui.study.highlightId = null;
  const active = document.activeElement as HTMLElement | null;
  const focusId = active?.id || null;
  const focusAction = active?.dataset.action || null;
  const focusTurn = active?.dataset.turnIndex;
  // A clip ends while the student may be typing a label or a note.
  const typed = focusId && active instanceof HTMLInputElement ? active.value : null;
  const caret =
    active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && active.type === "text")
      ? active.selectionStart
      : null;
  const askScroll = () => [
    root.querySelector<HTMLElement>(".ask-sheet .rev-side-body"),
    document.getElementById("ask-text"),
  ];
  const askScrolled = askScroll().map((el) => el?.scrollTop ?? 0);
  const askText = document.getElementById("ask-text")?.textContent;
  const askScreen = root.querySelector<HTMLElement>(".ask-sheet")?.dataset.screen;
  const inHand = () =>
    root.querySelector<HTMLElement>(`.rev-turn[data-turn-index="${ui.selectedTurnIndex}"]`);
  const before = inHand()?.getBoundingClientRect().top;
  const hadFinishCard = Boolean(root.querySelector(".rev-done"));
  const focusExact = Object.entries(active?.dataset ?? {})
    .map(([key, value]) => {
      const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      return `[data-${name}="${(value ?? "").replace(/["\\]/g, "\\$&")}"]`;
    })
    .join("");
  const prevScroll = root.querySelector<HTMLElement>(".rev-scroll")?.scrollTop ?? 0;

  const noteOpen = Boolean(ui.chapterNote) && ui.view !== "list";
  // One side sheet at a time: any other one takes the Copy sheet's place.
  if (noteOpen || ui.helpOpen || ui.aiOpen || ui.matchAsideOpen || ui.view !== "detail") ui.copyingJobId = null;
  const copyOpen = ui.copyingJobId != null && ui.copyingJobId === ui.detail?.job_id;
  root.classList.toggle("has-side", Boolean(noteOpen || copyOpen || ui.helpOpen || (ui.aiOpen && ui.view === "detail")));
  root.classList.toggle("has-guide", Boolean(ui.helpOpen && ui.guide && !ui.guide.all));
  root.innerHTML = renderReviewHtml(snapshot, ui, { light: logoLight, dark: logoDark });

  const nextScroll = root.querySelector<HTMLElement>(".rev-scroll");
  if (nextScroll && prevScroll > 0) nextScroll.scrollTop = prevScroll;
  if (askScreen === root.querySelector<HTMLElement>(".ask-sheet")?.dataset.screen) {
    askScroll().forEach((el, i) => {
      // New text starts from its top, to be read again.
      if (el && (el.id !== "ask-text" || el.textContent === askText)) el.scrollTop = askScrolled[i];
    });
  }
  if (ui.aiOpen && ui.view === "detail") {
    asking.drawn();
    const box = ui.ask.screen === "share" ? document.getElementById("ask-text") : null;
    if (box) asking.measure(box);
  }
  // The finish card comes in above the passage; the passage stays where it was.
  const after = inHand()?.getBoundingClientRect().top;
  const cardChanged = hadFinishCard !== Boolean(root.querySelector(".rev-done"));
  if (nextScroll && cardChanged && before !== undefined && after !== undefined) {
    nextScroll.scrollTop += after - before;
  }

  if (!document.documentElement.classList.contains("solid")) {
    bendGlass(root, { overText: true });
  }

  if (focusId) {
    const el = document.getElementById(focusId);
    if (typed !== null && el instanceof HTMLInputElement) el.value = typed;
    el?.focus({ preventScroll: true });
    if (caret !== null && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
      el.setSelectionRange(caret, caret);
    }
  } else if (focusAction) {
    const same = focusTurn === undefined ? "" : `[data-turn-index="${focusTurn}"]`;
    (root.querySelector<HTMLElement>(focusExact) ?? root.querySelector<HTMLElement>(`[data-action="${focusAction}"]${same}`))?.focus({ preventScroll: true });
  }
}

const asking = askController({
  myWords: () => JSON.stringify(snapshot?.settings.my_words ?? []),
  ask: ui.ask,
  detail: () => ui.detail,
  render,
  focusStep: () => document.getElementById("ask-title")?.focus(),
  showProblem: () => document.querySelector(".ask-sheet [role=alert]")?.scrollIntoView({ block: "nearest" }),
  toast: (message) => showToast({ message, iconName: "circle-check" }),
  showTranscript: () => showTranscript(),
  showing: () => ui.aiOpen && ui.view === "detail",
  openPassage: (first, last) => {
    const turn = ui.detail?.turns.find((t) => first >= t.first_word && first <= t.last_word);
    if (!turn) return;
    showTranscript()
      .then(() => goToTurn(turn.index, { first, last: Math.min(last, turn.last_word) }))
      .catch((e) => showError(String(e)));
  },
});

// Scrolling does not bubble, so it is caught on the way down.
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
  if (["own", "answer", "hide"].includes(target.dataset.ask ?? "")) asking.typed(target);
});

for (const change of ["focus", "online", "offline"]) {
  window.addEventListener(change, () => {
    if (ui.aiOpen) asking.resumed().catch((e) => showError(String(e)));
  });
}

const askMark = (jobId: string) => snapshot?.jobs.find((j) => j.job_id === jobId)?.ask ?? null;

/** The interview the toast's Show goes to. */
let answeredJob: string | null = null;

/** Says an answer came, or did not, for an interview whose sheet is not in view. */
function announceAnswers(before: AppSnapshotDto | null, next: AppSnapshotDto): void {
  for (const job of next.jobs) {
    const was = before?.jobs.find((j) => j.job_id === job.job_id)?.ask;
    if (was?.state !== "asking" || !job.ask || job.ask.state === "asking") continue;
    if (ui.aiOpen && ui.view === "detail" && ui.detail?.job_id === job.job_id) continue;
    // An Undo still on offer is not given up for this; the interview's row says it too.
    if (ui.toast?.actionId === "toast-undo") continue;
    answeredJob = job.job_id;
    showToast({
      message: `${jobDisplayName(job)}: ${markLine(job.ask)}`,
      iconName: job.ask.state === "ready" ? "circle-check" : "triangle-alert",
      actionLabel: "Show",
      actionId: "show-answered",
    });
  }
}

function computeMenuStyle(anchor: HTMLElement): string {
  const rect = anchor.getBoundingClientRect();
  const rootRect = root.getBoundingClientRect();
  const top = rect.bottom - rootRect.top + 8;
  const right = Math.max(12, rootRect.right - rect.right);
  const maxTop = Math.max(12, rootRect.height - 260);
  if (top > maxTop) {
    const bottom = Math.max(12, rootRect.bottom - rect.top + 8);
    return `bottom:${Math.round(bottom)}px;right:${Math.round(right)}px;`;
  }
  return `top:${Math.round(top)}px;right:${Math.round(right)}px;`;
}

function toggleMenu(kind: NonNullable<ReviewMenuKind>, anchor: HTMLElement): void {
  const same =
    ui.menu &&
    ui.menu.type === kind.type &&
    (kind.type !== "speaker" || (ui.menu.type === "speaker" && ui.menu.turnIndex === kind.turnIndex));
  if (same) {
    ui.menu = null;
    ui.menuStyle = "";
  } else {
    ui.menu = kind;
    ui.menuStyle = computeMenuStyle(anchor);
  }
  render();
  if (ui.menu) {
    const first = root.querySelector<HTMLElement>('.rev-menu [role="menuitem"]');
    first?.focus({ preventScroll: true });
  }
}

async function refreshSuggestionsForTurn(turnIndex: number): Promise<void> {
  if (!ui.detail || ui.isPractice) {
    ui.suggestedLabels = [];
    return;
  }
  const turn = ui.detail.turns.find((t) => t.index === turnIndex);
  if (!turn) {
    ui.suggestedLabels = [];
    return;
  }
  const hl = quoteOnTurn(turnIndex);
  try {
    ui.suggestedLabels = await api.suggestLabels(hl?.text ?? turn.text, hl?.labels ?? []);
  } catch {
    ui.suggestedLabels = [];
  }
}

function showHint(text: string): void {
  ui.hint = text;
  render();
}

function dropPassage(): void {
  passageRun += 1;
  stopPlaybackTicker();
}

function currentPassage() {
  if (!ui.detail || ui.selectedTurnIndex === null) return null;
  return passageInHand(ui.detail, ui.selectedTurnIndex, ui.selectedWordRange);
}

/** The quote labels, notes and removal act on: the one in the passage in hand. */
function quoteOnTurn(turnIndex: number) {
  if (!ui.detail) return null;
  const target = studyTargetOn(turnIndex);
  if (target) return target.quote;
  const p = passageInHand(ui.detail, turnIndex, ui.selectedWordRange);
  return p ? quoteInHand(ui.detail, p) : null;
}

/** Nothing outside Study cues, where the ordinary choice of quote stands. */
function studyTargetOn(turnIndex: number) {
  if (!ui.study || !ui.detail) return null;
  return studyTarget(ui.detail, turnIndex, ui.study.highlightId, ui.selectedWordRange);
}

/** Says why and returns true when Study cues must not act. `onQuote`: the tool adds, changes or removes one. */
function studyRefuses(turnIndex: number, onQuote = false): boolean {
  const refusal = studyTargetOn(turnIndex)?.refusal;
  if (!refusal || (refusal === "covered" && !onQuote)) return false;
  showHint(STUDY_REFUSAL[refusal]);
  return true;
}

function currentItem(): QueueItemDto | null {
  const p = currentPassage();
  if (!p) return null;
  const queue = ui.detail?.queue ?? [];
  return (
    queue.find((q) => q.first === p.first && q.last === p.last) ??
    queue.find((q) => q.first >= p.first && q.last <= p.last) ??
    null
  );
}

/**
 * A new quote over checked words waits, unlocked, while its speaker is unknown,
 * so ask here. True when it asked.
 */
function askWhoIfWaiting(turnIndex: number, range: { first: number; last: number }): boolean {
  const detail = ui.detail;
  const turn = detail?.turns.find((t) => t.index === turnIndex);
  if (!detail || !turn || !turnNeedsSpeaker(turn) || !isSettled(detail, range.first, range.last)) return false;
  ui.askingWhoForTurn = turnIndex;
  render();
  return true;
}

/** Puts a label on the quote in the passage in hand, quoting it first if needed. */
async function labelPassage(turnIndex: number, label: string): Promise<boolean> {
  const detail = ui.detail;
  const p = detail && passageInHand(detail, turnIndex, ui.selectedWordRange);
  if (!detail || !p || studyRefuses(turnIndex, true)) return false;
  const target = studyTargetOn(turnIndex);
  let hl = target ? target.quote : quoteInHand(detail, p);
  const isNew = !hl;
  if (!hl) {
    ui.detail = await api.addHighlight(detail.job_id, p.first, p.last, false);
    hl = quoteInHand(ui.detail, p);
  }
  if (!hl) return false;
  ui.detail = await api.moveQuoteLabel(detail.job_id, hl.index, null, label);
  await refreshSuggestionsForTurn(turnIndex);
  if (isNew) askWhoIfWaiting(turnIndex, p);
  return true;
}

/** Space: plays the passage in hand, or stops the one playing. */
async function playPassage(): Promise<void> {
  const detail = ui.detail;
  const p = currentPassage();
  if (!detail?.has_audio || !p) return;
  // Stopping a clip is always allowed.
  if (ui.playingTurn == null && studyRefuses(p.turnIndex)) return;
  if (ui.playingTurn != null) {
    dropPassage();
    if (!ui.isPractice) await api.stopPlayback().catch(() => {});
    showHint("Stopped early, so it does not count as heard.");
    return;
  }
  landed = false;
  ui.hint = undefined;
  const run = ++passageRun;
  const startMs = Math.max(0, p.start_ms - 500);
  const started = () => {
    startPlaybackTicker(startMs, undefined, true);
    ui.playingTurn = p.turnIndex;
    render();
  };
  // A function, so the check is read again after each wait.
  const sounding = () => ui.playingTurn === p.turnIndex;
  const current = () => run === passageRun && ui.detail?.job_id === detail.job_id;
  try {
    if (ui.isPractice) {
      // No sound file stands behind the practice interview, so its clock does.
      started();
      await new Promise((done) => window.setTimeout(done, p.end_ms - startMs));
      if (!current() || !sounding()) return;
      stopPlaybackTicker();
      ui.detail = withPracticeQueue({
        ...ui.detail!,
        heard: [...(ui.detail!.heard ?? []), { first: p.first, last: p.last }],
      });
      render();
      return;
    }
    const id = await api.playPassage(detail.job_id, p.first, p.last);
    if (!current()) return;
    started();
    const result = await api.awaitPassage(id);
    if (!current()) return;
    const stillOurs = sounding();
    if (stillOurs) stopPlaybackTicker();
    if (result.completed && result.detail) ui.detail = result.detail;
    else if (stillOurs) ui.hint = "Stopped early, so it does not count as heard.";
    render();
    if (result.study_unsaved) {
      showStudyError(
        "Study cues could not save this replay. Check that the interview folder can be read and written, then play it again.",
      );
    }
  } catch (e) {
    if (!current()) return;
    stopPlaybackTicker();
    if (ui.study) showStudyError(STUDY_PLAY_FAILED);
    else showError(String(e));
  }
}

function showTurn(turnIndex: number): void {
  const page = root.querySelector<HTMLElement>(".rev-scroll");
  const el = root.querySelector<HTMLElement>(`.rev-turn[data-turn-index="${turnIndex}"]`);
  if (!page || !el) return;
  page.scrollTop += el.getBoundingClientRect().top - page.getBoundingClientRect().top - PASSAGE_TOP_PX;
}

async function goToTurn(turnIndex: number, range: { first: number; last: number } | null = null): Promise<void> {
  if (ui.playingTurn != null) {
    dropPassage();
    if (!ui.isPractice) await api.stopPlayback().catch(() => {});
  }
  ui.selectedTurnIndex = turnIndex;
  ui.selectedWordRange = range;
  ui.fixingBoundary = false;
  ui.hint = undefined;
  landed = false;
  tabReleased = false;
  await refreshSuggestionsForTurn(turnIndex);
  render();
  // "Marked moments only" may hide where Tab, Enter or a pin is going.
  if (ui.showMarkedOnly && !root.querySelector(`.rev-turn[data-turn-index="${turnIndex}"]`)) {
    ui.showMarkedOnly = false;
    render();
  }
  // Keys act on the passage, not on whichever button was pressed to get here.
  (document.activeElement as HTMLElement | null)?.blur();
  showTurn(turnIndex);
}

/** Takes the student to the quote they asked for, not what else waits on its line. */
async function goToQuote(highlightIndex: number, firstWord: number): Promise<number | null> {
  const turn = ui.detail?.turns.find((t) => firstWord >= t.first_word && firstWord <= t.last_word);
  if (!turn) return null;
  const quote = ui.detail?.highlights.find((h) => h.index === highlightIndex);
  await goToTurn(turn.index, quote ? { first: quote.first, last: quote.last } : null);
  return turn.index;
}

/** Goes on to the item after `from` in the queue and plays it. */
async function goNext(from: QueueItemDto | null = currentItem()): Promise<void> {
  const detail = ui.detail;
  if (!detail) return;
  if (!(detail.queue ?? []).some((q) => q.kind !== "spot")) ui.checkingSpots = true;
  const next = nextInQueue(activeQueue(detail, Boolean(ui.checkingSpots)), from);
  if (!next) {
    render();
    return;
  }
  // A turn with two items needs to say which one is in hand.
  const shared = (detail.queue ?? []).filter((q) => q.turn_index === next.turn_index).length > 1;
  await goToTurn(next.turn_index, shared ? { first: next.first, last: next.last } : null);
  await playPassage();
}

async function tabOn(): Promise<void> {
  if (landed && currentItem()) await playPassage();
  else await goNext();
}

/** Enter: the words match the sound. */
async function soundsRight(): Promise<void> {
  const detail = ui.detail;
  if (!detail?.has_audio) return;
  const p = currentPassage();
  if (!p) {
    await goNext(null);
    return;
  }
  if (ui.playingTurn != null) {
    showHint("Listen to the end first.");
    return;
  }
  if (studyRefuses(p.turnIndex)) return;
  const item = currentItem();
  const turn = detail.turns.find((t) => t.index === p.turnIndex)!;
  const target = studyTargetOn(p.turnIndex);
  const quote = target ? target.quote : quoteCovering(detail, p);
  // Judging the passage locks every open quote inside it.
  const locks = detail.highlights.filter((h) => !h.checked && h.first >= p.first && h.last <= p.last);
  // A locked quote with a later difference is not done yet.
  const pairs = openPairs(detail, p);
  const may = target ? studyJudgement(detail, target) : null;
  if (may === "done" && pairs.length === 0) {
    showHint(studyDoneHint(target!));
    return;
  }
  if (!target && pairs.length === 0 && (quote ? quote.checked : isSettled(detail, p.first, p.last))) {
    await goNext(item);
    return;
  }
  if (!isHeard(detail, p.first, p.last)) {
    await playPassage();
    return;
  }
  if (may === "other-quote") {
    showHint("This would also lock another quote. Take the extra one out in the transcript first.");
    return;
  }
  if (pairs.length > 0) {
    const orThree = pairs.some((pair) => pair.words.length > 0) ? " Press 3 if you can\u2019t tell." : "";
    showHint(`Pick the word you heard first.${orThree}`);
    return;
  }
  if (locks.length > 0 && turnNeedsSpeaker(turn)) {
    ui.askingWhoForTurn = p.turnIndex;
    render();
    return;
  }
  try {
    if (ui.isPractice) {
      ui.detail = withPracticeQueue({
        ...detail,
        highlights: detail.highlights.map((h) => (locks.includes(h) ? { ...h, checked: true } : h)),
        checks: [...(detail.checks ?? []), { first: p.first, last: p.last }],
      });
    } else {
      ui.detail = await api.checkPassage(detail.job_id, p.first, p.last);
    }
  } catch (e) {
    showError(String(e));
    return;
  }
  ui.askingWhoForTurn = null;
  ui.hint = undefined;
  if (locks.length > 0) showToast({ message: "Quote locked.", iconName: "lock" });
  // Study cues stays on the passage just judged, so it can be added.
  if (ui.study) {
    ui.selectedWordRange = { first: p.first, last: p.last };
    render();
    return;
  }
  // With no quote or mark left, stay: the finish card says so.
  if (!ui.checkingSpots && !(ui.detail.queue ?? []).some((q) => q.kind !== "spot")) {
    ui.selectedWordRange = { first: p.first, last: p.last };
    // The card is at the top and the passage may be far down, so point to it.
    if (item && item.kind !== "spot") {
      showToast({
        message: "Nothing left to check in this interview.",
        iconName: "circle-check",
        actionLabel: "Show",
        actionId: "show-finish",
      });
    }
    render();
    return;
  }
  await goNext(item);
}

async function removeQuote(index: number, message: string): Promise<void> {
  const detail = ui.detail;
  const hl = detail?.highlights.find((h) => h.index === index);
  if (!detail || !hl) return;
  // The opened quote is leaving, so it no longer names what the tools act on.
  if (ui.study && hl.id === ui.study.highlightId) ui.study.highlightId = null;
  if (ui.isPractice) {
    ui.detail = withPracticeQueue({ ...detail, highlights: detail.highlights.filter((h) => h !== hl) });
    showToast({ message, iconName: "rotate-ccw" });
    return;
  }
  const saved = { ...hl };
  const jobId = detail.job_id;
  try {
    ui.detail = await api.removeHighlight(jobId, index);
    // Hidden names belong to their quote, so they would otherwise return silently.
    const shownAgain = saved.hidden?.length ? " Its hidden names are no longer hidden." : "";
    showToast(
      { message: message + shownAgain, iconName: "rotate-ccw", actionLabel: "Undo", actionId: "toast-undo" },
      async () => {
        ui.detail = await api.restoreHighlight(
          jobId,
          saved.index,
          saved.first,
          saved.last,
          saved.checked,
          highlightRestoreMeta(saved),
        );
        clearToast();
        render();
      },
    );
  } catch (e) {
    showError(String(e));
  }
}

/** Q: quotes the passage in hand, or takes the quote back. */
async function quotePassage(): Promise<void> {
  const detail = ui.detail;
  const p = currentPassage();
  if (!detail || !p) return;
  const turn = detail.turns.find((t) => t.index === p.turnIndex)!;
  if (studyRefuses(p.turnIndex, true)) return;
  // Study cues stays on the passage, so an earlier "Press Q" would outlive the quote.
  if (ui.study) ui.hint = undefined;
  const target = studyTargetOn(p.turnIndex);
  const existing = target ? target.quote : quoteCovering(detail, p);
  if (existing) {
    await removeQuote(existing.index, "Taken out of your quotes.");
    return;
  }
  let locked: boolean;
  try {
    if (ui.isPractice) {
      locked = isSettled(detail, p.first, p.last);
      const words = turnWords(detail, turn).filter((w) => w.index >= p.first && w.index <= p.last);
      ui.detail = withPracticeQueue({
        ...detail,
        highlights: [
          ...detail.highlights,
          {
            index: Math.max(-1, ...detail.highlights.map((h) => h.index)) + 1,
            first: p.first,
            last: p.last,
            checked: locked,
            heard: isHeard(detail, p.first, p.last),
            labels: [],
            note: "",
            hidden: [],
            text: words.map((w) => w.text).join(" ") || turn.text,
            speaker: turn.speaker,
            participant_code: turn.participant_code,
            time_range: `${Math.floor(turn.start_ms / 1000)}s`,
          },
        ],
      });
    } else {
      ui.detail = await api.addHighlight(detail.job_id, p.first, p.last, false);
      locked = ui.detail.highlights.some((h) => h.checked && h.first <= p.first && h.last >= p.last);
      await refreshSuggestionsForTurn(p.turnIndex);
    }
  } catch (e) {
    showError(String(e));
    return;
  }
  if (locked) showToast({ message: "Quoted and locked. Add a label if you like.", iconName: "lock" });
  else if (!askWhoIfWaiting(p.turnIndex, p)) render();
  if (ui.playingTurn == null && !isHeard(ui.detail!, p.first, p.last)) await playPassage();
}

/** The words of a turn that a stretch of its text covers, a bare cursor counting its word. */
function wordsBetween(turnIndex: number, from: number, to: number): number[] {
  const turn = ui.detail?.turns.find((t) => t.index === turnIndex);
  if (!ui.detail || !turn) return [];
  let start = 0;
  const hit: number[] = [];
  for (const w of turnWords(ui.detail, turn)) {
    const end = start + w.text.length;
    if (from === to ? from >= start && from <= end : start < to && end > from) hit.push(w.index);
    start = end + 1;
  }
  return hit;
}

/** Writes words nobody can make out as [unclear], keeping the passage heard. */
async function markUnclear(turnIndex: number, words: number[]): Promise<void> {
  const detail = ui.detail;
  const turn = detail?.turns.find((t) => t.index === turnIndex);
  if (!detail || !turn || words.length === 0 || ui.isPractice) return;
  const p = passageInHand(detail, turnIndex, ui.selectedWordRange)!;
  const inside = words.every((w) => w >= p.first && w <= p.last);
  const jobId = detail.job_id;
  try {
    ui.detail = await api.markUnclear(
      jobId,
      inside ? p.first : turn.first_word,
      inside ? p.last : turn.last_word,
      words,
    );
    const added = addedFixes(detail.fixes ?? [], ui.detail.fixes ?? []);
    ui.fixTurnIndex = null;
    ui.fixDraftText = undefined;
    showToast(
      {
        message: "Written as [unclear].",
        iconName: "circle-check",
        ...(added.length > 0 ? { actionLabel: "Undo", actionId: "toast-undo" } : {}),
      },
      added.length > 0 ? () => undoFixes(jobId, added) : undefined,
    );
  } catch (e) {
    showError(String(e));
  }
}

/** Takes a transcript whose words an edit may have moved. */
function takeEdited(next: JobDetailDto): void {
  if (ui.detail && ui.selectedTurnIndex !== null) {
    const held = heldAfterEdit(ui.detail, next, ui.selectedTurnIndex, ui.selectedWordRange);
    ui.selectedTurnIndex = held.turnIndex;
    ui.selectedWordRange = held.range;
  }
  ui.detail = next;
}

async function undoFixes(jobId: string, indexes: number[]): Promise<void> {
  for (const index of indexes) takeEdited(await api.undoFix(jobId, index));
  clearToast();
  render();
}

/** The differences still open on the passage in hand, once it has been heard. */
function askedPairs() {
  const detail = ui.detail;
  const p = currentPassage();
  if (!detail || !p || ui.fixTurnIndex != null || !isHeard(detail, p.first, p.last)) return null;
  // Two quotes and no selection: the fallback passage is nobody's choice.
  if (studyTargetOn(p.turnIndex)?.refusal === "ambiguous") return null;
  const pairs = openPairs(detail, p);
  return pairs.length > 0 ? { p, pairs, whole: showsWholeLines(pairs, p) } : null;
}

/** 1 and 2: answers one pair, or every pair where both lines are shown whole. */
async function pickReading(side: "first" | "second", at = 0): Promise<void> {
  const asked = askedPairs();
  if (!asked || !ui.detail) return;
  const jobId = ui.detail.job_id;
  const { p, whole } = asked;
  let { pairs } = asked;
  let last = p.last;
  try {
    do {
      const pair = pairs[whole ? 0 : at];
      if (!pair) break;
      // Writing the second reading once answers every window that heard it.
      for (const source of side === "first" ? pair.sources : pair.sources.slice(0, 1)) {
        const words = ui.detail.words?.length ?? 0;
        takeEdited(await api.chooseSecondListen(jobId, source.windowId, source.diffs, side, p.first, last));
        last += (ui.detail.words?.length ?? 0) - words;
      }
      pairs = openPairs(ui.detail, { first: p.first, last });
    } while (whole);
    ui.selectedWordRange = { first: p.first, last };
    ui.hint = undefined;
  } catch (e) {
    showError(String(e));
    return;
  }
  render();
}

/** 3: neither reading can be told apart. */
async function cantTell(at = 0): Promise<void> {
  // Writing now would close the editor over what is typed in it.
  const asked = askedPairs();
  if (!asked || ui.selectedTurnIndex === null) return;
  const words = asked.whole ? asked.pairs.flatMap((p) => p.words) : (asked.pairs[at]?.words ?? []);
  await markUnclear(ui.selectedTurnIndex, words);
}

/** Takes what the background listen found, and says when it disagrees with a locked quote. */
async function refreshJob(jobId: string): Promise<void> {
  const held = ui.detail;
  if (!held || ui.isPractice || held.job_id !== jobId) return;
  const next = await api.getJobDetail(jobId);
  // Something the student did meanwhile returned a newer copy.
  if (ui.detail !== held) return;
  const before = new Set(reopenedQuotes(held));
  const late = reopenedQuotes(next).some((id) => !before.has(id));
  ui.detail = next;
  if (late) {
    showToast({ message: "The second listen heard one word of your quote differently.", iconName: "quote" });
  }
  render();
}

function openFixEditorForTurn(turnIndex: number, preselectWord?: number): void {
  if (!ui.detail || !ui.detail.has_audio || !(ui.fixWordsEnabled ?? true)) return;
  const turn = ui.detail.turns.find((t) => t.index === turnIndex);
  if (!turn) return;
  ui.selectedTurnIndex = turnIndex;
  const passage = currentPassage();
  // The editor would print the covered words.
  if (passage && coveredWords(ui.detail, passage).size > 0) {
    showHint("Listen to the end first.");
    return;
  }
  ui.fixTurnIndex = turnIndex;
  ui.fixDraftText = turn.text;
  render();
  const input = document.getElementById("rev-fix-input") as HTMLTextAreaElement | null;
  if (!input) return;
  input.focus({ preventScroll: true });
  const unclear = firstUnclearRangeInTurn(ui.detail, turn);
  if (preselectWord !== undefined) {
    const words = turnWords(ui.detail, turn);
    let offset = 0;
    for (const w of words) {
      if (w.index === preselectWord) {
        input.setSelectionRange(offset, offset + w.text.length);
        return;
      }
      offset += w.text.length + 1;
    }
  } else if (unclear) {
    input.setSelectionRange(unclear.charStart, unclear.charEnd);
  }
}

const STUDY_PLAY_FAILED = "This part could not be played. Check the sound file, then try again.";
let studySeq = 0;
let heededMasks = "";

/** Reloads mark times and cues. A newer call or another interview wins. */
async function refreshStudy(): Promise<boolean> {
  const jobId = ui.detail?.job_id;
  if (!jobId || ui.isPractice) return false;
  const seq = ++studySeq;
  const data = await api.getStudy(jobId, studyRedactions(ui, jobId));
  if (seq !== studySeq || ui.detail?.job_id !== jobId) return false;
  ui.studyData = data;
  return true;
}

/** Reads the list after a saved change. A failed read is not a failed save. */
async function readBackStudy(): Promise<boolean> {
  // An unreadable cue file answers with an error and no cues rather than rejecting.
  const read = await refreshStudy().then(
    () => !ui.studyData?.error,
    () => false,
  );
  if (!read && ui.studyData) ui.studyData.stale = true;
  return read;
}

/** Hidden words changed: no copy until the preview is built with them. */
function studyMasksChanged(): void {
  if (!ui.study) return;
  ui.study.unchecked = true;
  refreshStudy()
    .then(render)
    .catch(() => showError(STUDY_READ_FAILED));
}

/**
 * My words can change in another window, and Ask AI's hidden words beside the
 * preview. Checked on every draw, so that no lines built with the older words
 * are ever drawn again. Mark times hold no words.
 */
function heedMasks(): void {
  const masks = JSON.stringify([
    (snapshot?.settings.my_words ?? []).filter((w) => w.hidden).map((w) => w.text),
    // Not the Study cues list: adding or removing there already reads the cues again.
    ui.detail ? hiddenFor(ui.ask, ui.detail.job_id) : [],
  ]);
  if (masks === heededMasks) return;
  heededMasks = masks;
  if (ui.study?.mode !== "times") studyMasksChanged();
}


function scrollReader(top: number): void {
  const scrollEl = root.querySelector<HTMLElement>(".rev-scroll");
  if (scrollEl) scrollEl.scrollTop = top;
}

function newStudyState(mode: StudyUiState["mode"]): StudyUiState {
  return {
    mode,
    shown: "",
    stamp: "",
    copyFailed: null,
    textReady: false,
    highlightId: null,
    back: {
      selectedTurnIndex: ui.selectedTurnIndex,
      selectedWordRange: ui.selectedWordRange ?? null,
      showMarkedOnly: ui.showMarkedOnly,
      scrollTop: root.querySelector<HTMLElement>(".rev-scroll")?.scrollTop ?? 0,
      playMs: ui.activePlayMs,
    },
  };
}

function focusStudyTurn(turnIndex: number, highlightId: string | null = null): void {
  if (!ui.study) return;
  if (ui.playingTurn != null) {
    dropPassage();
    api.stopPlayback().catch(() => {});
  }
  ui.study.highlightId = highlightId;
  ui.study.highlightTurn = turnIndex;
  // An opened quote's words are the passage in hand, so every tool acts on them.
  const opened = ui.detail?.highlights.find((h) => h.id === highlightId);
  if (opened) ui.selectedWordRange = { first: opened.first, last: opened.last };
  else if (ui.selectedTurnIndex !== turnIndex) ui.selectedWordRange = null;
  ui.hint = undefined;
  ui.selectedTurnIndex = turnIndex;
  ui.fixingBoundary = false;
  ui.fixTurnIndex = null;
}

async function showStudyPreview(mode: "preview" | "times"): Promise<void> {
  // A newer read is on its way and will show itself.
  if (!(await refreshStudy()) || !ui.studyData) return;
  ui.study ??= newStudyState(mode);
  ui.study.mode = mode;
  ui.study.unchecked = false;
  ui.study.shown = mode === "times" ? ui.studyData.times_text : ui.studyData.text;
  ui.study.stamp = (mode === "times" ? ui.studyData.times_stamp : ui.studyData.stamp) ?? "";
  ui.study.copyFailed = null;
  render();
  scrollReader(0);
}

/** One step back: preview to list, list or times to where the reader was. */
async function leaveStudy(): Promise<void> {
  const study = ui.study;
  if (!study || !ui.detail) return;
  if (study.mode === "preview") {
    study.mode = "list";
    render();
    return;
  }
  ui.study = null;
  if (study.textReady) {
    await selectJob(ui.detail.job_id);
    return;
  }
  dropPassage();
  api.stopPlayback().catch(() => {});
  ui.hint = undefined;
  ui.selectedTurnIndex = study.back.selectedTurnIndex;
  ui.selectedWordRange = study.back.selectedWordRange;
  ui.showMarkedOnly = study.back.showMarkedOnly;
  ui.activePlayMs = study.back.playMs;
  ui.fixTurnIndex = null;
  ui.fixingBoundary = false;
  render();
  scrollReader(study.back.scrollTop);
}

/** The Study cues preview draws no passages and its list draws one, so whatever needs the transcript leaves first. */
async function showTranscript(): Promise<void> {
  while (ui.study && ui.detail) await leaveStudy();
}

async function hideStudyWord(term: string | null, removeIndex?: number): Promise<void> {
  const jobId = ui.detail?.job_id;
  if (!jobId) return;
  const terms = [...studyMasks(ui, jobId)];
  if (term && !terms.includes(term)) terms.push(term);
  if (removeIndex !== undefined) terms.splice(removeIndex, 1);
  (ui.studyHidden ??= new Map()).set(jobId, terms);
  if (ui.study) ui.study.unchecked = true;
  render();
  await showStudyPreview("preview");
}

/** What the reader is told when an action fails; the raw error names paths. */
const STUDY_FAILED: Record<string, string> = {
  "study-context": STUDY_PLAY_FAILED,
  "study-choose": "The cue was not saved. Your transcript is unchanged. Try again.",
  "study-remove": "The cue was not removed. Try again.",
  "study-copy": "Copy did not work.",
};
const STUDY_HIDE_FAILED = "The preview could not be updated. Refresh it before you copy.";
const STUDY_READ_FAILED = "Study cues could not be opened. Your recording and transcript are safe. Try again.";

async function runStudyAction(action: string, el: HTMLElement): Promise<void> {
  try {
    await handleStudyAction(action, el);
  } catch (e) {
    const message = String(e).includes("listen to this passage again")
      ? "Play this passage to the end, then choose again."
      : (STUDY_FAILED[action] ?? STUDY_READ_FAILED);
    if (action === "study-copy" && ui.study) {
      // Nothing was compared, so the lines are not offered for copying by hand.
      ui.study.unchecked = true;
      render();
    } else {
      showStudyError(message);
    }
  }
}

async function handleStudyAction(action: string, el: HTMLElement): Promise<void> {
  const detail = ui.detail;
  if (!detail || ui.isPractice) return;
  const jobId = detail.job_id;
  const turnIndex = el.dataset.turnIndex === undefined ? null : Number(el.dataset.turnIndex);

  if (action === "open-study") {
    await refreshStudy();
    if (!ui.studyData) return;
    ui.study = newStudyState("list");
    const first =
      turnIndex ?? ui.selectedTurnIndex ?? resolveKeyMoments(detail)[0]?.turn_index ?? detail.turns[0]?.index;
    if (first !== undefined) focusStudyTurn(first);
    render();
    scrollReader(0);
  } else if (action === "study-back") {
    await leaveStudy();
  } else if (action === "study-context") {
    if (turnIndex !== null && ui.study?.mode === "list") focusStudyTurn(turnIndex);
    const startMs = Number(el.dataset.startMs);
    const endMs = Number(el.dataset.endMs);
    dropPassage();
    await api.playRange(jobId, startMs, endMs);
    startPlaybackTicker(startMs, endMs - startMs);
  } else if (action === "study-times") {
    await showStudyPreview("times");
  } else if (action === "study-preview") {
    await showStudyPreview("preview");
  } else if (action === "study-refresh") {
    await showStudyPreview(ui.study?.mode === "times" ? "times" : "preview");
  } else if (action === "study-copy" && ui.study) {
    const study = ui.study;
    const res = await api.copyStudyText(
      jobId,
      study.mode === "times" ? "times" : "cues",
      study.shown,
      study.stamp,
      studyRedactions(ui, jobId),
    );
    study.copyFailed = !res.ok && !res.changed ? STUDY_FAILED["study-copy"]! : null;
    if (res.changed) await refreshStudy();
    if (res.ok) showToast({ message: "Copied privately. Paste it yourself.", iconName: "copy" });
    else render();
  } else if (action === "study-unhide") {
    await hideStudyWord(null, Number(el.dataset.index));
  } else if (action === "study-choose") {
    await api.setStudyCue(jobId, el.dataset.highlightId!, el.dataset.kind as CueKind);
    await readBackStudy();
    render();
  } else if (action === "study-remove") {
    const removed = await api.removeStudyCue(jobId, el.dataset.highlightId!);
    await readBackStudy();
    if (!removed) {
      render();
      return;
    }
    showToast(
      { message: "Removed from Study cues.", iconName: "rotate-ccw", actionLabel: "Undo", actionId: "toast-undo" },
      async () => {
        try {
          await api.restoreStudyCue(jobId, removed);
        } catch {
          showStudyError("The cue was not put back. Try again.", "The cue was not put back. Add it again from its passage.");
          return;
        }
        clearToast();
        await readBackStudy();
        render();
      },
    );
    root.querySelector<HTMLElement>('[data-action="toast-undo"]')?.focus({ preventScroll: true });
  } else if (action === "study-open-cue") {
    const first = Number(el.dataset.first);
    const turn = detail.turns.find((t) => t.first_word <= first && t.last_word >= first);
    if (turn) {
      focusStudyTurn(turn.index, el.dataset.highlightId ?? null);
      render();
      root
        .querySelector<HTMLElement>(`.rev-turn[data-turn-index="${turn.index}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  } else if (action === "study-reload") {
    if (await readBackStudy()) render();
    else showStudyError(STUDY_READ_FAILED);
  } else if (action === "study-step") {
    const at = detail.turns.findIndex((t) => t.index === ui.selectedTurnIndex);
    const next = detail.turns[Math.max(0, at) + Number(el.dataset.step)];
    if (next) {
      focusStudyTurn(next.index);
      render();
    }
  } else if (action === "study-open-transcript") {
    ui.study = null;
    await selectJob(jobId);
  }
}

async function selectJob(jobId: string, jumpToResume = false): Promise<void> {
  try {
    ui.errorMessage = null;
    if (ui.detail && !ui.isPractice) {
      playPositions.set(ui.detail.job_id, ui.activePlayMs);
    }
    stopPlaybackTicker();
    if (!ui.isPractice) api.stopPlayback().catch(() => {});
    ui.study = null;
    if (ui.selectedJobId !== jobId || jobId === PRACTICE_JOB_ID) ui.studyData = null;
    if (jobId === PRACTICE_JOB_ID) {
      ui.isPractice = true;
      ui.selectedJobId = PRACTICE_JOB_ID;
      ui.detail = createPracticeDetail();
      ui.view = "detail";
      ui.aiOpen = false;
      ui.helpOpen = false;
      ui.menu = null;
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      ui.showMarkedOnly = false;
      ui.activePlayMs = 0;
      ui.activeTurnIndex = null;
      ui.selectedWordRange = null;
      ui.checkingSpots = false;
      ui.hint = undefined;
      ui.detail = withPracticeQueue(ui.detail);
      landed = false;
      render();
      return;
    }
    ui.isPractice = false;
    const opening = ui.view !== "detail" || ui.selectedJobId !== jobId;
    if (ui.selectedJobId !== jobId) {
      // The sheet, its ticks and its commands belong to the interview left behind.
      ui.aiOpen = false;
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      ui.whoOpen = false;
      ui.fixTurnIndex = null;
      ui.fixDraftText = undefined;
      ui.selectedWordRange = null;
      ui.checkingSpots = false;
      ui.hint = undefined;
      ui.suggestedLabels = [];
      ui.askingWhoForTurn = null;
      ui.audioLengthWarning = null;
      ui.showMarkedOnly = false;
      ui.activePlayMs = playPositions.get(jobId) ?? 0;
      ui.activeTurnIndex = null;
    }
    let detail = await api.getJobDetail(jobId);
    if (
      snapshot?.settings.word_match_mode !== "hear" &&
      detail.has_raw_transcript &&
      (detail.word_matches?.some((m) => m.auto_safe) ?? false)
    ) {
      detail = await api.applyAutoWordMatches(jobId);
    }
    ui.selectedJobId = jobId;
    ui.detail = detail;
    ui.view = "detail";
    ui.menu = null;
    ui.matchIndex = 0;
    ui.matchHeard = {};
    ui.matchPlaying = false;
    ui.matchResults = [];
    // Study cues failing to load must not keep the interview from opening. With
    // text there, the list is read only once Study cues opens.
    if (detail.has_raw_transcript) ui.studyData = null;
    else await refreshStudy().catch(() => {});
    if (jumpToResume) {
      const targetTurn = resumeTurnIndex(detail);
      if (targetTurn !== null) {
        ui.selectedTurnIndex = targetTurn;
        ui.selectedWordRange = null;
        await refreshSuggestionsForTurn(targetTurn);
      }
    }
    // Opening with something waiting lands on it too, whichever way it was opened.
    const waiting = detail.queue?.find((q) => q.kind !== "spot");
    if (waiting && (opening || ui.selectedTurnIndex === null)) {
      ui.showMarkedOnly = false;
      ui.selectedWordRange = null;
      ui.selectedTurnIndex = waiting.turn_index;
      await refreshSuggestionsForTurn(waiting.turn_index);
    }
    landed = Boolean(waiting && ui.selectedTurnIndex === waiting.turn_index);
    tabReleased = false;
    render();
    // Keys act on the passage, not on the button that opened the interview.
    if (landed) (document.activeElement as HTMLElement | null)?.blur();
    if (ui.selectedTurnIndex !== null) showTurn(ui.selectedTurnIndex);
  } catch (e) {
    showError(String(e));
  }
}

async function exportJobFormat(format: ExportFormat): Promise<void> {
  if (!ui.detail || !snapshot) return;
  const extMap: Record<ExportFormat, { name: string; ext: string }> = {
    docx: { name: "Word Document", ext: "docx" },
    markdown: { name: "Markdown", ext: "md" },
    txt: { name: "Plain Text", ext: "txt" },
    json: { name: "JSON", ext: "json" },
    srt: { name: "SRT Subtitles", ext: "srt" },
    vtt: { name: "WebVTT Subtitles", ext: "vtt" },
  };
  const info = extMap[format];
  const notes = snapshot.settings.notes_folder;
  const defaultPath =
    format === "markdown" && notes
      ? `${notes}\\${ui.detail.job_id}.${info.ext}`
      : `${ui.detail.job_id}.${info.ext}`;
  const dest = await save({
    defaultPath,
    filters: [{ name: info.name, extensions: [info.ext] }],
  });
  if (!dest) return;
  try {
    const msg = await api.exportJob(ui.detail.job_id, format, dest);
    ui.detail.last_export_format = format;
    snapshot = await api.getSnapshot();
    showToast({ message: msg, iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
}

async function pickNotesFolder(): Promise<void> {
  if (!snapshot) return;
  const picked = await open({ directory: true });
  if (typeof picked !== "string") return;
  try {
    snapshot = await api.saveSettings({ ...snapshot.settings, notes_folder: picked });
    showToast({ message: "Notes folder updated.", iconName: "folder" });
  } catch (e) {
    showError(String(e));
  }
}

async function handleAction(action: string, el: HTMLElement): Promise<void> {
  if (!snapshot) return;
  // It answers the last Copy; whatever is pressed next may make it untrue.
  ui.copyRefusal = null;

  const protectionHandled = await handleProtectionAction(action, ui.protection!, {
    render,
    toast: (message) => showToast({ message, iconName: "circle-check" }),
    fail: showError,
  });
  if (protectionHandled) return;

  if (action === "open-theme-table") {
    await openThemeTableView();
    return;
  }

  if (action === "open-chapter-note") {
    ui.menu = null;
    ui.aiOpen = false;
    ui.helpOpen = false;
    ui.matchAsideOpen = false;
    if (ui.themeTable) ui.themeTable.proofPackOpen = false;
    try {
      ui.chapterNote = { counts: await api.getChapterNote(), copyFailed: false };
    } catch (e) {
      showError(String(e));
      return;
    }
    render();
    document.getElementById(ui.chapterNote.counts.quotes ? "rev-note-copy" : "rev-note-close")?.focus();
    return;
  }

  if (action === "close-chapter-note") {
    ui.chapterNote = null;
    render();
    return;
  }

  if (action === "copy-chapter-note") {
    try {
      // Counted again, so a quote locked or changed since the sheet opened is in it.
      const counts = await api.getChapterNote();
      const text = chapterNoteText(counts);
      const res = text ? await api.copyPrivately(text) : null;
      ui.chapterNote = { counts, copyFailed: res?.ok === false };
      if (res?.ok) showToast({ message: "Copied the note.", iconName: "copy" });
      else render();
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "tt-menu-save") {
    toggleMenu({ type: "tt-save" }, el);
    return;
  }

  if (action === "tt-save-word") {
    ui.menu = null;
    const dest = await save({
      defaultPath: "Theme table.docx",
      filters: [{ name: "Word document", extensions: ["docx"] }],
    });
    if (typeof dest !== "string") return;
    await runThemeSave("docx", dest, getThemeState().wordsMode, false);
    return;
  }

  if (action === "tt-save-csv") {
    ui.menu = null;
    const dest = await save({
      defaultPath: "Theme table.csv",
      filters: [{ name: "Excel CSV", extensions: ["csv"] }],
    });
    if (typeof dest !== "string") return;
    await runThemeSave("csv", dest, getThemeState().wordsMode, false);
    return;
  }

  if (action === "tt-open-proof-pack") {
    ui.menu = null;
    ui.aiOpen = false;
    ui.helpOpen = false;
    ui.matchAsideOpen = false;
    getThemeState().proofPackOpen = true;
    ui.chapterNote = null;
    render();
    return;
  }

  if (action === "tt-close-proof-pack") {
    getThemeState().proofPackOpen = false;
    render();
    return;
  }

  if (action === "tt-save-pack") {
    const dest = await open({ directory: true });
    if (typeof dest !== "string") return;
    await runThemeSave("pack", dest, getThemeState().wordsMode, false);
    return;
  }

  if (action === "tt-save-retry") {
    const err = getThemeState().saveError;
    if (!err) return;
    await runThemeSave(err.format, err.destPath, err.wordsMode, false);
    return;
  }

  if (action === "tt-save-copy") {
    const err = getThemeState().saveError;
    if (!err) return;
    await runThemeSave(err.format, err.destPath, err.wordsMode, true);
    return;
  }

  if (action === "tt-save-error-dismiss") {
    getThemeState().saveError = null;
    render();
    return;
  }

  if (action === "tt-open-saved-folder") {
    if (lastSavedFolderPath) {
      await api.openSavedFolder(lastSavedFolderPath).catch((e) => showError(String(e)));
    }
    return;
  }

  if (action === "tt-view-mode") {
    const mode = el.dataset.mode === "detailed" ? "detailed" : "overview";
    getThemeState().viewMode = mode;
    render();
    return;
  }

  if (action === "tt-words-mode") {
    const mode = el.dataset.mode === "trimmed" ? "trimmed" : "spoken";
    getThemeState().wordsMode = mode;
    render();
    return;
  }

  if (action === "tt-sort-most-people") {
    const ts = getThemeState();
    ts.frozenOrder = ts.table ? ts.table.rows.map((r) => r.key) : null;
    render();
    return;
  }

  if (action === "tt-next-quote") {
    const ts = getThemeState();
    const cellKey = el.dataset.cellKey ?? "";
    const themeKey = el.dataset.themeKey ?? "";
    const person = el.dataset.person ?? "";
    const row = ts.table?.rows.find((r) => r.key === themeKey);
    const quotes = row?.quotes.filter((q) => q.speaker_code === person) ?? [];
    const next = nextOverviewQuoteKey(quotes, ts.overviewChoice[cellKey]);
    if (next) {
      ts.overviewChoice[cellKey] = next;
      render();
    }
    return;
  }

  if (action === "tt-play-quote") {
    const cardKey = el.dataset.cardKey ?? "";
    const jobId = el.dataset.jobId ?? "";
    const startMs = Number(el.dataset.startMs ?? 0);
    const endMs = Number(el.dataset.endMs ?? startMs);
    const ts = getThemeState();
    if (ts.playingKey === cardKey) {
      stopThemeQuotePlayback();
      render();
      return;
    }
    stopThemeQuotePlayback();
    ts.playingKey = cardKey;
    render();
    const win = replayWindowMs(startMs, endMs, endMs + 1000);
    try {
      await api.playRange(jobId, win.startMs, win.endMs);
      themePlayTimer = window.setTimeout(() => {
        stopThemeQuotePlayback();
        render();
      }, Math.max(200, win.durationMs));
    } catch (e) {
      stopThemeQuotePlayback();
      showError(String(e));
    }
    return;
  }

  if (action === "tt-quote-handle" || action === "tt-quote-menu") {
    if (suppressNextThemeClick) {
      suppressNextThemeClick = false;
      return;
    }
    const mode = action === "tt-quote-handle" ? "handle" : "menu";
    const themeKey = el.dataset.themeKey ?? "";
    const themeName = el.dataset.themeName ?? "";
    const jobId = el.dataset.jobId ?? "";
    const highlightIndex = Number(el.dataset.highlightIndex ?? 0);
    const highlightId = el.dataset.highlightId ?? "";
    const firstWord = Number(el.dataset.firstWord ?? 0);
    const person = el.dataset.person ?? "";
    ui.menu = {
      type: "tt-quote",
      themeKey,
      themeName,
      jobId,
      highlightIndex,
      highlightId,
      firstWord,
      person,
      mode,
    };
    ui.menuStyle = computeMenuStyle(el);
    render();
    return;
  }

  if (action === "tt-theme-handle") {
    if (suppressNextThemeClick) {
      suppressNextThemeClick = false;
      return;
    }
    ui.menu = {
      type: "tt-theme",
      themeKey: el.dataset.themeKey ?? "",
      themeName: el.dataset.themeName ?? "",
    };
    ui.menuStyle = computeMenuStyle(el);
    render();
    return;
  }

  if (action === "tt-open-move-list" && ui.menu?.type === "tt-quote") {
    ui.menu = { ...ui.menu, mode: "move-list" };
    render();
    return;
  }

  if (action === "tt-open-also-list" && ui.menu?.type === "tt-quote") {
    ui.menu = { ...ui.menu, mode: "also-list" };
    render();
    return;
  }

  if (action === "tt-move-quote-to" && ui.menu?.type === "tt-quote") {
    const m = ui.menu;
    const targetName = el.dataset.targetName ?? "";
    ui.menu = null;
    const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
    if (found && targetName) {
      await applyMoveThemeQuote(found.quote, m.themeKey, m.themeName, targetName, "move");
    }
    return;
  }

  if (action === "tt-also-put-in" && ui.menu?.type === "tt-quote") {
    const m = ui.menu;
    const targetName = el.dataset.targetName ?? "";
    ui.menu = null;
    const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
    if (found && targetName) {
      await applyMoveThemeQuote(found.quote, m.themeKey, m.themeName, targetName, "also");
    }
    return;
  }

  if (action === "tt-take-out" && ui.menu?.type === "tt-quote") {
    const m = ui.menu;
    ui.menu = null;
    const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
    if (found) {
      await applyMoveThemeQuote(found.quote, m.themeKey, m.themeName, null, "remove");
    }
    return;
  }

  if (action === "tt-new-theme-from-menu" && ui.menu?.type === "tt-quote") {
    const m = ui.menu;
    const mode = el.dataset.mode === "also" ? "also" : "move";
    ui.menu = null;
    const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
    if (found) {
      getThemeState().newThemePrompt = {
        afterThemeKey: m.themeKey,
        sourceThemeName: m.themeName,
        quote: found.quote,
        mode,
        draftName: "",
      };
      render();
      document.getElementById("tt-new-theme-input")?.focus();
    }
    return;
  }

  if (action === "tt-confirm-new-theme") {
    const ts = getThemeState();
    const prompt = ts.newThemePrompt;
    const input = document.getElementById("tt-new-theme-input") as HTMLInputElement | null;
    const name = (input?.value ?? prompt?.draftName ?? "").trim();
    if (!prompt || !name) return;
    ts.newThemePrompt = null;
    await applyMoveThemeQuote(
      prompt.quote,
      prompt.afterThemeKey,
      prompt.sourceThemeName,
      name,
      prompt.mode,
      prompt.afterThemeKey,
    );
    return;
  }

  if (action === "tt-cancel-new-theme") {
    getThemeState().newThemePrompt = null;
    render();
    return;
  }

  if (action === "tt-combine-with" && ui.menu?.type === "tt-theme") {
    const m = ui.menu;
    const targetName = el.dataset.targetName ?? "";
    ui.menu = null;
    if (targetName) {
      await applyCombineThemes(m.themeKey, m.themeName, targetName);
    }
    return;
  }

  if (action === "tt-start-rename" || action === "tt-start-rename-menu") {
    const ts = getThemeState();
    ui.menu = null;
    ts.renamingThemeKey = el.dataset.themeKey ?? null;
    ts.renameDraft = el.dataset.themeName ?? "";
    render();
    const input = document.getElementById("tt-rename-input") as HTMLInputElement | null;
    input?.focus();
    input?.select();
    return;
  }

  if (action === "tt-open-in-interview" && ui.menu?.type === "tt-quote") {
    const m = ui.menu;
    const openFix = el.dataset.fix === "true";
    ui.menu = null;
    stopThemeQuotePlayback();
    await selectJob(m.jobId);
    const turnIndex = await goToQuote(m.highlightIndex, m.firstWord);
    if (openFix && turnIndex !== null) openFixEditorForTurn(turnIndex);
    return;
  }

  if (action === "tt-go-left-out") {
    const first = getThemeState().table?.first_left_out;
    if (!first) return;
    stopThemeQuotePlayback();
    await selectJob(first.job_id);
    await goToQuote(first.highlight_index, first.first_word);
    return;
  }

  if (action === "toggle-help" || action === "guide-close") {
    if (ui.helpOpen) closeHelp();
    else openGuide();
    return;
  }

  if (action === "dismiss-guide-hint") {
    ui.guideHint = false;
    renderKeepingDrafts();
    focusAction("toggle-help");
    return;
  }

  if (action.startsWith("guide-") && ui.guide) {
    const { step } = ui.guide;
    if (action === "guide-next" && step >= 2) {
      closeHelp();
      return;
    }
    ui.guide = {
      step: action === "guide-next" ? step + 1 : action === "guide-back" ? Math.max(0, step - 1) : step,
      all: action === "guide-all",
    };
    renderKeepingDrafts();
    if (ui.guide.all) focusAction("guide-return");
    else showGuideStep();
    return;
  }

  if (action === "toggle-match-aside") {
    ui.menu = null;
    ui.chapterNote = null;
    ui.matchAsideOpen = !ui.matchAsideOpen;
    if (ui.matchAsideOpen) {
      ui.aiOpen = false;
      ui.helpOpen = false;
      ui.matchIndex = 0;
    }
    render();
    return;
  }

  if (action === "play-specific-match") {
    const startMs = Number(el.dataset.startMs ?? "0");
    const endMs = Number(el.dataset.endMs ?? "0");
    if (ui.detail) {
      await api.playWordMatch(ui.detail.job_id, startMs, endMs).catch((e) => showError(String(e)));
    }
    return;
  }

  if (action === "play-current-match") {
    await playCurrentWordMatch();
    return;
  }

  if (action === "accept-current-match") {
    await acceptCurrentWordMatch();
    return;
  }

  if (action === "refuse-current-match") {
    await refuseCurrentWordMatch();
    return;
  }

  if (action === "undo-word-match") {
    const matchId = el.dataset.matchId;
    if (matchId && ui.detail) {
      try {
        takeEdited(await api.undoAppliedWordMatch(ui.detail.job_id, matchId));
        showToast({ message: "Original word restored.", iconName: "rotate-ccw" });
      } catch (e) {
        showError(String(e));
      }
    }
    return;
  }

  if (action === "open-practice") {
    ui.helpOpen = false;
    await selectJob(PRACTICE_JOB_ID);
    return;
  }

  if (action === "open-notes-folder") {
    await api.openNotesFolder().catch((e) => showError(String(e)));
    return;
  }

  if (action === "reset-tips") {
    try {
      snapshot = await api.saveSettings({ ...snapshot.settings, tips_seen: [] });
      showToast({ message: "The tips are back", iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "start-record-from-review") {
    ui.helpOpen = false;
    try {
      snapshot = await api.startRecording();
      showToast({ message: "Recording started.", iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "import-audio-review") {
    const picked = await open({
      multiple: true,
      filters: [{ name: "Audio", extensions: ["wav", "m4a", "mp3", "flac", "ogg"] }],
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    for (const p of paths) {
      try {
        snapshot = await api.importAudio(p, true);
        showToast({ message: importedMessage(snapshot!), iconName: "circle-check" });
      } catch (e) {
        showError(String(e));
      }
    }
    return;
  }

  if (action === "open-study" || action.startsWith("study-")) {
    await runStudyAction(action, el);
    return;
  }

  if (action === "go-list") {
    ui.study = null;
    if (ui.detail && !ui.isPractice) {
      playPositions.set(ui.detail.job_id, ui.activePlayMs);
    }
    stopPlaybackTicker();
    if (!ui.isPractice) api.stopPlayback().catch(() => {});
    ui.view = "list";
    ui.isPractice = false;
    ui.menu = null;
    ui.aiOpen = false;
    ui.helpOpen = false;
    ui.deleteDialogOpen = false;
    snapshot = await api.getSnapshot().catch(() => snapshot!);
    render();
    return;
  }

  if (action === "open-job") {
    const jobId = el.dataset.jobId;
    if (jobId) await selectJob(jobId);
    return;
  }

  if (action === "continue-job") {
    const jobId = el.dataset.jobId;
    if (jobId) await selectJob(jobId, true);
    return;
  }

  if (action === "next-passage") {
    await tabOn();
    return;
  }

  if (action === "check-spots") {
    ui.checkingSpots = true;
    await goNext(null);
    return;
  }

  if (action === "play-passage") {
    await playPassage();
    return;
  }

  if (action === "sounds-right") {
    await soundsRight();
    return;
  }

  if (action === "quote-passage") {
    await quotePassage();
    return;
  }

  if (action === "cant-tell") {
    await cantTell(Number(el.dataset.pair ?? 0));
    return;
  }

  if (action === "cant-tell-selection") {
    const turnIdx = Number(el.dataset.turnIndex);
    const input = document.getElementById("rev-fix-input") as HTMLTextAreaElement | null;
    if (!input) return;
    const turn = ui.detail?.turns.find((t) => t.index === turnIdx);
    if (turn && input.value !== turn.text) {
      // Other edits are waiting, so the marker joins them and Save writes all.
      ui.fixDraftText = unclearOver(input.value, input.selectionStart, input.selectionEnd);
      render();
      return;
    }
    await markUnclear(turnIdx, wordsBetween(turnIdx, input.selectionStart, input.selectionEnd));
    return;
  }

  if (action === "jump-pin") {
    if (!ui.detail || !ui.detail.has_audio) return;
    const turnIdx = Number(el.dataset.turnIndex);
    const offsetMs = Number(el.dataset.offsetMs ?? 0);
    if (!Number.isNaN(turnIdx)) {
      await goToTurn(turnIdx);
      await playPassage();
    } else if (!ui.isPractice) {
      await api.replayMark(ui.detail.job_id, offsetMs).catch((e) => showError(String(e)));
      startPlaybackTicker(Math.max(0, offsetMs - 5000), 10_000);
    }
    return;
  }

  if (action === "show-finish") {
    clearToast();
    render();
    const page = root.querySelector<HTMLElement>(".rev-scroll");
    if (page) page.scrollTop = 0;
    return;
  }

  if (action === "open-who") {
    ui.menu = null;
    ui.whoOpen = true;
    render();
    return;
  }

  if (action === "close-who") {
    ui.whoOpen = false;
    render();
    return;
  }

  if (action === "swap-voices") {
    if (!ui.detail) return;
    try {
      ui.detail = await api.swapVoices(ui.detail.job_id);
      showToast({ message: "Swapped the voices.", iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "play-voice-sample") {
    if (!ui.detail) return;
    const speaker = el.dataset.speaker ?? "";
    if (!speaker) return;
    try {
      await api.playVoiceSample(ui.detail.job_id, speaker);
      showToast({ message: "Playing voice sample.", iconName: "circle-check" });
    } catch {
      // Sample playback failure is non-blocking; the student can still label speakers.
    }
    return;
  }

  if (action === "save-who") {
    if (!ui.detail) return;
    const inputs = [...root.querySelectorAll<HTMLInputElement>("input[data-who-label]")];
    const entries = inputs.map((inp) => ({
      label: inp.dataset.whoLabel ?? "",
      code: inp.value.trim(),
    }));
    try {
      ui.detail = await api.saveWhoInInterview(ui.detail.job_id, entries);
      ui.whoOpen = false;
      showToast({ message: "Saved speaker codes.", iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "find-audio") {
    if (!ui.detail) return;
    const picked = await open({
      multiple: false,
      filters: [{ name: "Audio", extensions: ["wav", "m4a", "mp3", "flac", "ogg", "opus", "aac"] }],
    });
    if (typeof picked !== "string") return;
    try {
      const res = await api.replaceJobAudio(ui.detail.job_id, picked);
      ui.detail = res.detail;
      ui.audioLengthWarning = res.length_mismatch
        ? "This sound file is a different length than the transcript. Check the timing before locking."
        : null;
      showToast({ message: "Sound file linked.", iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "open-fix-words") {
    const turnIdx = Number(el.dataset.turnIndex);
    if (!Number.isNaN(turnIdx)) openFixEditorForTurn(turnIdx);
    return;
  }

  if (action === "cancel-fix") {
    ui.fixTurnIndex = null;
    ui.fixDraftText = undefined;
    render();
    return;
  }

  if (action === "save-fix") {
    if (!ui.detail) return;
    const turnIdx = Number(el.dataset.turnIndex ?? ui.fixTurnIndex);
    const turn = ui.detail.turns.find((t) => t.index === turnIdx);
    const input = document.getElementById("rev-fix-input") as HTMLTextAreaElement | null;
    const nextText = (input?.value ?? ui.fixDraftText ?? "").trim();
    if (!turn || !nextText) {
      showError("A line cannot be empty.");
      return;
    }
    try {
      const fixesBefore = ui.detail.fixes ?? [];
      ui.detail = await api.replaceWords(ui.detail.job_id, turn.first_word, turn.last_word, nextText);
      const added = addedFixes(fixesBefore, ui.detail.fixes ?? []);
      const jobId = ui.detail.job_id;
      ui.fixTurnIndex = null;
      ui.fixDraftText = undefined;
      ui.selectedTurnIndex = turnIdx;
      ui.selectedWordRange = null;
      pendingWord = wordToRemember(turn.text, nextText, snapshot.settings.my_words ?? [], MAX_MY_WORDS);
      showToast(
        {
          message: "Words saved. Listen again before locking.",
          iconName: "rotate-ccw",
          ...(added.length > 0 ? { actionLabel: "Undo", actionId: "toast-undo" } : {}),
          second: pendingWord
            ? { label: `Add \u201c${pendingWord}\u201d to My words`, actionId: "add-my-word" }
            : undefined,
        },
        added.length > 0 ? () => undoFixes(jobId, added) : undefined,
        pendingWord ? 10_000 : undefined,
      );
      await playPassage();
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "add-my-word") {
    const word = pendingWord;
    if (!word) return;
    pendingWord = null;
    try {
      snapshot = await api.saveSettings({
        ...snapshot.settings,
        my_words: [...(snapshot.settings.my_words ?? []), { text: word, hidden: startsWithTitle(word) }],
      });
      showToast(
        {
          message: `\u201c${word}\u201d is in My words.`,
          iconName: "circle-check",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          const now = snapshot!;
          snapshot = await api.saveSettings({
            ...now.settings,
            my_words: (now.settings.my_words ?? []).filter((w) => w.text !== word),
          });
          clearToast();
          render();
        },
      );
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "pick-reading") {
    const turnIndex = Number(el.dataset.turnIndex);
    if (ui.selectedTurnIndex !== turnIndex) return;
    await pickReading(el.dataset.side === "second" ? "second" : "first", Number(el.dataset.pair ?? 0));
    return;
  }

  if (action === "undo-fix") {
    if (!ui.detail) return;
    const fixIdx = Number(el.dataset.fixIndex);
    if (Number.isNaN(fixIdx)) return;
    try {
      takeEdited(await api.undoFix(ui.detail.job_id, fixIdx));
      showToast({ message: "First words restored.", iconName: "rotate-ccw" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "unlock-highlight") {
    if (!ui.detail) return;
    const hlIdx = Number(el.dataset.highlightIndex);
    try {
      ui.detail = await api.setHighlightChecked(ui.detail.job_id, hlIdx, false);
      showToast({ message: "Quote unlocked.", iconName: "rotate-ccw" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "focus-label") {
    const turnIdx = Number(el.dataset.turnIndex);
    if (!Number.isNaN(turnIdx)) {
      ui.selectedTurnIndex = turnIdx;
      await refreshSuggestionsForTurn(turnIdx);
      render();
      document.getElementById(`rev-label-input-${turnIdx}`)?.focus();
    }
    return;
  }

  if (action === "add-label") {
    if (!ui.detail) return;
    const turnIdx = Number(el.dataset.turnIndex);
    const label = (el.dataset.label ?? "").trim();
    const turn = ui.detail.turns.find((t) => t.index === turnIdx);
    if (!turn || !label) return;
    try {
      if (!(await labelPassage(turnIdx, label))) return;
      showToast({ message: `Added label ${label}.`, iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "remove-label") {
    if (!ui.detail) return;
    const hlIdx = Number(el.dataset.highlightIndex);
    const label = (el.dataset.label ?? "").trim();
    if (!label) return;
    try {
      ui.detail = await api.moveQuoteLabel(ui.detail.job_id, hlIdx, label, null);
      if (ui.selectedTurnIndex !== null) await refreshSuggestionsForTurn(ui.selectedTurnIndex);
      render();
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "menu-fmt") {
    toggleMenu({ type: "fmt" }, el);
    return;
  }

  if (action === "menu-more") {
    toggleMenu({ type: "more" }, el);
    return;
  }

  if (action === "menu-speaker") {
    const idx = Number(el.dataset.turnIndex);
    if (!Number.isNaN(idx)) toggleMenu({ type: "speaker", turnIndex: idx }, el);
    return;
  }

  if (action === "export-primary") {
    const fmt = ui.detail?.last_export_format ?? snapshot.settings.last_export_format;
    await exportJobFormat(fmt);
    return;
  }

  if (action === "export-format") {
    const fmt = el.dataset.format as ExportFormat | undefined;
    ui.menu = null;
    if (fmt) await exportJobFormat(fmt);
    return;
  }

  if (action === "pick-notes-folder") {
    ui.menu = null;
    await pickNotesFolder();
    return;
  }

  if (action === "open-web-page") {
    await api.openWebPage(el.dataset.page as "privacy" | "support").catch((e) => showError(String(e)));
    return;
  }

  if (action === "open-folder") {
    ui.menu = null;
    await api.openJobFolder().catch((e) => showError(String(e)));
    return;
  }

  if (action === "export-portable") {
    ui.menu = null;
    if (!ui.detail) return;
    ui.aiOpen = false;
    ui.helpOpen = false;
    ui.matchAsideOpen = false;
    ui.chapterNote = null;
    ui.copyingJobId = ui.detail.job_id;
    render();
    root.querySelector<HTMLElement>('[data-action="copy-choose-folder"]')?.focus();
    return;
  }

  if (action === "close-copy-sheet") {
    ui.copyingJobId = null;
    render();
    return;
  }

  if (action === "copy-choose-folder") {
    if (!ui.detail) return;
    const dest = await open({ directory: true });
    if (typeof dest !== "string") return;
    try {
      const msg = await api.exportPortableJob(ui.detail.job_id, dest);
      ui.copyingJobId = null;
      showToast({ message: msg, iconName: "folder" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "toggle-marked-only") {
    ui.menu = null;
    ui.showMarkedOnly = !ui.showMarkedOnly;
    render();
    // Keys must not act on a passage the filter just hid.
    if (ui.selectedTurnIndex !== null && !root.querySelector(`.rev-turn[data-turn-index="${ui.selectedTurnIndex}"]`)) {
      ui.selectedTurnIndex = null;
      ui.selectedWordRange = null;
      render();
    }
    return;
  }

  if (action === "open-speech-page") {
    ui.menu = null;
    render();
    await api.openSpeechPage(el.dataset.page as "speech-files" | "models").catch((e) => showError(String(e)));
    return;
  }

  if (action === "transcribe-job") {
    ui.menu = null;
    if (!ui.detail) return;
    const summary = snapshot.jobs.find((j) => j.job_id === ui.detail!.job_id);
    try {
      ui.errorMessage = null;
      if (summary?.paused) {
        snapshot = await api.resumeQueue();
        showToast({ message: "Resumed transcription." });
      } else {
        snapshot = await api.enqueueTranscription(ui.detail.job_id);
        showToast({ message: "Queued for background transcription." });
      }
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "open-delete") {
    ui.menu = null;
    ui.deleteDialogOpen = true;
    render();
    root.querySelector<HTMLElement>('[data-action="cancel-delete"]')?.focus({ preventScroll: true });
    return;
  }

  if (action === "cancel-delete" || action === "cancel-delete-backdrop") {
    ui.deleteDialogOpen = false;
    render();
    return;
  }

  if (action === "confirm-delete") {
    if (!ui.detail) return;
    const id = ui.detail.job_id;
    ui.deleteDialogOpen = false;
    stopPlaybackTicker();
    try {
      snapshot = await api.deleteJob(id);
      ui.detail = null;
      ui.selectedJobId = null;
      ui.view = "list";
      ui.aiOpen = false;
      showToast({ message: "Interview deleted.", iconName: "trash-2" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "select-turn") {
    const idx = Number(el.dataset.turnIndex);
    ui.menu = null;
    ui.hint = undefined;
    ui.hidingTurn = null;
    landed = false;
    tabReleased = false;
    if (ui.playingTurn != null && ui.playingTurn !== idx) {
      dropPassage();
      if (!ui.isPractice) void api.stopPlayback().catch(() => {});
    }
    if (!(snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewQuote)) {
      const next = withTipSeen(snapshot.settings, TIP_IDS.reviewQuote);
      snapshot.settings = next;
      void api.saveSettings(next).catch(() => {});
    }
    // Study cues always shows one passage, so a second click must not swap it.
    if (ui.study && ui.selectedTurnIndex === idx) return;
    if (ui.selectedTurnIndex === idx) {
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
    } else {
      ui.selectedTurnIndex = idx;
      ui.fixingBoundary = false;
      ui.selectedWordRange = null;
      await refreshSuggestionsForTurn(idx);
      const turn = ui.detail?.turns.find((t) => t.index === idx);
      if (turn && ui.detail && !ui.isPractice) {
        void api.setLastWord(ui.detail.job_id, turn.first_word).catch(() => {});
      }
    }
    render();
    return;
  }

  if (action === "toggle-fix") {
    ui.fixingBoundary = !ui.fixingBoundary;
    render();
    return;
  }

  if (action === "rename-job") {
    if (!ui.detail) return;
    const input = document.getElementById("rev-rename-input") as HTMLInputElement | null;
    const nextName = input?.value.trim() ?? "";
    if (!nextName) {
      showError("Enter a name for this interview.");
      return;
    }
    ui.menu = null;
    try {
      ui.detail = await api.renameJob(ui.detail.job_id, nextName);
      snapshot = await api.getSnapshot();
      showToast({ message: `Renamed to ${nextName}.`, iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "toggle-hiding") {
    const turnIdx = Number(el.dataset.turnIndex);
    ui.hidingTurn = ui.hidingTurn === turnIdx ? null : turnIdx;
    render();
    root.querySelector<HTMLElement>('[data-action="toggle-hiding"]')?.focus();
    return;
  }

  if (action === "toggle-hidden-word") {
    if (!ui.detail) return;
    const word = Number(el.dataset.wordIndex);
    try {
      ui.detail = await api.toggleHiddenWord(ui.detail.job_id, Number(el.dataset.highlightIndex), word);
      render();
      root.querySelector<HTMLElement>(`[data-action="toggle-hidden-word"][data-word-index="${word}"]`)?.focus();
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "remove-highlight") {
    await removeQuote(Number(el.dataset.highlightIndex), "Quote removed.");
    return;
  }

  if (action === "play-turn" || action === "play-start") {
    if (!ui.detail || !ui.detail.has_audio) return;
    if (action === "play-turn") {
      const turnIdx = Number(el.dataset.turnIndex);
      if (!Number.isNaN(turnIdx)) {
        await goToTurn(turnIdx);
        await playPassage();
        return;
      }
    }
    const startMs = action === "play-start" ? 0 : Number(el.dataset.startMs ?? 0);
    if (ui.isPractice) {
      startPlaybackTicker(startMs, 8_000);
      return;
    }
    try {
      await api.playFrom(ui.detail.job_id, startMs);
      startPlaybackTicker(startMs);
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "replay-mark") {
    if (!ui.detail || !ui.detail.has_audio) return;
    const offsetMs = Number(el.dataset.offsetMs ?? 0);
    if (ui.isPractice) {
      startPlaybackTicker(Math.max(0, offsetMs - 5000), 10_000);
      return;
    }
    try {
      await api.replayMark(ui.detail.job_id, offsetMs);
      startPlaybackTicker(Math.max(0, offsetMs - 5000), 15_000);
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "replay-boundary") {
    if (!ui.detail || !ui.detail.has_audio) return;
    const turnIdx = Number(el.dataset.turnIndex);
    const turn = ui.detail.turns.find((t) => t.index === turnIdx);
    const startMs = Math.max(0, (turn?.boundary_ms_after ?? turn?.end_ms ?? 0) - 2000);
    try {
      await api.replayBoundary(ui.detail.job_id, turnIdx);
      startPlaybackTicker(startMs, 4_000);
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "player-toggle") {
    if (!ui.detail || !ui.detail.has_audio) return;
    if (ui.isListening) {
      if (!ui.isPractice) playPositions.set(ui.detail.job_id, ui.activePlayMs);
      stopPlaybackTicker();
      if (!ui.isPractice) await api.stopPlayback().catch(() => {});
      render();
    } else {
      const startMs = ui.activePlayMs >= ui.detail.duration_ms ? 0 : ui.activePlayMs;
      if (ui.isPractice) {
        startPlaybackTicker(startMs);
        return;
      }
      try {
        await api.playFrom(ui.detail.job_id, startMs);
        startPlaybackTicker(startMs);
      } catch (e) {
        showError(String(e));
      }
    }
    return;
  }

  if (action === "move-word-next" || action === "move-word-prev") {
    if (!ui.detail) return;
    const turnIdx = Number(el.dataset.turnIndex);
    const direction = action === "move-word-next" ? "next" : "previous";
    const reverse = direction === "next" ? "previous" : "next";
    const jobId = ui.detail.job_id;
    try {
      ui.detail = await api.moveWords(jobId, turnIdx, direction, 1);
      showToast(
        {
          message: direction === "next" ? "Moved last word down." : "Moved first word back.",
          iconName: "rotate-ccw",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          ui.detail = await api.moveWords(jobId, turnIdx, reverse, 1);
          clearToast();
          render();
        },
      );
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "toggle-highlight") {
    if (!ui.detail) return;
    const hlIdx = Number(el.dataset.highlightIndex);
    const hl = ui.detail.highlights.find((h) => h.index === hlIdx);
    if (!hl) return;
    const prevChecked = hl.checked;
    const jobId = ui.detail.job_id;
    try {
      ui.detail = await api.setHighlightChecked(jobId, hlIdx, !prevChecked);
      showToast(
        {
          message: !prevChecked ? "Quote marked checked." : "Quote unchecked.",
          iconName: "circle-check",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          ui.detail = await api.setHighlightChecked(jobId, hlIdx, prevChecked);
          clearToast();
          render();
        },
      );
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "copy-quote") {
    if (!ui.detail) return;
    const jobId = ui.detail.job_id;
    const hlIdx = Number(el.dataset.highlightIndex);
    const refuse = (message: string, text: string | null = null) => {
      ui.copyRefusal = { jobId, highlightIndex: hlIdx, message, text };
      render();
      // The card can end under the floating player.
      root.querySelector(".rev-copy-refusal")?.scrollIntoView({ block: "nearest" });
    };
    try {
      const q = await api.getCodedQuote(jobId, hlIdx);
      const res = await api.copyPrivately(q);
      if (res.ok) showToast({ message: "Copied coded quote.", iconName: "copy" });
      else refuse("Windows did not accept the copy. Select the text below and press Ctrl+C.", q);
    } catch (e) {
      const reason = String(e);
      refuse(`${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`);
    }
    return;
  }

  if (action === "assign-speaker") {
    if (!ui.detail) return;
    const turnIdx = Number(el.dataset.turnIndex);
    const speaker = el.dataset.speaker || null;
    const turn = ui.detail.turns.find((t) => t.index === turnIdx);
    if (!turn) return;
    const prevSpeaker = turn.speaker;
    const jobId = ui.detail.job_id;
    ui.menu = null;
    // A new speaker can join turns together, which renumbers them, so the
    // words in hand are found again.
    const held = passageInHand(ui.detail, turnIdx, ui.selectedWordRange)!;
    const assign = async (name: string | null) => {
      ui.detail = await api.assignSpeaker(jobId, turn.first_word, turn.last_word, name);
      const now = ui.detail.turns.find((t) => held.first >= t.first_word && held.first <= t.last_word);
      ui.selectedTurnIndex = now?.index ?? null;
      ui.selectedWordRange = { first: held.first, last: held.last };
      ui.askingWhoForTurn = null;
    };
    try {
      await assign(speaker);
      showToast(
        {
          message: `Speaker changed to ${speaker ?? "Unlabelled"}.`,
          iconName: "circle-check",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          await assign(prevSpeaker);
          clearToast();
          render();
        },
      );
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "save-speaker-code") {
    if (!ui.detail) return;
    const label = el.dataset.speaker;
    const input = document.getElementById("rev-speaker-code-input") as HTMLInputElement | null;
    if (!label || !input) return;
    ui.menu = null;
    try {
      ui.detail = await api.setParticipantCode(ui.detail.job_id, label, input.value.trim());
      showToast({ message: `Saved code for ${label}.`, iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "toggle-ai") {
    ui.menu = null;
    ui.chapterNote = null;
    ui.aiOpen = !ui.aiOpen;
    if (ui.aiOpen) {
      // Bound before the first draw, so nothing of another interview is shown.
      if (ui.detail) forInterview(ui.ask, ui.detail.job_id);
      ui.matchAsideOpen = false;
      ui.helpOpen = false;
      if (ui.themeTable) ui.themeTable.proofPackOpen = false;
    }
    render();
    if (ui.aiOpen) await asking.open(ui.detail && askMark(ui.detail.job_id));
    else focusAskButton();
    return;
  }

  if (action === "show-answered") {
    clearToast();
    if (answeredJob) await openAsk(answeredJob);
    return;
  }

  if (action.startsWith("ask-")) {
    await asking.action(action, el);
    return;
  }

  if (action === "toast-undo") {
    const fn = undoAction;
    if (fn) {
      try {
        await fn();
      } catch (e) {
        showError(String(e));
      }
    }
    return;
  }
}

root.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target) return;

  // Seek click on player ribbon
  const seekBtn = target.closest<HTMLElement>('[data-action="player-seek"]');
  if (seekBtn && ui.detail && ui.detail.has_audio) {
    const rect = seekBtn.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
    const targetMs = Math.round(pct * ui.detail.duration_ms);
    playPositions.set(ui.detail.job_id, targetMs);
    api.playFrom(ui.detail.job_id, targetMs).catch((e) => showError(String(e)));
    startPlaybackTicker(targetMs);
    return;
  }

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
  handleAction(action, actionEl).catch((e) => showError(String(e)));
});

let dragAnchorWord: number | null = null;

root.addEventListener("mousedown", (ev) => {
  const wordEl = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".rev-word");
  if (wordEl && wordEl.dataset.wordIndex !== undefined) {
    dragAnchorWord = Number(wordEl.dataset.wordIndex);
  }
});

root.addEventListener("mouseup", (ev) => {
  if (dragAnchorWord === null || !ui.detail) return;
  const wordEl = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".rev-word");
  const focusWord = wordEl?.dataset.wordIndex !== undefined ? Number(wordEl.dataset.wordIndex) : null;
  const anchor = dragAnchorWord;
  dragAnchorWord = null;
  if (wordEl?.dataset.action === "toggle-hidden-word") return;
  if (focusWord === null || focusWord === anchor) return;
  const clamped = clampSelectionToSameSpeaker(ui.detail, anchor, focusWord);
  if (clamped) {
    ui.selectedWordRange = clamped;
    if (ui.study) {
      ui.study.highlightId = null;
      // A hint about the words picked before would describe the wrong ones.
      ui.hint = undefined;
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
  } else if (target?.id === "tt-rename-input") {
    getThemeState().renameDraft = (target as HTMLInputElement).value;
  } else if (target?.id === "tt-new-theme-input" && getThemeState().newThemePrompt) {
    getThemeState().newThemePrompt!.draftName = (target as HTMLInputElement).value;
  }
});

// Pointer drag for theme table: mouse anywhere on a quote, touch/pen from handle,
// and theme combine from the theme handle.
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
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    dragWasMoved = false;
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
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    dragWasMoved = false;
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
  const dist = Math.hypot(ev.clientX - dragStartX, ev.clientY - dragStartY);
  ts.drag.movedPx = dist;
  ts.drag.pointerX = ev.clientX;
  ts.drag.pointerY = ev.clientY;
  if (dist >= 6 && !dragWasMoved) {
    dragWasMoved = true;
    render();
    dragScrollRaf = window.requestAnimationFrame(stepDragAutoScroll);
  }
  if (!dragWasMoved) return;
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
  if (!dragWasMoved) {
    return;
  }
  suppressNextThemeClick = true;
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
        ).catch((e) => showError(String(e)));
        return;
      }
    }
  } else if (drag.kind === "theme" && drag.targetThemeKey && drag.targetThemeKey !== drag.sourceThemeKey) {
    const targetRow = ts.table?.rows.find((r) => r.key === drag.targetThemeKey);
    if (targetRow) {
      void applyCombineThemes(drag.sourceThemeKey, drag.sourceThemeName, targetRow.name).catch(
        (e) => showError(String(e)),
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
  if (target.dataset.noteHighlight !== undefined && ui.detail && !ui.isPractice) {
    const hlIdx = Number(target.dataset.noteHighlight);
    void api
      .setHighlightNote(ui.detail.job_id, hlIdx, target.value.trim())
      .then((next) => {
        ui.detail = next;
      })
      .catch((e) => showError(String(e)));
    return;
  }
  if (target.dataset.ask !== undefined && target.type !== "text") {
    void asking.change(target).catch((e) => showError(String(e)));
  }
});

async function playCurrentWordMatch(): Promise<void> {
  const matches = ui.detail?.word_matches ?? [];
  if (!ui.detail || matches.length === 0) return;
  const idx = Math.min(Math.max(0, ui.matchIndex ?? 0), matches.length - 1);
  const cur = matches[idx];
  const key = `${cur.entry.toLowerCase()}:${cur.first}-${cur.last}`;
  ui.matchPlaying = true;
  render();
  try {
    await api.playWordMatch(ui.detail.job_id, cur.start_ms, cur.end_ms);
    ui.matchHeard = { ...(ui.matchHeard ?? {}), [key]: true };
  } catch (e) {
    showError(String(e));
  } finally {
    ui.matchPlaying = false;
    render();
  }
}

async function acceptCurrentWordMatch(): Promise<void> {
  const matches = ui.detail?.word_matches ?? [];
  if (!ui.detail || matches.length === 0) return;
  const idx = Math.min(Math.max(0, ui.matchIndex ?? 0), matches.length - 1);
  const cur = matches[idx];
  try {
    takeEdited(await api.applyWordMatch(ui.detail.job_id, cur.first, cur.last, cur.entry));
    ui.matchResults = [...(ui.matchResults ?? []), { entry: cur.entry, text: cur.text, accepted: true }];
    ui.matchIndex = Math.min(ui.matchIndex ?? 0, Math.max(0, (ui.detail.word_matches?.length ?? 1) - 1));
    render();
  } catch (e) {
    showError(String(e));
  }
}

async function refuseCurrentWordMatch(): Promise<void> {
  const matches = ui.detail?.word_matches ?? [];
  if (!ui.detail || matches.length === 0) return;
  const idx = Math.min(Math.max(0, ui.matchIndex ?? 0), matches.length - 1);
  const cur = matches[idx];
  try {
    ui.detail = await api.refuseWordMatch(ui.detail.job_id, cur.first, cur.last, cur.entry);
    ui.matchResults = [...(ui.matchResults ?? []), { entry: cur.entry, text: cur.text, accepted: false }];
    ui.matchIndex = Math.min(ui.matchIndex ?? 0, Math.max(0, (ui.detail.word_matches?.length ?? 1) - 1));
    render();
  } catch (e) {
    showError(String(e));
  }
}

// On the document, because a passage in hand leaves focus on the body, outside the root.
document.addEventListener("keydown", (ev) => {
  const target = ev.target as HTMLElement | null;

  // No review shortcut reaches an interview that is locked or being prepared.
  if (reviewGated()) {
    if (ev.key === "Enter" && target?.dataset.field === "recovery-code") {
      ev.preventDefault();
      root.querySelector<HTMLElement>('[data-action="unlock-interviews"]')?.click();
    }
    return;
  }

  // With the guide up, keys are its own: no passage plays, locks or moves behind it.
  if (ui.helpOpen && ui.guide && !ui.menu && !ui.deleteDialogOpen) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeHelp();
      return;
    }
    // A field clicked on the page behind still takes its own Enter.
    if (!target?.matches("input, textarea")) return;
  }

  if (ev.key !== "Escape" && target?.closest(".ask-sheet, .ask-pick")) {
    if (ev.key === "Enter" && target.id === "ask-hide") {
      ev.preventDefault();
      void asking.hide(target as HTMLInputElement);
    }
    return;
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
      })().catch((e) => showError(String(e)));
    }
    return;
  }

  if (target?.id === "rev-fix-input") {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      const saveBtn = root.querySelector<HTMLElement>('[data-action="save-fix"]');
      if (saveBtn) handleAction("save-fix", saveBtn).catch((e) => showError(String(e)));
      return;
    }
    if (ev.key === " " && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      if (ui.fixTurnIndex !== null && ui.fixTurnIndex !== undefined) {
        ui.selectedTurnIndex = ui.fixTurnIndex;
        void playPassage();
      }
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      ui.fixTurnIndex = null;
      ui.fixDraftText = undefined;
      render();
      return;
    }
    return;
  }

  const button = (ev.key === "Enter" || ev.key === " ") && target?.closest("button");
  if (button && (ui.study || button.dataset.action === "open-study")) return;

  // My words keys belong to the transcript; Study cues has its own passage keys.
  if (
    !ui.study &&
    ui.matchAsideOpen &&
    snapshot?.settings.word_match_mode === "hear" &&
    (ui.detail?.word_matches?.length ?? 0) > 0 &&
    !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    !ev.altKey
  ) {
    const k = ev.key.toLowerCase();
    const cur = ui.detail!.word_matches![Math.min(Math.max(0, ui.matchIndex ?? 0), ui.detail!.word_matches!.length - 1)];
    const heard = Boolean(ui.matchHeard?.[`${cur.entry.toLowerCase()}:${cur.first}-${cur.last}`]);
    if (k === " ") {
      ev.preventDefault();
      void playCurrentWordMatch();
      return;
    }
    if (k === "n" && heard) {
      ev.preventDefault();
      void refuseCurrentWordMatch();
      return;
    }
    if (k === "enter" && heard && target?.dataset.action !== "refuse-current-match" && target?.dataset.action !== "play-current-match") {
      ev.preventDefault();
      void acceptCurrentWordMatch();
      return;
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
    // The keys follow the order on screen, which is alphabetical.
    const choice = root.querySelectorAll<HTMLElement>(
      ".rev-pair.is-next [data-action='pick-reading'], .sl-card [data-action='pick-reading']",
    )[ev.key === "1" ? 0 : 1];
    if (choice) {
      ev.preventDefault();
      void handleAction("pick-reading", choice);
      return;
    }
  }

  if (ev.key === "Enter" && target?.id === "rev-study-redaction") {
    ev.preventDefault();
    const input = target as HTMLInputElement;
    const val = input.value.trim();
    // The redraw keeps what is typed, so an added word has to leave the field first.
    input.value = "";
    if (val) hideStudyWord(val).catch(() => showError(STUDY_HIDE_FAILED));
    return;
  }

  if (ev.key === "Enter" && target?.id === "rev-speaker-code-input") {
    ev.preventDefault();
    const saveBtn = root.querySelector<HTMLElement>('[data-action="save-speaker-code"]');
    if (saveBtn) handleAction("save-speaker-code", saveBtn).catch((e) => showError(String(e)));
    return;
  }

  if (ev.key === "Enter" && target?.id === "rev-rename-input") {
    ev.preventDefault();
    const saveBtn = root.querySelector<HTMLElement>('[data-action="rename-job"]');
    if (saveBtn) handleAction("rename-job", saveBtn).catch((e) => showError(String(e)));
    return;
  }

  if (ev.key === "Escape") {
    // Whatever else Escape closes, it also hands Tab back.
    if (ui.view === "detail") tabReleased = true;
    if (ui.view === "themes") {
      const ts = getThemeState();
      if (ts.drag) {
        stopDragAutoScroll();
        ts.drag = null;
        dragWasMoved = false;
        render();
        return;
      }
      if (ts.newThemePrompt) {
        ts.newThemePrompt = null;
        render();
        return;
      }
      if (ts.renamingThemeKey) {
        ts.renamingThemeKey = null;
        render();
        return;
      }
    }
    if (ui.deleteDialogOpen) {
      ui.deleteDialogOpen = false;
      render();
      return;
    }
    if (ui.menu) {
      ui.menu = null;
      render();
      return;
    }
    if (ui.themeTable?.proofPackOpen) {
      ui.themeTable.proofPackOpen = false;
      render();
      return;
    }
    if (ui.chapterNote) {
      ui.chapterNote = null;
      render();
      return;
    }
    if (ui.aiOpen) {
      ui.aiOpen = false;
      render();
      focusAskButton();
      return;
    }
    if (ui.helpOpen) {
      ui.helpOpen = false;
      render();
      return;
    }
    if (ui.copyingJobId) {
      ui.copyingJobId = null;
      render();
      return;
    }
    if (ui.hidingTurn != null && ui.hidingTurn === ui.selectedTurnIndex) {
      ui.hidingTurn = null;
      render();
      root.querySelector<HTMLElement>('[data-action="toggle-hiding"]')?.focus();
      return;
    }
    if (ui.study) {
      leaveStudy().catch((e) => showError(String(e)));
      return;
    }
    if (ui.selectedTurnIndex !== null) {
      if (ui.playingTurn != null) {
        dropPassage();
        if (!ui.isPractice) api.stopPlayback().catch(() => {});
      }
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      ui.hint = undefined;
      tabReleased = true;
      render();
      (document.activeElement as HTMLElement | null)?.blur();
      return;
    }
    if (ui.isListening) {
      stopPlaybackTicker();
      api.stopPlayback().catch(() => {});
      render();
      return;
    }
  }

  if (ui.view === "themes") {
    if (ev.key === "Enter" && target?.id === "tt-rename-input") {
      ev.preventDefault();
      const input = target as HTMLInputElement;
      const oldKey = input.dataset.ttRenameKey ?? "";
      const oldName = input.dataset.ttRenameOld ?? "";
      void applyRenameTheme(oldKey, oldName, input.value).catch((e) => showError(String(e)));
      return;
    }
    if (ev.key === "Enter" && target?.id === "tt-new-theme-input") {
      ev.preventDefault();
      const btn = root.querySelector<HTMLElement>('[data-action="tt-confirm-new-theme"]');
      if (btn) void handleAction("tt-confirm-new-theme", btn).catch((e) => showError(String(e)));
      return;
    }
    const inInput = /^(INPUT|TEXTAREA)$/.test(target?.tagName ?? "");
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z" && !inInput) {
      const top = themeUndoStack.pop();
      if (top) {
        ev.preventDefault();
        void top.undo().catch((e) => showError(String(e)));
        return;
      }
    }
  }

  // The preview is not a passage, so the checking keys stay out of it.
  const onPreview = Boolean(ui.study && ui.study.mode !== "list");
  if (ui.view === "detail" && ui.detail && ui.detail.has_raw_transcript && !onPreview && !ui.menu && !ui.deleteDialogOpen && !ui.whoOpen) {
    const inInput = /^(INPUT|TEXTAREA)$/.test(target?.tagName ?? "");
    const activeTurnIdx = ui.selectedTurnIndex;
    const activeTurn = activeTurnIdx !== null ? ui.detail.turns.find((t) => t.index === activeTurnIdx) : undefined;
    const activeHl = activeTurn ? quoteOnTurn(activeTurn.index) : null;
    // Buttons other than the passage's own keep their Enter and Space.
    const own = ["play-passage", "sounds-right", "select-turn"];
    const action = target?.closest<HTMLElement>("[data-action]")?.dataset.action;
    const onButton = target?.tagName === "BUTTON" && !own.includes(action ?? "");
    if ((ev.key === "Enter" || ev.key === " ") && onButton) return;
    // Enter on another passage's text picks that passage.
    if (ev.key === "Enter" && action === "select-turn" && Number(target?.dataset.turnIndex) !== activeTurnIdx) {
      ev.preventDefault();
      target!.click();
      return;
    }
    // Tab moves on only from the reading itself: every other control keeps its own.
    const onText = target === document.body || own.includes(action ?? "");
    const keyAction = resolveCheckQuoteKey(ev.key, {
      ctrlOrMeta: ev.ctrlKey || ev.metaKey,
      shiftKey: ev.shiftKey,
      inInput,
      isFixInput: target?.id === "rev-fix-input",
      fixWordsEnabled: ui.fixWordsEnabled ?? true,
      hasNext: onText && !tabReleased && (ui.detail.queue?.length ?? 0) > 0,
      isLocked: Boolean(activeHl?.checked),
      hasAudio: ui.detail.has_audio,
    });
    if (keyAction.type === "undo" && undoAction) {
      ev.preventDefault();
      void undoAction().catch((e) => showError(String(e)));
      return;
    }
    if (keyAction.type === "next") {
      ev.preventDefault();
      void tabOn().catch((e) => showError(String(e)));
      return;
    }
    if (keyAction.type === "sounds_right") {
      ev.preventDefault();
      // A held key must not run down the queue.
      if (!ev.repeat) void soundsRight().catch((e) => showError(String(e)));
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
        tabReleased = false;
        if (!ev.repeat) void quotePassage().catch((e) => showError(String(e)));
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
          void goToTurn(nextIdx).catch((e) => showError(String(e)));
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

function focusAskButton(): void {
  root.querySelector<HTMLElement>('.rev-cap-btn[data-action="toggle-ai"]')?.focus();
}

/** The panel's Ask AI lands on the interview with the sheet open. */
async function openAsk(jobId: string): Promise<void> {
  await selectJob(jobId);
  // A failed selection leaves the interview before it, which was not asked about.
  if (ui.detail?.job_id !== jobId) return;
  const open = root.querySelector<HTMLElement>('[data-action="toggle-ai"]');
  if (!open) return;
  if (ui.aiOpen) await asking.open(askMark(jobId));
  else await handleAction("toggle-ai", open);
}

async function init(): Promise<void> {
  snapshot = await api.getSnapshot();
  await api.onStateChanged((next) => {
    const before = snapshot;
    snapshot = next;
    announceAnswers(before, next);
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
          // The list being read stays put; the transcript is offered instead.
          ui.study.textReady = true;
          render();
          return;
        }
        selectJob(updated.job_id).catch(() => {});
        return;
      }
    }
    render();
  });
  await api.onJobChanged((jobId) => {
    refreshJob(jobId).catch((e) => showError(String(e)));
    if (jobId !== ui.detail?.job_id) return;
    if (ui.detail.has_raw_transcript && !ui.study) return;
    refreshStudy()
      .then(render)
      .catch(() => {});
  });
  await api.onSelectJob((jobId) => {
    selectJob(jobId).catch(() => {});
  });
  await api.onAskChanged((jobId) => {
    asking.changed(jobId).catch((e) => showError(String(e)));
  });
  await api.onOpenAsk((jobId) => {
    openAsk(jobId).catch((e) => showError(String(e)));
  });

  const params = new URLSearchParams(window.location.search);
  const initialJob = params.get("job");
  if (initialJob) {
    if (params.has("ask")) await openAsk(initialJob);
    else await selectJob(initialJob);
  }
  reviewArrived = true;
  render();
}

applyAppearance();
init().catch((e) => showError(String(e)));
