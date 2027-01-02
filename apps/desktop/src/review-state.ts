import { createAskState } from "./ask-ai";
import { createLibrarySearchState } from "./library-search";
import { createProtectionUi } from "./protection-view";
import { type ReviewUiState } from "./review-view";
import { createInitialThemeTableUiState } from "./theme-table-view";
import { type AppSnapshotDto } from "./types";

const rootEl = document.getElementById("review-root");
if (!rootEl) throw new Error("Missing #review-root");
export const root: HTMLElement = rootEl;

export class ReviewState {
  snapshot: AppSnapshotDto | null = null;
  toastTimer: number | null = null;
  toastUntil = 0;
  playTimer: number | null = null;
  undoAction: (() => Promise<void>) | null = null;
  readonly themeUndoStack: { undo: () => Promise<void> }[] = [];
  themePlayTimer: number | null = null;
  dragScrollRaf: number | null = null;
  dragStartX = 0;
  dragStartY = 0;
  dragWasMoved = false;
  suppressNextThemeClick = false;
  lastSavedFolderPath = "";
  readonly playPositions = new Map<string, number>();
  readonly reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  /** How far below the top of the page a passage is put, so the eye finds it in one place. */
  readonly PASSAGE_TOP_PX = 150;
  /** Only the newest passage play may report back; a replaced one is ignored. */
  passageRun = 0;
  /** Reopening lands on a passage without playing it, so the first Tab plays that one. */
  landed = false;
  /** Escape hands Tab back to the page until the student returns to a passage. */
  tabReleased = false;
  pendingWord: string | null = null;

  readonly ui: ReviewUiState = {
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
    selectedWordRange: null,
    suggestedLabels: [],
    askingWhoForTurn: null,
    audioLengthWarning: null,
    ask: createAskState(),
    copyRefusal: null,
    menu: null,
    menuStyle: "",
    deleteDialogOpen: false,
    renamingJobId: null,
    renameDraft: "",
    focusTitleRename: false,
    openFolderId: null,
    folderModal: null,
    renamingFolderId: null,
    folderRenameDraft: "",
    focusFolderRename: false,
    selectMode: false,
    selectedJobIds: [],
    combineNameDraft: "",
    combineBusy: false,
    multiImport: null,
    multiImportBusy: false,
    dropping: false,
    search: createLibrarySearchState(),
    toast: null,
    errorMessage: null,
    themeTable: createInitialThemeTableUiState(window.innerWidth || 1280),
  };
  /** What the guide covered, to put back when it shuts. */
  guideOpening: {
    screen: string;
    scrollTop: number;
    aiOpen: boolean;
    matchAsideOpen: boolean;
    chapterNote: ReviewUiState["chapterNote"];
    proofPackOpen: boolean;
    copyingJobId: string | null;
  } | null = null;

  /** The screen the hint is showing on. */
  hintScreen: string | null = null;
  /** A window opened on an interview, or on Ask AI, has not been seen until it gets there. */
  reviewArrived = false;
  /** The interview the toast's Show goes to. */
  answeredJob: string | null = null;
  /** The interview whose folder may already be gone while its delete is out. */
  deletingJobId: string | null = null;
  studySeq = 0;
  heededMasks = "";
  dragAnchorWord: number | null = null;
  draggingNoteIndex: number | null = null;
}

export const state = new ReviewState();
export const { ui, playPositions, reducedMotionQuery, themeUndoStack, PASSAGE_TOP_PX } = state;
