import { actionFor, detailsButton } from "./details.ts";
import type { Plain } from "./plain.ts";
import type { Failure } from "./plain.ts";
import { formatClock } from "./api.ts";
import {
  hiddenFor,
  markLine,
  markRow,
  renderAskSheet,
  type AskState,
} from "./ask-ai.ts";
import { chapterNoteLeftOut, chapterNoteText } from "./chapter-note.ts";
import { activeQueue, queueTimeText, rowStateText } from "./check-quotes.ts";
import { icon } from "./icons.ts";
import {
  renderReviewSearchResultsHtml,
  renderSearchBarHtml,
} from "./library-search.ts";
import {
  EXPORT_FORMATS,
  failedTranscription,
  escapeHtml,
  formatExportButtonLabel,
  jobDisplayName,
  pluralize,
  progressRingSvg,
  voiceRibbonSvg,
} from "./panel-view.ts";
import { filterJobsByFolder, renderFolderSelect, type FolderModalState } from "./folders.ts";
import { renderReviewFolderModal, renderReviewFolderPlates, renderReviewOpenFolderBar } from "./review-folders.ts";
import { guideFor } from "./guide.ts";
import { createProtectionUi, renderGate, type ProtectionUi } from "./protection-view.ts";
import { type StudyUiState } from "./study-view.ts";
import { type Picks, renderHighlightsSheet } from "./review-highlights.ts";
import { HELP_KEYS, renderHelpPrivacy } from "./practice.ts";
import { partsHtml, type Part } from "./review-draw.ts";
import { canOpenThemeTable, eligibleTargetThemes, shouldFillThemeTableButton } from "./theme-table.ts";
import { type ThemeTableUiState, createInitialThemeTableUiState, renderThemeTablePage } from "./theme-table-view.ts";
import type {
  AskMark,
  ChapterNoteCounts,
  AppSnapshotDto,
  ExportFormat,
  HighlightDto,
  JobDetailDto,
  JobSummaryDto,
  StudyDto,
} from "./types.ts";
import { renderMultiImportModal, renderSelectBar } from "./review-combine-view.ts";
import { isCombinableJob, type VoiceNoteDraft } from "./voice-notes.ts";
import { detailPart, durationWord, renderPlayer, studyMasks, transcribeOffer } from "./review-detail.ts";
export { studyMasks } from "./review-detail.ts";

export interface ReviewLogos {
  light: string;
  dark: string;
}

const DEFAULT_LOGOS: ReviewLogos = { light: "", dark: "" };

export type ReviewMenuKind =
  | { type: "fmt" }
  | { type: "tt-save" }
  | { type: "more" }
  | { type: "speaker"; turnIndex: number }
  | {
      type: "tt-quote";
      themeKey: string;
      themeName: string;
      jobId: string;
      highlightIndex: number;
      highlightId: string;
      firstWord: number;
      person: string;
      mode: "menu" | "handle" | "move-list" | "also-list";
    }
  | { type: "tt-theme"; themeKey: string; themeName: string }
  | null;

export interface ReviewToast {
  message: string;
  iconName?: "circle-check" | "bookmark" | "folder" | "copy" | "quote" | "rotate-ccw" | "trash-2" | "triangle-alert" | "lock";
  actionLabel?: string;
  actionId?: string;
  second?: { label: string; actionId: string };
  isError?: boolean;
  /** The failure behind an error toast. */
  details?: Plain;
}

export interface ReviewUiState {
  view: "list" | "detail" | "themes";
  selectedJobId: string | null;
  themeTable?: ThemeTableUiState;
  detail: JobDetailDto | null;
  selectedTurnIndex: number | null;
  fixingBoundary: boolean;
  isListening: boolean;
  activePlayMs: number;
  activeTurnIndex: number | null;
  activeWordIndex?: number | null;
  showMarkedOnly: boolean;
  find?: { jobId: string; query: string; index: number };
  picks?: Picks;
  aiOpen: boolean;
  helpOpen?: boolean;
  /** The interview the Copy interview sheet is open for. */
  copyingJobId?: string | null;
  protection?: ProtectionUi;
  /** Set while the open sheet came from ?: the step shown, or All Help with a way back. */
  guide?: { step: number; all: boolean } | null;
  /** The one-time line under ?. */
  guideHint?: boolean;
  chapterNote?: { counts: ChapterNoteCounts; copyFailed: boolean } | null;
  whoOpen?: boolean;
  isPractice?: boolean;
  fixWordsEnabled?: boolean;
  fixTurnIndex?: number | null;
  fixDraftText?: string;
  /** The turn whose quoted words are being picked to hide or show. */
  hidingTurn?: number | null;
  selectedWordRange?: { first: number; last: number } | null;
  /** The student asked to go on into the hard-to-hear spots. */
  checkingSpots?: boolean;
  /** The turn whose passage is sounding, and why the last one did not count. */
  playingTurn?: number | null;
  hint?: string;
  suggestedLabels?: string[];
  askingWhoForTurn?: number | null;
  audioLengthWarning?: string | null;
  ask: AskState;
  /** Why the last Copy did not copy; `text` is what to copy by hand when Windows refused it. */
  copyRefusal: { jobId: string; highlightIndex: number; message: Plain; text: string | null } | null;
  menu: ReviewMenuKind;
  menuStyle: string;
  deleteDialogOpen: boolean;
  renamingJobId?: string | null;
  renameDraft?: string;
  focusTitleRename?: boolean;
  openFolderId?: string | null;
  folderModal?: FolderModalState | null;
  renamingFolderId?: string | null;
  folderRenameDraft?: string;
  focusFolderRename?: boolean;
  selectMode?: boolean;
  selectedJobIds?: string[];
  combineNameDraft?: string;
  combineBusy?: boolean;
  multiImport?: {
    notes: VoiceNoteDraft[];
    allOrderedByName: boolean;
    participantCode: string;
    nameDraft: string;
  } | null;
  multiImportBusy?: boolean;
  dropping?: boolean;
  search?: import("./library-search.ts").LibrarySearchState;
  toast: ReviewToast | null;
  errorMessage: Failure | null;
  matchAsideOpen?: boolean;
  matchIndex?: number;
  matchHeard?: Record<string, boolean>;
  matchPlaying?: boolean;
  matchResults?: { entry: string; text: string; accepted: boolean }[];
  /** Mark times and cues of the open interview. */
  studyData?: StudyDto | null;
  /** Words hidden from Study cues, per interview. AI excerpts keep their own. */
  studyHidden?: Map<string, string[]>;
  study?: StudyUiState | null;
}

function jobSubtitle(job: JobSummaryDto, snapshot?: AppSnapshotDto): string {
  if (job.unreadable) return job.unreadable.plain;
  const q = snapshot?.queue;
  if (q && q.status === "failed" && q.paused_job_id === job.job_id) {
    return "Stopped. The recording is safe";
  }
  if (job.recording_status === "recording") return "Recording";
  if (job.transcribing) {
    const pct = job.chunks_total > 0 ? Math.round((job.chunks_done / job.chunks_total) * 100) : 0;
    const mins =
      q && q.active_job_id === job.job_id && q.done_chunks > 0 ? q.estimated_minutes_left : null;
    if (mins != null && mins > 0) {
      return `Transcribing, ${pct}%, about ${mins} minute${mins === 1 ? "" : "s"} left`;
    }
    return `Transcribing, ${pct}%`;
  }
  if (job.paused) {
    const pct = job.chunks_total > 0 ? Math.round((job.chunks_done / job.chunks_total) * 100) : 0;
    return `Paused, ${pct}%`;
  }
  if (job.queued) return "Waiting to transcribe";
  const parts: string[] = [durationWord(job.duration_ms)];
  if (job.has_raw_transcript) return parts.join(", ");
  if (job.mark_count > 0) parts.push(pluralize(job.mark_count, "key moment"));
  if (job.recording_status === "recovered") {
    parts.push("Recovered");
  } else {
    parts.push("Saved");
  }
  return parts.join(", ");
}

export function renderGuideHint(): string {
  return `<span class="guide-hint" role="status"><span>Choose ? for a guide.</span><button class="round round-sm" data-action="dismiss-guide-hint" aria-label="Dismiss tip" title="Dismiss tip">${icon("x")}</button></span>`;
}

/** The page that repairs what stopped this interview, while a retry cannot work. */
function repairStep(snapshot: AppSnapshotDto, jobId: string) {
  if (snapshot.queue.status !== "failed" || snapshot.queue.paused_job_id !== jobId) return null;
  const { next } = failedTranscription(snapshot);
  if (next.action === "queue-resume") return null;
  return { label: next.label, page: next.action === "go-models" ? "models" : "speech-files" };
}

function renderTopBar(snapshot: AppSnapshotDto, ui: ReviewUiState, logos: ReviewLogos): string {
  const roundHelp = `<button class="round rev-cap-icon" data-action="toggle-help" aria-label="Help" title="Help and guide" aria-pressed="${Boolean(ui.helpOpen)}">${icon("circle-help")}</button>`;
  const helpButton = ui.guideHint ? `<span class="guide-anchor">${roundHelp}${renderGuideHint()}</span>` : roundHelp;

  if (ui.view === "list") {
    const showTable = canOpenThemeTable(snapshot);
    const fillTable = shouldFillThemeTableButton(snapshot) && !ui.selectMode;
    const tableBtn = showTable
      ? `<button class="${fillTable ? "btn btn-primary rev-single-primary" : "btn"}" data-action="open-theme-table">${icon("table")}<span>Theme table</span></button>`
      : "";
    return `<div class="rev-bar">
      <div class="glass rev-cap">
        <button class="rev-cap-btn" data-action="go-list" aria-label="Talaris recordings">
          <img class="rev-logo rev-logo-light" src="${escapeHtml(logos.light)}" alt="" />
          <img class="rev-logo rev-logo-dark" src="${escapeHtml(logos.dark)}" alt="" />
          <span>Talaris</span>
        </button>
      </div>
      <span class="grow"></span>
      <div class="glass rev-cap">${helpButton}</div>
      ${tableBtn}
    </div>`;
  }

  if (ui.view === "themes") {
    const hasRows = Boolean(ui.themeTable?.table && ui.themeTable.table.rows.length > 0);
    const busy = Boolean(ui.themeTable?.saveBusy);
    const saveDisabled = !hasRows || busy ? " disabled" : "";
    return `<div class="rev-bar">
      <div class="glass rev-cap">
        <button class="rev-cap-btn" data-action="go-list">${icon("chevron-left")}<span>Recordings</span></button>
      </div>
      <span class="grow"></span>
      <div class="glass rev-cap">${helpButton}</div>
      <div class="split rev-split">
        <button class="btn btn-primary" data-action="tt-save-word"${saveDisabled}>Save as Word</button>
        <button class="btn btn-primary" data-action="tt-menu-save" aria-label="Other ways to save" title="Other ways to save" aria-expanded="${ui.menu?.type === "tt-save"}"${saveDisabled}>${icon("chevron-down")}</button>
      </div>
    </div>`;
  }

  if (ui.isPractice) {
    return `<div class="rev-bar">
      <div class="glass rev-cap">
        <button class="rev-cap-btn" data-action="go-list">${icon("chevron-left")}<span>Recordings</span></button>
      </div>
      <span class="grow"></span>
      <div class="glass rev-cap">${helpButton}</div>
      <button class="btn btn-primary rev-single-primary" data-action="go-list">Done</button>
    </div>`;
  }

  const d = ui.detail;
  const ready = Boolean(d?.has_raw_transcript);
  const lastFmt: ExportFormat = d?.last_export_format ?? snapshot.settings.last_export_format;
  const offer = d ? transcribeOffer(snapshot, d) : null;

  const matches = d?.word_matches ?? [];
  const applied = (d?.applied_word_matches ?? []).filter((a) => !a.undone);
  const myWordsCount = matches.length + applied.length;
  const myWordsBtn =
    myWordsCount > 0
      ? `<button class="rev-cap-btn" data-action="toggle-match-aside" aria-label="My words (${myWordsCount})" title="My words (${myWordsCount})" aria-pressed="${Boolean(ui.matchAsideOpen)}">${icon("tag")}<span>My words (${myWordsCount})</span></button>`
      : "";
  const showDetailTable = Boolean(ready && d && canOpenThemeTable(snapshot, d));
  const detailTableBtn = showDetailTable
    ? `<button class="rev-cap-btn" data-action="open-theme-table" aria-label="Theme table" title="Theme table">${icon("table")}<span>Theme table</span></button>`
    : "";

  const waiting = ready && d?.queue ? activeQueue(d, Boolean(ui.checkingSpots)) : [];
  const onlySpots = waiting.every((q) => q.kind === "spot");
  const pill =
    waiting.length > 0 && (!onlySpots || ui.checkingSpots) && !ui.whoOpen
      ? `<div class="glass rev-cap rev-queue"><button class="rev-cap-btn" data-action="next-passage"><span>${waiting.length} to check, ${queueTimeText(waiting, snapshot.passage_extra_ms)}</span><kbd>Tab</kbd></button></div>`
      : "";

  const study =
    ready && !ui.isPractice && !ui.study && !ui.whoOpen
      ? `<div class="glass rev-cap"><button class="rev-cap-btn" data-action="open-study" aria-label="Study cues" title="Study cues">${icon("list")}<span>Study cues</span></button></div>`
      : "";

  const repair = d ? repairStep(snapshot, d.job_id) : null;

  const save = ui.study ? "btn" : "btn btn-primary";
  const marksWaiting = Boolean(d?.has_audio && ui.studyData?.contexts.length && !ui.isPractice);
  const retry = ui.study || marksWaiting ? "btn" : "btn btn-primary";
  const rightControls = ready
    ? `<div class="glass rev-cap">
        ${detailTableBtn}
        ${myWordsBtn}
        ${
          ui.isPractice
            ? ""
            : askButton(ui.aiOpen, snapshot.jobs.find((j) => j.job_id === d?.job_id)?.ask)
        }
        ${helpButton}
        <button class="round rev-cap-icon" data-action="menu-more" aria-label="More" title="More" aria-expanded="${ui.menu?.type === "more"}">${icon("ellipsis")}</button>
      </div>
      <div class="split rev-split">
        <button class="${save}" data-action="export-primary">${escapeHtml(formatExportButtonLabel(lastFmt))}</button>
        <button class="${save}" data-action="menu-fmt" aria-label="Other formats and notes folder" title="Other formats and notes folder" aria-expanded="${ui.menu?.type === "fmt"}">${icon("chevron-down")}</button>
      </div>`
    : d
      ? `<div class="glass rev-cap">
          ${helpButton}
          <button class="round rev-cap-icon" data-action="menu-more" aria-label="More" title="More" aria-expanded="${ui.menu?.type === "more"}">${icon("ellipsis")}</button>
        </div>
        ${offer && repair ? `<button class="${retry} rev-single-primary" data-action="open-speech-page" data-page="${repair.page}">${repair.label}</button>` : ""}
        ${offer && !repair ? `<button class="${retry} rev-single-primary" data-action="transcribe-job">${offer}</button>` : ""}`
      : "";

  return `<div class="rev-bar${ready ? " is-reading" : ""}">
    <div class="glass rev-cap">
      <button class="rev-cap-btn" data-action="go-list" aria-label="Recordings" title="Recordings">${icon("chevron-left")}<span>Recordings</span></button>
    </div>
    <span class="grow"></span>
    ${pill || study ? `${pill}${study}<span class="grow"></span>` : ""}
    ${rightControls}
  </div>`;
}

/** While the sheet is closed the button says what is waiting on the interview. */
export function askButton(open: boolean, mark: AskMark | null | undefined): string {
  const said = !open && mark && mark.state !== "failed" ? mark : null;
  const label = said ? markLine(said) : "Ask AI";
  const name = said?.state === "ready" ? "circle-check" : said ? "circle-dashed" : "message-square-text";
  return `<button class="rev-cap-btn" data-action="toggle-ai" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" aria-pressed="${open}"${said ? " data-mark" : ""}>${icon(name)}<span>${escapeHtml(label)}</span></button>`;
}

/** Words hidden from Ask AI are hidden from Study cues of the same interview, never the other way round. */
export function studyRedactions(ui: ReviewUiState, jobId: string): string[] {
  return [...new Set([...hiddenFor(ui.ask, jobId), ...studyMasks(ui, jobId)])];
}

export function renderReviewListRowsHtml(snapshot: AppSnapshotDto, ui?: ReviewUiState): string {
  const folders = snapshot.folders ?? [];
  const openFolder = ui?.openFolderId ? (folders.find((f) => f.id === ui.openFolderId) ?? null) : null;
  const visibleJobs = openFolder ? filterJobsByFolder(snapshot.jobs, openFolder.id) : snapshot.jobs;
  const selectMode = Boolean(ui?.selectMode && snapshot.jobs.length >= 2);
  const selectedIds = selectMode ? (ui?.selectedJobIds ?? []) : [];
  const folderPlates = openFolder || selectMode ? "" : renderReviewFolderPlates(folders, snapshot.jobs);
  const openFolderBar = openFolder && !selectMode
    ? renderReviewOpenFolderBar(openFolder, ui?.renamingFolderId, ui?.folderRenameDraft)
    : "";
  if (snapshot.jobs.length === 0 && !openFolder) {
    return `${folderPlates}<div class="empty-ways">
      <div class="plate empty-way">
        ${icon("mic")}
        <b>Record audio</b>
        <p>Talaris turns it into text by itself.</p>
        <button class="btn btn-primary" data-action="start-record-from-review">Start recording</button>
      </div>
      <div class="plate empty-way">
        ${icon("import")}
        <b>Bring in audio</b>
        <p>Choose a recording from your PC.</p>
        <button class="btn" data-action="import-audio-review">Choose audio</button>
      </div>
      <div class="plate empty-way">
        ${icon("circle-help")}
        <b>Practice first</b>
        <p>Two minutes, with a sample interview.</p>
        <button class="btn" data-action="open-practice">Practice</button>
      </div>
    </div>`;
  }
  if (openFolder && visibleJobs.length === 0) {
    return `${openFolderBar}<div class="empty-state rev-folder-empty"><b>No recordings in this folder</b>Choose another folder or move a recording here from Recordings.</div>`;
  }
  return `${folderPlates}${openFolderBar}<div class="rev-lib">${visibleJobs
    .map((job) => {
      if (selectMode) {
        const disabled = !isCombinableJob(job);
        const order = selectedIds.indexOf(job.job_id);
        const checked = order >= 0;
        const sub = !job.has_audio && !job.unreadable && job.recording_status !== "recording"
          ? "No audio"
          : jobSubtitle(job, snapshot);
        return `<div class="rev-lib-row rev-lib-row-wrap">
          <button type="button" class="rev-lib-select-row" data-action="toggle-select-job" data-job-id="${escapeHtml(job.job_id)}" aria-pressed="${checked}"${disabled ? " disabled" : ""}>
            <input type="checkbox" tabindex="-1" aria-hidden="true"${checked ? " checked" : ""}${disabled ? " disabled" : ""} />
            ${voiceRibbonSvg(job.job_id, 60, "ribbon rev-lib-ribbon")}
            <div class="grow">
              <span class="rev-lib-title">${escapeHtml(jobDisplayName(job))}</span>
              <span class="rev-lib-sub">${escapeHtml(sub)}</span>
            </div>
            ${checked ? `<span class="badge rev-select-order">${order + 1}</span>` : ""}
          </button>
        </div>`;
      }
      const pct = job.chunks_total > 0 ? Math.round((job.chunks_done / job.chunks_total) * 100) : 0;
      const state = !job.unreadable && job.has_raw_transcript ? rowStateText(job, snapshot.passage_extra_ms) : null;
      const stateLine = state
        ? `<span class="rev-lib-sub rev-lib-state">${state.ready ? icon("circle-check") : ""}<span>${escapeHtml(state.text)}</span></span>`
        : "";
      const trailing =
        job.transcribing || job.paused
          ? progressRingSvg(pct)
          : job.has_raw_transcript && (job.to_check ?? 0) > 0
            ? `<button class="btn btn-primary btn-sm" data-action="continue-job" data-job-id="${escapeHtml(job.job_id)}">Continue</button>`
            : `<span class="row-chevron">${icon("chevron-right")}</span>`;
      const folderControl = openFolder
        ? `<button type="button" class="btn btn-sm btn-quiet" data-action="remove-job-from-folder" data-job-id="${escapeHtml(job.job_id)}">Remove</button>`
        : folders.length > 0
          ? renderFolderSelect(folders, job.folder_id ?? "", {
              field: "rev-row-folder",
              jobId: job.job_id,
              ariaLabel: `Folder for ${jobDisplayName(job)}`,
              inRow: true,
            })
          : "";
      return `<div class="rev-lib-row rev-lib-row-wrap">
        <button class="rev-lib-main" data-action="open-job" data-job-id="${escapeHtml(job.job_id)}">
          ${voiceRibbonSvg(job.job_id, 60, "ribbon rev-lib-ribbon")}
          <div class="grow">
            <span class="rev-lib-title">${escapeHtml(jobDisplayName(job))}</span>
            <span class="rev-lib-sub">${escapeHtml(jobSubtitle(job, snapshot))}</span>
            ${stateLine}
            ${markRow(job.ask, "rev-lib-sub")}
          </div>
        </button>
        <div class="rev-lib-row-actions">${folderControl}${trailing}</div>
      </div>`;
    })
    .join("")}</div>`;
}

function listPart(snapshot: AppSnapshotDto, ui: ReviewUiState): Part {
  const folders = snapshot.folders ?? [];
  const openFolder = ui.openFolderId ? (folders.find((f) => f.id === ui.openFolderId) ?? null) : null;
  const visibleCount = openFolder ? filterJobsByFolder(snapshot.jobs, openFolder.id).length : snapshot.jobs.length;
  const count = snapshot.jobs.length;
  const subtitle = openFolder
    ? `${pluralize(visibleCount, "recording")} in this folder`
    : count === 0
      ? "None on this PC yet"
      : `${count} on this PC`;
  const selectMode = Boolean(ui.selectMode && count >= 2);
  const selectedIds = selectMode ? (ui.selectedJobIds ?? []) : [];
  const selectBtn =
    count >= 2
      ? `<button type="button" class="btn btn-sm btn-quiet" data-action="toggle-select-mode">${selectMode ? "Cancel" : "Select"}</button>`
      : "";
  const search = ui.search;
  const showSearch = Boolean(!selectMode && search && (count > 0 || search.query.trim()));
  const searchBar = showSearch && search
    ? renderSearchBarHtml({
        inputId: "rev-lib-search",
        countId: "rev-lib-count",
        clearAttr: 'data-action="rev-search-clear"',
        scopeAttr: 'data-action="rev-search-scope"',
        search,
        placeholder: "Search recordings",
        shortcut: "Control+k",
      })
    : "";
  const results =
    !selectMode && search?.query.trim() && search.results
      ? renderReviewSearchResultsHtml(search.results, search.query, 'data-action="open-search-hit"')
      : renderReviewListRowsHtml(snapshot, ui);
  const selectBar = renderSelectBar(selectMode, selectedIds, ui.combineNameDraft ?? "", Boolean(ui.combineBusy));
  return {
    key: "list",
    className: "rev-page",
    parts: [
      { key: "lib-head", html: `<div class="rev-lib-head"><div><h1 class="rev-display">Recordings</h1><p class="rev-subtitle">${escapeHtml(subtitle)}</p></div><div class="actions">${selectBtn}${selectMode ? "" : `<button type="button" class="btn btn-sm" data-action="open-new-folder">${icon("plus")}<span>New folder</span></button>`}</div></div>` },
      { key: "lib-search", html: searchBar },
      { key: "lib-results", html: `<div id="rev-lib-results">${results}</div>` },
      { key: "lib-select", html: selectBar },
    ],
  };
}

function renderMenu(snapshot: AppSnapshotDto, ui: ReviewUiState): string {
  if (!ui.menu) return "";
  let body = "";

  if (ui.menu.type === "tt-save") {
    body = `<button role="menuitem" data-action="tt-save-csv">${icon("message-square-text")}<span>Save as Excel (.csv)</span></button>
      <button role="menuitem" data-action="tt-open-proof-pack">${icon("audio-lines")}<span>Save defense proof pack</span></button>
      <button role="menuitem" data-action="open-chapter-note">${icon("copy")}<span>Note for Chapter 3</span></button>`;
  } else if (ui.menu.type === "fmt") {
    const notesName = snapshot.settings.notes_folder
      ? snapshot.settings.notes_folder.split(/[\\/]/).pop() || snapshot.settings.notes_folder
      : "Choose folder";
    body = `${EXPORT_FORMATS.map(
      (item) => `<button role="menuitem" data-action="export-format" data-format="${item.format}">
        <span class="panel-menu-icon-spacer"></span>${escapeHtml(item.label)}<small>${escapeHtml(item.ext)}</small>
      </button>`,
    ).join("")}
    <hr />
    <button role="menuitem" data-action="pick-notes-folder">${icon("folder")}<span>Notes folder</span><small>${escapeHtml(notesName)}</small></button>`;
  } else if (ui.menu.type === "more") {
    const hasMarks = Boolean(ui.detail && ui.detail.marks.length > 0 && ui.detail.has_raw_transcript);
    const hasAudio = Boolean(ui.detail?.has_audio && !ui.detail.has_raw_transcript);
    const currentName = ui.detail ? jobDisplayName(ui.detail) : "";
    const repair = ui.detail ? repairStep(snapshot, ui.detail.job_id) : null;
    body = `${
      ui.detail
        ? `<p class="section-label">Rename recording</p>
      <div class="rev-menu-field">
        <input id="rev-rename-input" type="text" value="${escapeHtml(currentName)}" maxlength="80" aria-label="Recording name" />
        <button class="btn btn-sm" data-action="rename-job">Save</button>
      </div>
      <hr />`
        : ""
    }<button role="menuitem" data-action="open-who">${icon("message-square-text")}<span>Who is in this interview</span></button>
      <button role="menuitem" data-action="open-folder">${icon("folder")}<span>Open interview folder</span></button>
      <button role="menuitem" data-action="export-portable">${icon("copy")}<span>Copy interview to a folder</span></button>
      ${hasMarks ? `<button role="menuitem" data-action="toggle-marked-only">${ui.showMarkedOnly ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}<span>Marked moments only</span></button>` : ""}
      ${repair ? `<button role="menuitem" data-action="open-speech-page" data-page="${repair.page}">${icon("settings")}<span>${repair.label}</span></button>` : ""}
      ${hasAudio && !repair ? `<button role="menuitem" data-action="transcribe-job">${icon("rotate-ccw")}<span>Transcribe audio</span></button>` : ""}
      ${!repair && ui.detail?.has_raw_transcript && ui.detail.has_audio ? `<button role="menuitem" data-action="transcribe-job">${icon("rotate-ccw")}<span>Transcribe again (clears fixes)</span></button>` : ""}
      <hr />
      <button role="menuitem" class="rev-menu-danger" data-action="open-delete">${icon("trash-2")}<span>Delete interview</span></button>`;
  } else if (ui.menu.type === "speaker" && ui.detail) {
    const turnIndex = ui.menu.turnIndex;
    const turn = ui.detail.turns.find((t) => t.index === turnIndex);
    if (!turn) return "";
    const options = ["Interviewer", "Participant 1", "Participant 2", ...ui.detail.speakers];
    const uniqueOptions = [...new Set(options)];
    const currentLabel = turn.speaker ?? "Interviewer";
    const currentCode = ui.detail.participant_codes[currentLabel] ?? "";

    body = `<p class="section-label">Who is speaking</p>
      ${uniqueOptions
        .map((label) => {
          const active = (turn.speaker ?? "") === label;
          const code = ui.detail?.participant_codes[label] ?? "";
          return `<button role="menuitem" data-action="assign-speaker" data-turn-index="${turn.index}" data-speaker="${escapeHtml(label)}">
            ${active ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}<span>${escapeHtml(label)}</span>${code ? `<small>${escapeHtml(code)}</small>` : ""}
          </button>`;
        })
        .join("")}
      <hr />
      <p class="section-label">Code for ${escapeHtml(currentLabel)}</p>
      <div class="rev-menu-field">
        <input id="rev-speaker-code-input" type="text" value="${escapeHtml(currentCode)}" placeholder="P01" aria-label="Participant code for ${escapeHtml(currentLabel)}" data-speaker="${escapeHtml(currentLabel)}" />
        <button class="btn btn-sm" data-action="save-speaker-code" data-speaker="${escapeHtml(currentLabel)}">Save</button>
      </div>`;
  } else if (ui.menu.type === "tt-quote" && ui.themeTable?.table) {
    const m = ui.menu;
    const rows = ui.themeTable.table.rows;
    const currentRow = rows.find((r) => r.key === m.themeKey);
    const quoteObj = currentRow?.quotes.find(
      (q) => q.job_id === m.jobId && q.highlight_id === m.highlightId,
    );
    const quoteLabels = quoteObj?.labels ?? [m.themeName];
    const targets = eligibleTargetThemes(rows, quoteLabels, m.themeKey);

    if (m.mode === "handle" || m.mode === "move-list") {
      body = `<p class="section-label">Move ${escapeHtml(m.person)}\u2019s quote to</p>
        ${targets
          .map(
            (row) => `<button role="menuitem" data-action="tt-move-quote-to" data-target-name="${escapeHtml(row.name)}">
              <span>${escapeHtml(row.name)}</span>
            </button>`,
          )
          .join("")}
        ${targets.length === 0 ? `<p class="rev-note-text" style="padding:4px 12px">No other themes yet.</p>` : ""}
        <hr />
        <button role="menuitem" data-action="tt-new-theme-from-menu" data-mode="move">${icon("plus")}<span>New theme\u2026</span></button>`;
    } else if (m.mode === "also-list") {
      body = `<p class="section-label">Also put in</p>
        ${targets
          .map(
            (row) => `<button role="menuitem" data-action="tt-also-put-in" data-target-name="${escapeHtml(row.name)}">
              <span>${escapeHtml(row.name)}</span>
            </button>`,
          )
          .join("")}
        ${targets.length === 0 ? `<p class="rev-note-text" style="padding:4px 12px">Already in every theme.</p>` : ""}
        <hr />
        <button role="menuitem" data-action="tt-new-theme-from-menu" data-mode="also">${icon("plus")}<span>New theme\u2026</span></button>`;
    } else {
      const fixEnabled = ui.themeTable.fixWordsEnabled;
      body = `<button role="menuitem" data-action="tt-open-move-list"><span>Move to another theme\u2026</span></button>
        <button role="menuitem" data-action="tt-open-also-list"><span>Also put in another theme\u2026</span></button>
        <button role="menuitem" data-action="tt-take-out"><span>Take out of ${escapeHtml(m.themeName)}</span></button>
        <hr />
        <button role="menuitem" data-action="tt-open-in-interview" data-fix="false"><span>Open in interview</span></button>
        ${fixEnabled && quoteObj?.has_audio ? `<button role="menuitem" data-action="tt-open-in-interview" data-fix="true"><span>Fix the words</span></button>` : ""}`;
    }
  } else if (ui.menu.type === "tt-theme" && ui.themeTable?.table) {
    const m = ui.menu;
    const others = ui.themeTable.table.rows.filter((r) => r.key !== m.themeKey);
    body = `<p class="section-label">Combine ${escapeHtml(m.themeName)} with</p>
      ${others
        .map(
          (row) => `<button role="menuitem" data-action="tt-combine-with" data-target-name="${escapeHtml(row.name)}">
            <span>${escapeHtml(row.name)}</span>
          </button>`,
        )
        .join("")}
      ${others.length === 0 ? `<p class="rev-note-text" style="padding:4px 12px">No other themes yet.</p>` : ""}
      <hr />
      <button role="menuitem" data-action="tt-start-rename-menu" data-theme-key="${escapeHtml(m.themeKey)}" data-theme-name="${escapeHtml(m.themeName)}">${icon("pencil")}<span>Rename theme\u2026</span></button>`;
  }

  return `<div class="glass thick menu panel-menu rev-menu" role="menu" style="${ui.menuStyle}">${body}</div>`;
}

function renderDeleteDialog(ui: ReviewUiState): string {
  if (!ui.deleteDialogOpen || !ui.detail) return "";
  const quoteCount = ui.detail.highlights.length;
  const quoteWord = quoteCount > 0 ? `, transcript and ${pluralize(quoteCount, "quote")}` : " and transcript";
  return `<div class="modal-backdrop" role="presentation" data-action="cancel-delete-backdrop">
    <div class="glass thick modal-card" role="alertdialog" aria-modal="true" aria-labelledby="rev-del-title">
      <h2 id="rev-del-title">Delete ${escapeHtml(jobDisplayName(ui.detail))}?</h2>
      <p>The recording${escapeHtml(quoteWord)} are removed from this PC. This cannot be undone.</p>
      <div class="modal-actions">
        <button class="btn btn-primary" data-action="cancel-delete">Cancel</button>
        <button class="btn btn-danger" data-action="confirm-delete">Delete</button>
      </div>
    </div>
  </div>`;
}

function renderToast(ui: ReviewUiState): string {
  if (!ui.toast) return "";
  const iconCls = ui.toast.isError ? "danger-icon" : "ok-icon";
  return `<div class="glass toast rev-toast" role="${ui.toast.isError ? "alert" : "status"}">
    ${icon(ui.toast.iconName ?? (ui.toast.isError ? "triangle-alert" : "circle-check")).replace('class="icon"', `class="icon ${iconCls}"`)}
    <span class="grow">${escapeHtml(ui.toast.message)}</span>
    ${detailsButton("update study cues", ui.toast.details)}
    ${ui.toast.second ? `<button class="btn btn-sm" data-action="${escapeHtml(ui.toast.second.actionId)}">${escapeHtml(ui.toast.second.label)}</button>` : ""}
    ${ui.toast.actionLabel && ui.toast.actionId ? `<button class="btn btn-sm" data-action="${escapeHtml(ui.toast.actionId)}">${escapeHtml(ui.toast.actionLabel)}</button>` : ""}
  </div>`;
}

function renderErrorBanner(ui: ReviewUiState): string {
  const message = ui.errorMessage?.message || (ui.view === "detail" && ui.detail?.second_listen_warning);
  if (!message) return "";
  return `<div class="rev-error-wrap">
    <div class="banner banner-danger" role="alert">
      <span class="banner-title">${escapeHtml(ui.errorMessage?.heading.plain ?? "Second listen")}</span>
      <span>${escapeHtml(message.plain)}</span>
      ${detailsButton(ui.errorMessage ? actionFor(ui.errorMessage.heading) : "listen again", message)}
    </div>
  </div>`;
}

export function renderGuideSheet(snapshot: AppSnapshotDto, ui: ReviewUiState): string {
  const guide = guideFor(snapshot, ui);
  const at = Math.min(Math.max(0, ui.guide?.step ?? 0), guide.steps.length - 1);
  const shown = guide.steps[at];
  if (!shown) return "";
  const sound = shown.sound ? voiceRibbonSvg("guide", 14, "ribbon guide-sound") : "";
  const dots = guide.steps.map((_, i) => `<i${i === at ? ' class="is-now"' : ""}></i>`).join("");

  return `<aside class="glass thick rev-side rev-guide" aria-label="Guide">
    <div class="rev-side-head">
      <h2>${guide.title}</h2>
      <span class="guide-count">${at + 1} of ${guide.steps.length}</span>
      <button class="round round-sm" data-action="guide-close" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">
      <div class="guide-step">
        <div class="guide-art" aria-hidden="true">${sound}<span class="guide-sample">${icon(shown.icon)}<span>${shown.sample}</span></span>${sound}</div>
        <h3 id="guide-title">${shown.title}</h3>
        <p id="guide-text">${shown.text}</p>
      </div>
    </div>
    <div class="guide-dots" aria-hidden="true">${dots}</div>
    <div class="rev-side-footer guide-foot">
      <button class="btn btn-quiet btn-sm" data-action="guide-all">All Help</button>
      <span></span>
      ${at > 0 ? `<button class="btn btn-sm" data-action="guide-back">Back</button>` : ""}
      <button class="btn btn-primary" data-action="guide-next" aria-describedby="guide-title guide-text">${at === guide.steps.length - 1 ? "Done" : "Next"}</button>
    </div>
  </aside>`;
}

function renderHelpSheet(snapshot: AppSnapshotDto, ui: ReviewUiState): string {
  if (!ui.helpOpen) return "";
  if (ui.guide && !ui.guide.all) return renderGuideSheet(snapshot, ui);
  const nextLabel = ui.isPractice
    ? "Finish practice"
    : snapshot.jobs.length === 0
      ? "Record audio"
      : ui.view === "list"
        ? "Open a recording"
        : "Back to Recordings";
  const nextAction = ui.isPractice
    ? "go-list"
    : snapshot.jobs.length === 0
      ? "start-record-from-review"
      : ui.view === "list"
        ? "toggle-help"
        : "go-list";
  const keysHtml = HELP_KEYS.map(
    (item) => `<div class="row">
      <div class="grow">${escapeHtml(item.label)}</div>
      <kbd>${escapeHtml(item.key)}</kbd>
    </div>`,
  ).join("");

  return `<aside class="glass thick rev-side" aria-label="Help">
    <div class="rev-side-head">
      <h2>Help</h2>
      <button class="round round-sm" data-action="guide-close" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">
      <p class="section-label">Your next step</p>
      <div class="welcome-actions">
        <button class="btn btn-primary" data-action="${nextAction}">${escapeHtml(nextLabel)}</button>
      </div>
      <p class="section-label">Keys while checking</p>
      <div class="plate plate-stack help-keys">${keysHtml}</div>
      <p class="section-label">Find in transcript</p>
      <p class="study-note">Press Ctrl+F and type a word or phrase. Enter goes forward, Shift+Enter goes back. Choose Play to listen. Escape closes Find.</p>
      <p class="section-label">Study cues</p>
      <p class="study-note">Open a recording, choose Study cues, play a passage to the end and choose Sounds right. If it is not a quote yet, press Q. Then add it as Revisit or Exam hint. Preview before you copy.</p>
      <p class="section-label">Where things are</p>
      <div class="plate plate-stack">
        <div class="row">
          ${icon("folder")}
          <div class="grow">
            <span class="row-title">Sound and text</span>
            <span class="row-sub">In the Talaris folder on this PC</span>
          </div>
          <button class="btn btn-sm" data-action="open-folder">Open</button>
        </div>
        <div class="row">
          ${icon("folder")}
          <div class="grow">
            <span class="row-title">Saved files</span>
            <span class="row-sub">Where you saved them last</span>
          </div>
          <button class="btn btn-sm" data-action="open-notes-folder">Open</button>
        </div>
      </div>
      ${renderHelpPrivacy()}
      <div class="welcome-actions">
        <button class="btn btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Practice again</span></button>
        <button class="btn btn-quiet" data-action="reset-tips">Show the tips again</button>
      </div>
    </div>
    ${
      ui.guide
        ? `<div class="rev-side-footer"><button class="btn btn-sm" data-action="guide-return">${icon("chevron-left")}<span>Back to guide</span></button></div>`
        : ""
    }
  </aside>`;
}

/** The quote's details as the restore command takes them; the app restores its own copy by ID. */
export function highlightRestoreMeta(hl: HighlightDto) {
  return {
    id: hl.id,
    labels: hl.labels,
    note: hl.note,
    heard: hl.heard,
    hidden: hl.hidden,
  };
}

function matchKey(entry: string, first: number, last: number): string {
  return `${entry.toLowerCase()}:${first}-${last}`;
}

export function renderMatchAside(snapshot: AppSnapshotDto, ui: ReviewUiState): string {
  if (!ui.matchAsideOpen || !ui.detail) return "";
  const mode = snapshot.settings.word_match_mode ?? "auto";
  const matches = ui.detail.word_matches ?? [];
  const applied = (ui.detail.applied_word_matches ?? []).filter((a) => !a.undone);

  let body: string;
  if (mode === "auto") {
    const appliedItems =
      applied.length > 0
        ? `<p class="section-label">${applied.length} word${applied.length === 1 ? "" : "s"} changed</p>
           <ul class="match-list">${applied
             .map(
               (a) => `<li>
                 <span class="match-list-text">${icon("check").replace('class="icon"', 'class="icon match-ok"')}<span>${escapeHtml(a.original_text)} is now ${escapeHtml(a.entry)}</span></span>
                 <button type="button" class="btn btn-sm btn-quiet" data-action="undo-word-match" data-match-id="${escapeHtml(a.id)}">Undo</button>
               </li>`,
             )
             .join("")}</ul>`
        : `<p class="match-note">No words were changed by themselves.</p>`;

    const lookalikes =
      matches.length > 0
        ? `<p class="section-label">Check these yourself</p>
           <ul class="match-list">${matches
             .map(
               (m) => `<li>
                 <span class="match-list-text">${icon("triangle-alert").replace('class="icon"', 'class="icon match-warn"')}<span>${escapeHtml(m.text)} / ${escapeHtml(m.entry)}</span></span>
                 <button type="button" class="btn btn-sm" data-action="play-specific-match" data-start-ms="${m.start_ms}" data-end-ms="${m.end_ms}">${icon("play")}<span>Play</span></button>
               </li>`,
             )
             .join("")}</ul>
           <p class="match-note">Look-alike words are never changed without asking.</p>`
        : "";

    body = `${appliedItems}${lookalikes}`;
  } else {
    const total = matches.length;
    const results = ui.matchResults ?? [];
    if (total === 0) {
      if (results.length > 0) {
        const acceptedCount = results.filter((r) => r.accepted).length;
        const summaryItems = results
          .map(
            (r) => `<li>
              <span class="match-list-text">${icon(r.accepted ? "check" : "x").replace('class="icon"', r.accepted ? 'class="icon match-ok"' : 'class="icon"')}<span>${r.accepted ? `${escapeHtml(r.text)} is now ${escapeHtml(r.entry)}` : `${escapeHtml(r.text)} stays`}</span></span>
            </li>`,
          )
          .join("");
        body = `<p class="section-label">All ${results.length} heard</p>
          <ul class="match-list">${summaryItems}</ul>
          <p class="match-note">${acceptedCount} changed, ${results.length - acceptedCount} left as heard. The first text is kept.</p>
          <div class="match-aside-actions">
            <button type="button" class="btn btn-primary" data-action="toggle-match-aside">Done</button>
          </div>`;
      } else {
        body = `<p class="match-note">No words sound like your My words list right now.</p>`;
      }
    } else {
      const idx = Math.min(Math.max(0, ui.matchIndex ?? 0), total - 1);
      const cur = matches[idx];
      if (!cur) return "";
      const heard = Boolean(ui.matchHeard?.[matchKey(cur.entry, cur.first, cur.last)]);
      const pct = Math.round((idx / total) * 100);
      const speakerLabel = cur.speaker ?? "Speaker";
      body = `<div class="rev-side-head"><h2>Is this ${escapeHtml(cur.entry)}?</h2><span class="my-words-quiet">${idx + 1} of ${total}</span></div>
        <div class="match-bar"><i style="width:${pct}%"></i></div>
        <p class="match-ctx">${escapeHtml(cur.before)} <span class="match-word${ui.matchPlaying ? " is-now" : ""}">${escapeHtml(cur.text)}</span> ${escapeHtml(cur.after)}<small>${escapeHtml(speakerLabel)}, ${formatClock(cur.start_ms)}</small></p>
        <div class="match-play-row">
          <button type="button" class="btn btn-sm" data-action="play-current-match">${icon(ui.matchPlaying ? "pause" : "play")}<span>${ui.matchPlaying ? "Playing" : heard ? "Play again" : "Play"}</span></button>
          <span class="my-words-quiet">2 seconds of sound</span>
        </div>
        <div class="match-aside-actions">
          <button type="button" class="btn btn-primary" data-action="accept-current-match"${heard ? "" : " disabled"}>Yes, use ${escapeHtml(cur.entry)}</button>
          <button type="button" class="btn btn-sm btn-quiet" data-action="refuse-current-match"${heard ? "" : " disabled"}>No, leave it</button>
        </div>
        <p class="match-note">${heard ? "Enter for yes, N for no." : "Hear it first. Press Space."}</p>`;
    }
  }

  return `<aside class="glass thick rev-side" aria-label="My words">
    <div class="rev-side-head">
      <h2>My words</h2>
      <button class="round round-sm" data-action="toggle-match-aside" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">${body}</div>
  </aside>`;
}

function renderProofPackSheet(ui: ReviewUiState): string {
  const ts = ui.themeTable;
  if (ui.view !== "themes" || !ts?.proofPackOpen || !ts.table) return "";
  const clipCount =
    ts.table.clip_count ??
    ts.table.rows.reduce((sum, r) => sum + r.quotes.filter((q) => q.has_audio).length, 0);
  const totalMs = ts.table.total_clip_ms ?? 0;
  const durationLabel = `${formatClock(totalMs)} of sound, hidden names silenced`;
  const saveDisabled = ts.saveBusy ? " disabled" : "";
  return `<aside class="glass thick rev-side" aria-label="Defense proof pack">
    <div class="rev-side-head">
      <h2>${icon("audio-lines")}<span>Defense proof pack</span></h2>
      <button class="round round-sm" data-action="tt-close-proof-pack" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">
      <div class="plate plate-stack">
        <div class="warning">
          ${icon("triangle-alert")}
          <div class="grow">
            <span class="row-title">The clips are your participants\u2019 real voices</span>
            <span class="row-sub">Give them only to your panel, and check that your consent form allows it.</span>
          </div>
        </div>
      </div>
      <p class="section-label">In the folder</p>
      <div class="plate plate-stack">
        <div class="row">${icon("message-square-text")}<div class="grow"><span class="row-title">Theme table.docx</span><span class="row-sub">Each quote names its clip</span></div></div>
        <div class="row">${icon("audio-lines")}<div class="grow"><span class="row-title">${escapeHtml(pluralize(clipCount, "sound clip"))}</span><span class="row-sub">${escapeHtml(durationLabel)}</span></div></div>
      </div>
    </div>
    <div class="rev-side-footer">
      <span class="grow"></span>
      <button class="btn btn-primary" data-action="tt-save-pack"${saveDisabled}>Save proof pack</button>
    </div>
  </aside>`;
}

export function renderCopySheet(ui: ReviewUiState): string {
  if (ui.view !== "detail" || !ui.detail || ui.copyingJobId !== ui.detail.job_id) return "";
  return `<aside class="glass thick rev-side" aria-label="Copy interview to a folder">
    <div class="rev-side-head">
      <h2>${icon("copy")}<span>Copy interview</span></h2>
      <button class="round round-sm" data-action="close-copy-sheet" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">
      <div class="plate plate-stack">
        <div class="warning">
          ${icon("triangle-alert")}
          <div class="grow">
            <span class="row-title">The copy is not encrypted</span>
            <span class="row-sub">Anyone who has the folder can play the recording and read the text. Keep it where your consent form allows.</span>
          </div>
        </div>
      </div>
      <p class="section-label">In the folder</p>
      <div class="plate plate-stack">
        <div class="row">${icon("audio-lines")}<div class="grow"><span class="row-title">The recording</span><span class="row-sub">Your participants\u2019 real voices</span></div></div>
        <div class="row">${icon("message-square-text")}<div class="grow"><span class="row-title">The text</span><span class="row-sub">Transcript, quotes, notes and marks, with hidden names in full</span></div></div>
      </div>
      <p class="footnote">Ask AI history and study cues stay on this PC.</p>
    </div>
    <div class="rev-side-footer">
      <span class="grow"></span>
      <button class="btn btn-primary" data-action="copy-choose-folder">Choose folder</button>
    </div>
  </aside>`;
}

function renderChapterNoteSheet(ui: ReviewUiState): string {
  const note = ui.chapterNote;
  if (!note || ui.view === "list") return "";
  const { counts } = note;
  const text = chapterNoteText(counts);
  const leftOut = chapterNoteLeftOut(counts)
    .map((line) => `<p class="rev-ch3-line">${escapeHtml(line)}</p>`)
    .join("");
  const body = text
    ? `<p class="rev-ch3-text">${escapeHtml(text)}</p>
      ${leftOut}
      ${note.copyFailed ? `<p class="rev-ch3-line" role="alert">Copy failed. Select the note and press Ctrl+C.</p>` : ""}
      <p class="rev-ch3-line">Talaris counts these from what you did. Change the words to fit your paper.</p>`
    : `<p class="rev-ch3-line">Nothing to count yet. Label and lock a quote to write the note.</p>${leftOut}`;
  const footer = text
    ? `<div class="rev-side-footer">
      <span>${escapeHtml(pluralize(counts.interviews, "interview"))}</span>
      <button class="btn btn-primary btn-sm" id="rev-note-copy" data-action="copy-chapter-note">${icon("copy")}Copy</button>
    </div>`
    : "";
  return `<aside class="glass thick rev-side" aria-label="Note for Chapter 3">
    <div class="rev-side-head">
      <h2>Note for Chapter 3</h2>
      <button class="round round-sm" id="rev-note-close" data-action="close-chapter-note" aria-label="Close" title="Close">${icon("x")}</button>
    </div>
    <div class="rev-side-body">
      ${body}
    </div>
    ${footer}
  </aside>`;
}

/** The page as the pieces that are redrawn apart from each other. */
export function reviewParts(snapshot: AppSnapshotDto, ui: ReviewUiState, logos: ReviewLogos = DEFAULT_LOGOS): Part[] {
  const banner = { key: "error", html: renderErrorBanner(ui) };
  const toast = { key: "toast", html: renderToast(ui) };
  const gate = renderGate(snapshot.protection, ui.protection ?? createProtectionUi());
  if (gate !== null) {
    const parts = [banner, { key: "gate", html: `<div class="rev-gate">${gate}</div>` }];
    return [{ key: "scroll", className: "rev-scroll", parts }, toast];
  }

  const scrollClasses = ["rev-scroll"];
  if (ui.isListening) scrollClasses.push("is-listening");
  if (ui.guideHint) scrollClasses.push("has-guide-hint");

  const page: Part =
    ui.view === "detail" && ui.detail
      ? detailPart(snapshot, ui, ui.detail)
      : ui.view === "themes"
        ? {
            key: "themes",
            html: renderThemeTablePage(snapshot, ui.themeTable ?? createInitialThemeTableUiState()),
          }
        : listPart(snapshot, ui);
  const askOpen = ui.aiOpen && ui.view === "detail" && ui.detail && ui.ask.jobId === ui.detail.job_id;

  const dropOverlay = ui.dropping
    ? `<div class="modal-backdrop rev-drop-backdrop" role="status"><div class="glass drop-target rev-drop-card">${icon("import")}<b>Drop to import</b><span class="drop-sub">WAV, M4A, MP3, FLAC, OGG, Opus, OGA, MP4 or AAC</span></div></div>`
    : "";

  return [
    { key: "scroll", className: scrollClasses.join(" "), parts: [banner, page] },
    { key: "top", html: renderTopBar(snapshot, ui, logos) },
    { key: "player", html: renderPlayer(ui) },
    toast,
    { key: "match", html: renderMatchAside(snapshot, ui) },
    { key: "proof", html: renderProofPackSheet(ui) },
    { key: "chapter", html: renderChapterNoteSheet(ui) },
    { key: "copy", html: renderCopySheet(ui) },
    { key: "highlights", html: renderHighlightsSheet(ui) },
    { key: "ask", html: askOpen && ui.detail ? renderAskSheet(ui.ask, ui.detail) : "" },
    { key: "help", html: renderHelpSheet(snapshot, ui) },
    { key: "menu", html: renderMenu(snapshot, ui) },
    { key: "delete", html: renderDeleteDialog(ui) },
    { key: "folder-modal", html: renderReviewFolderModal(ui.folderModal ?? null) },
    { key: "import", html: renderMultiImportModal(ui) },
    { key: "drop", html: dropOverlay },
  ];
}

export function renderReviewHtml(
  snapshot: AppSnapshotDto,
  ui: ReviewUiState,
  logos: ReviewLogos = DEFAULT_LOGOS,
): string {
  return partsHtml(reviewParts(snapshot, ui, logos));
}
