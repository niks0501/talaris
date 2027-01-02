import { createLibrarySearchState } from "./library-search";
import { type PanelUiState } from "./panel-view";
import { createProtectionUi } from "./protection-view";
import { type AppSnapshotDto } from "./types";

const rootEl = document.getElementById("app");
if (!rootEl) throw new Error("Missing #app");
export const root: HTMLElement = rootEl;

export class PanelState {
  snapshot: AppSnapshotDto | null = null;
  recordTick: number | null = null;
  toastTimer: number | null = null;
  stopCooldownUntil = 0;
  levelStepCounter = 0;

  readonly ui: PanelUiState = {
    tab: "rec",
    sub: [],
    selectedJobId: null,
    selectedDetail: null,
    copyFailedMessage: null,
    copyFailedText: "",
    pendingCopyQuoteIndex: null,
    models: [],
    modelsLoaded: false,
    inputDevices: [],
    firstRunDismissed: false,
    micTested: false,
    micTestMessage: null,
    micTestState: "idle",
    micTestPeak: 0,
    stoppedPart: null,
    dropping: false,
    menu: null,
    solid: Boolean(window.__TALARIS_SOLID__),
    toast: null,
    problemMessage: null,
    savedDismissed: false,
    savedNotice: null,
    savedNameDraft: "",
    focusSavedName: false,
    lastRename: null,
    panelRenamingJobId: null,
    panelRenameDraft: "",
    focusPanelRename: false,
    folderFilter: "all",
    folderModal: null,
    lastFolderUndo: null,
    capturingShortcut: null,
    shortcutError: null,
    recordTransitionInFlight: false,
    voiceNotes: [],
    voiceNotesOrderedByName: false,
    voiceNotesParticipantCode: "P01",
    voiceNotesNameDraft: "",
    voiceNoteFailures: [],
    search: createLibrarySearchState(),
    protection: createProtectionUi(),
  };

  readonly protectionUi = this.ui.protection!;

  draggingNoteIndex: number | null = null;
  listenRowsAsked: string | null = null;
  closing = false;
}

export const state = new PanelState();
export const { ui, protectionUi } = state;
