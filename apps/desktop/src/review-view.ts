import { formatClock } from "./api.ts";
import { hiddenFor, markLine, markRow, renderAskSheet, type AskState } from "./ask-ai.ts";
import { chapterNoteLeftOut, chapterNoteText } from "./chapter-note.ts";
import {
  type OpenPair,
  type Passage,
  activeQueue,
  coveredWords,
  fixesForTurn,
  isHeard,
  isSettled,
  keyMomentForTurn,
  keyMomentSourceText,
  layoutPins,
  quoteCovering,
  quoteInHand,
  inOrder,
  listenWaitText,
  openPairs,
  studyTarget,
  passageInHand,
  queueTimeText,
  rowStateText,
  showsWholeLines,
  stillListening,
  turnNeedsSpeaker,
  turnWords,
  wholeLines,
} from "./check-quotes.ts";
import { icon } from "./icons.ts";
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
import { guideFor } from "./guide.ts";
import { createProtectionUi, renderGate, type ProtectionUi } from "./protection-view.ts";
import {
  type StudyUiState,
  renderStudyList,
  renderStudyPreview,
  renderWaitingMarks,
} from "./study-view.ts";
import { HELP_KEYS, TIP_IDS, isTipVisible, renderHelpPrivacy } from "./practice.ts";
import {
  canOpenThemeTable,
  eligibleTargetThemes,
  shouldFillThemeTableButton,
} from "./theme-table.ts";
import {
  type ThemeTableUiState,
  createInitialThemeTableUiState,
  renderThemeTablePage,
} from "./theme-table-view.ts";
import type {
  AskMark,
  ChapterNoteCounts,
  AppSnapshotDto,
  ExportFormat,
  FixDto,
  HighlightDto,
  JobDetailDto,
  JobSummaryDto,
  StudyDto,
  TurnDto,
} from "./types.ts";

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
  copyRefusal: { jobId: string; highlightIndex: number; message: string; text: string | null } | null;
  menu: ReviewMenuKind;
  menuStyle: string;
  deleteDialogOpen: boolean;
  toast: ReviewToast | null;
  errorMessage: string | null;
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

const MARK_WINDOW_MS = 10_000;

export function speakerRoleIndex(turn: TurnDto, speakers: string[]): 0 | 1 | 2 {
  const label = (turn.speaker ?? "").toLowerCase();
  const code = (turn.participant_code ?? "").toLowerCase();
  if (label === "interviewer" || code === "int" || (!label && !code)) return 0;
  const participants = speakers.filter((s) => s.toLowerCase() !== "interviewer");
  const pos = participants.indexOf(turn.speaker ?? "");
  if (pos >= 0) return pos % 2 === 0 ? 1 : 2;
  return 1;
}

export function speakerDisplayCode(turn: TurnDto, isLocked = false): string {
  const base = turn.participant_code || turn.speaker || "Speaker";
  if (turn.speaker_unsure && !isLocked && (turn.participant_code || turn.speaker)) {
    return `${base}?`;
  }
  return base;
}

function durationWord(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} second${totalSec === 1 ? "" : "s"}`;
  const mins = Math.round(totalSec / 60);
  return `${mins} minute${mins === 1 ? "" : "s"}`;
}

function jobSubtitle(job: JobSummaryDto, snapshot?: AppSnapshotDto): string {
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

function detailSubtitle(detail: JobDetailDto, summary: JobSummaryDto | undefined): string {
  const parts: string[] = [durationWord(detail.duration_ms)];
  const participants = detail.speakers.filter((s) => s.toLowerCase() !== "interviewer").length;
  if (participants > 0) parts.push(pluralize(participants, "participant"));
  if (detail.marks.length > 0) parts.push(pluralize(detail.marks.length, "mark"));
  if (summary?.has_raw_transcript === false && summary.transcribing) {
    const pct = summary.chunks_total > 0 ? Math.round((summary.chunks_done / summary.chunks_total) * 100) : 0;
    parts.push(`Transcribing, ${pct}%`);
  }
  return parts.join(", ");
}

function highlightTurnText(text: string, highlights: HighlightDto[]): string {
  let out = escapeHtml(text);
  for (const hl of highlights) {
    const needle = escapeHtml(hl.text);
    if (needle && out.includes(needle)) {
      out = out.replace(needle, `<mark>${needle}</mark>`);
    }
  }
  return out;
}

function lastWord(text: string): string {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function firstWord(text: string): string {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  return parts[0] ?? "";
}

function turnOverlapsHighlight(turn: TurnDto, hl: HighlightDto): boolean {
  return hl.first <= turn.last_word && hl.last >= turn.first_word;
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
    const fillTable = shouldFillThemeTableButton(snapshot);
    const tableBtn = showTable
      ? `<button class="${fillTable ? "btn btn-primary rev-single-primary" : "btn"}" data-action="open-theme-table">${icon("table")}<span>Theme table</span></button>`
      : "";
    return `<div class="rev-bar">
      <div class="glass rev-cap">
        <button class="rev-cap-btn" data-action="go-list" aria-label="Talaris interviews">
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
        <button class="rev-cap-btn" data-action="go-list">${icon("chevron-left")}<span>Interviews</span></button>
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
        <button class="rev-cap-btn" data-action="go-list">${icon("chevron-left")}<span>Interviews</span></button>
      </div>
      <span class="grow"></span>
      <div class="glass rev-cap">${helpButton}</div>
      <button class="btn btn-primary rev-single-primary" data-action="go-list">Done</button>
    </div>`;
  }

  const d = ui.detail;
  const summary = d ? snapshot.jobs.find((j) => j.job_id === d.job_id) : undefined;
  const ready = Boolean(d?.has_raw_transcript);
  const lastFmt: ExportFormat = d?.last_export_format ?? snapshot.settings.last_export_format;
  const isFailed = Boolean(d && snapshot.queue.status === "failed" && snapshot.queue.paused_job_id === d.job_id);
  const showTranscribe = Boolean(
    d &&
      d.has_audio &&
      !d.has_raw_transcript &&
      !summary?.has_raw_transcript &&
      (isFailed || (!summary?.transcribing && !summary?.queued && summary?.recording_status !== "recording")),
  );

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
          // The practice interview is never saved, so there is nothing to share or record.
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
        ${showTranscribe && repair ? `<button class="${retry} rev-single-primary" data-action="open-speech-page" data-page="${repair.page}">${repair.label}</button>` : ""}
        ${showTranscribe && !repair ? `<button class="${retry} rev-single-primary" data-action="transcribe-job">${summary?.paused || (snapshot.queue.status === "failed" && snapshot.queue.paused_job_id === d.job_id) ? "Go on" : "Transcribe"}</button>` : ""}`
      : "";

  return `<div class="rev-bar${ready ? " is-reading" : ""}">
    <div class="glass rev-cap">
      <button class="rev-cap-btn" data-action="go-list" aria-label="Interviews" title="Interviews">${icon("chevron-left")}<span>Interviews</span></button>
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
  // Marked, since what it says is longer than its own name and the bar makes room.
  return `<button class="rev-cap-btn" data-action="toggle-ai" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" aria-pressed="${open}"${said ? " data-mark" : ""}>${icon(name)}<span>${escapeHtml(label)}</span></button>`;
}

export function studyMasks(ui: ReviewUiState, jobId: string): string[] {
  return ui.studyHidden?.get(jobId) ?? [];
}

/** Words hidden from Ask AI are hidden from Study cues of the same interview, never the other way round. */
export function studyRedactions(ui: ReviewUiState, jobId: string): string[] {
  return [...new Set([...hiddenFor(ui.ask, jobId), ...studyMasks(ui, jobId)])];
}

function renderListPage(snapshot: AppSnapshotDto): string {
  const count = snapshot.jobs.length;
  const body =
    count === 0
      ? `<div class="empty-ways">
          <div class="plate empty-way">
            ${icon("mic")}
            <b>Record an interview</b>
            <p>Talaris turns it into text by itself.</p>
            <button class="btn btn-primary" data-action="start-record-from-review">Start recording</button>
          </div>
          <div class="plate empty-way">
            ${icon("import")}
            <b>Bring in audio</b>
            <p>From your phone or a groupmate.</p>
            <button class="btn" data-action="import-audio-review">Choose audio</button>
          </div>
          <div class="plate empty-way">
            ${icon("circle-help")}
            <b>Practice first</b>
            <p>Two minutes, with a sample interview.</p>
            <button class="btn" data-action="open-practice">Practice</button>
          </div>
        </div>`
      : `<div class="rev-lib">${snapshot.jobs
          .map((job) => {
            const pct = job.chunks_total > 0 ? Math.round((job.chunks_done / job.chunks_total) * 100) : 0;
            const state = job.has_raw_transcript ? rowStateText(job, snapshot.passage_extra_ms) : null;
            const stateLine = state
              ? `<span class="rev-lib-sub rev-lib-state">${state.ready ? icon("circle-check") : ""}<span>${escapeHtml(state.text)}</span></span>`
              : "";
            const trailing =
              job.transcribing || job.paused
                ? progressRingSvg(pct)
                : job.has_raw_transcript && (job.to_check ?? 0) > 0
                  ? `<button class="btn btn-primary btn-sm" data-action="continue-job" data-job-id="${escapeHtml(job.job_id)}">Continue</button>`
                  : `<span class="row-chevron">${icon("chevron-right")}</span>`;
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
              ${trailing}
            </div>`;
          })
          .join("")}</div>`;

  return `<div class="rev-page">
    <h1 class="rev-display">Interviews</h1>
    <p class="rev-subtitle">${escapeHtml(count === 0 ? "None on this PC yet" : `${count} on this PC`)}</p>
    ${body}
  </div>`;
}

function renderTurnBubble(
  turn: TurnDto,
  nextTurn: TurnDto | undefined,
  detail: JobDetailDto,
  ui: ReviewUiState,
): string {
  const canFixBoundary = Boolean(nextTurn && nextTurn.speaker !== turn.speaker);
  if (ui.fixingBoundary && nextTurn && canFixBoundary) {
    const nextCode = speakerDisplayCode(nextTurn);
    const inHand = passageInHand(detail, turn.index, ui.selectedWordRange)!;
    const covered = coveredWords(detail, inHand);
    const giveWord = lastWord(turn.text);
    const takeWord = firstWord(nextTurn.text);
    const give = covered.has(turn.last_word) ? "the last word" : `\u201c${escapeHtml(giveWord)}\u201d`;
    const nextCovered = coveredWords(detail, passageInHand(detail, nextTurn.index, null)!);
    const take = nextCovered.has(nextTurn.first_word) ? "the first word" : `\u201c${escapeHtml(takeWord)}\u201d`;
    return `<div class="glass bubble rev-bubble" role="group" aria-label="Fix the speaker change">
      <button data-action="move-word-next" data-turn-index="${turn.index}"${giveWord ? "" : " disabled"}>${icon("arrow-down")}<span>Give ${give} to ${escapeHtml(nextCode)}</span></button>
      <button data-action="replay-boundary" data-turn-index="${turn.index}"${detail.has_audio ? "" : " disabled"}>${icon("play")}<span>Hear the change</span></button>
      <button data-action="move-word-prev" data-turn-index="${turn.index}"${takeWord ? "" : " disabled"}>${icon("arrow-up")}<span>Take ${take} back</span></button>
      <button data-action="toggle-fix" aria-label="Done" title="Done">${icon("check")}</button>
    </div>`;
  }

  const passage = passageInHand(detail, turn.index, ui.selectedWordRange)!;
  const target = ui.study ? studyTarget(detail, turn.index, ui.study.highlightId, ui.selectedWordRange) : null;
  const state = target
    ? passageState(detail, passage, target.quote, Boolean(target.refusal))
    : passageState(detail, passage);
  const playing = ui.playingTurn === turn.index;
  const fixWordsEnabled = ui.fixWordsEnabled ?? true;
  const button = (action: string, iconName: Parameters<typeof icon>[0], label: string, key: string, extra = "") =>
    `<button data-action="${action}" data-turn-index="${turn.index}"${extra}>${icon(iconName)}<span>${label}</span><kbd>${key}</kbd></button>`;
  const playBtn = button(
    "play-passage",
    playing ? "pause" : "play",
    playing ? "Stop" : state.heard ? "Replay" : "Play",
    "Space",
    detail.has_audio ? "" : " disabled",
  );
  const rightBtn = detail.has_audio
    ? button(
        "sounds-right",
        state.locked ? "lock" : state.settled ? "circle-check" : "check",
        state.locked ? "Locked" : state.settled ? "Checked" : "Sounds right",
        "Enter",
      )
    : "";
  const quoteBtn = button("quote-passage", "quote", state.quote ? "Quoted" : "Quote", "Q", ` aria-pressed="${Boolean(state.quote)}"`);
  const fixBtn = fixWordsEnabled
    ? button("open-fix-words", "pencil", "Fix", "F", detail.has_audio ? "" : " disabled")
    : "";

  return `<div class="glass bubble rev-bubble" role="group" aria-label="This passage">
    ${playBtn}
    ${rightBtn}
    ${quoteBtn}
    ${fixBtn}
    ${ui.study || ui.isPractice ? "" : `<button data-action="open-study" data-turn-index="${turn.index}">${icon("list")}<span>Study cues</span></button>`}
    ${canFixBoundary ? `<button data-action="toggle-fix">${icon("chevrons-up-down")}<span>Fix the change below</span></button>` : ""}
  </div>`;
}

function voiceCountWords(count: number): string {
  if (count === 1) return "one voice";
  if (count === 2) return "two voices";
  if (count === 3) return "three voices";
  return `${count} voices`;
}

function renderWhoScreen(detail: JobDetailDto): string {
  const speakers =
    detail.speakers.length > 0 ? detail.speakers : ["Interviewer", "Participant 1"];
  const guessed = Boolean(detail.speakers_guessed);
  const title = `Who is in ${jobDisplayName(detail)}?`;
  const subtitle = guessed
    ? `Talaris heard ${voiceCountWords(speakers.length)}. Check them once.`
    : "Give each person a code. You confirm who spoke each time you lock a quote.";

  const rows = speakers
    .map((label, idx) => {
      const isInterviewer = label.toLowerCase() === "interviewer";
      const fallback = isInterviewer ? "INT" : `P${String(idx === 0 ? 1 : idx).padStart(2, "0")}`;
      const code = detail.participant_codes[label] ?? fallback;
      const sample = detail.speaker_samples?.[label];
      const subText = sample?.text
        ? `\u201c${sample.text}\u201d`
        : isInterviewer
          ? "Usually you"
          : "A code, never a real name";
      const trailing =
        guessed && isInterviewer
          ? `<span class="who-badge">INT</span>`
          : `<input class="who-code" type="text" maxlength="12" value="${escapeHtml(code)}" data-who-label="${escapeHtml(label)}" aria-label="Participant code" />`;

      if (guessed) {
        return `<div class="who-row who-row-guessed">
          <button class="round round-sm" data-action="play-voice-sample" data-speaker="${escapeHtml(label)}" aria-label="Hear voice ${idx + 1}" title="Hear voice ${idx + 1}"${detail.has_audio && sample ? "" : " disabled"}>${icon("play")}</button>
          <div class="who-row-meta">
            <span class="row-title">Voice ${idx + 1}</span>
            <span class="who-sample">${escapeHtml(subText)}</span>
          </div>
          ${trailing}
        </div>`;
      }

      return `<div class="who-row">
        <span class="row-title">${escapeHtml(label)}</span>
        <input class="who-code" type="text" maxlength="12" value="${escapeHtml(code)}" data-who-label="${escapeHtml(label)}" aria-label="Code for ${escapeHtml(label)}" />
      </div>`;
    })
    .join("");

  const extraSwap =
    guessed && speakers.length >= 2
      ? `<button class="btn btn-quiet btn-sm" data-action="swap-voices"><span>Swap the voices</span></button>`
      : "";

  return `<div class="rev-page">
    <h1 class="rev-display">${escapeHtml(title)}</h1>
    <p class="rev-subtitle">${escapeHtml(subtitle)}</p>
    <div class="who-form">
      <div class="plate plate-stack">${rows}</div>
      <div class="rev-state-actions">
        <button class="btn btn-primary" data-action="save-who">${guessed ? "Start checking" : "Save"}</button>
        ${extraSwap}
        <button class="btn btn-quiet btn-sm" data-action="close-who">Cancel</button>
      </div>
      <p class="who-foot">Codes go into the table and every saved file.</p>
    </div>
  </div>`;
}

/** Study cues cannot tell which words are meant, so none are asked about. */
function noPassageInHand(detail: JobDetailDto, turnIndex: number, ui: ReviewUiState): boolean {
  if (!ui.study) return false;
  return studyTarget(detail, turnIndex, ui.study.highlightId, ui.selectedWordRange)?.refusal === "ambiguous";
}

/** What the margin says about the second listen of the passage in hand. */
function renderSecondListenCard(
  turn: TurnDto,
  detail: JobDetailDto,
  ui: ReviewUiState,
  passage: Passage,
  inHand: boolean,
  quoted: boolean,
): string {
  const line = (text: string) => `<p class="sl-hint">${escapeHtml(text)}</p>`;
  if (noPassageInHand(detail, turn.index, ui)) return "";
  const pairs = openPairs(detail, passage);
  if (pairs.length === 0) {
    if (stillListening(detail, passage)) {
      if (!inHand && !quoted) return "";
      const waits = listenWaitText(detail);
      return line(waits || "Listening again to this passage. You can go on.");
    }
    const agreed = detail.second_listen?.windows.some(
      (w) => w.status === "done" && w.outcome === "agree" && w.turn_indices.includes(turn.index),
    );
    return agreed ? `<div class="sl-agree">${icon("circle-check")}<span>Both listens agree</span></div>` : "";
  }
  if (!inHand) return "";
  if (!isHeard(detail, passage.first, passage.last)) {
    return line("Listen first. Then both readings appear.");
  }
  // A choice made under an open editor would be undone by its Save.
  if (ui.fixTurnIndex === turn.index) return line("The two readings wait while you fix the words.");
  if (!showsWholeLines(pairs, passage)) {
    const left = pairs.length === 1 ? "1 word" : `${pairs.length} words`;
    return line(`Which did you hear? ${left} left.`);
  }
  const lines = wholeLines(detail, passage, pairs);
  const options = inOrder(lines.first, lines.second)
    .map(
      (r, at) => `<button class="sl-opt" data-action="pick-reading" data-turn-index="${turn.index}" data-side="${r.side}">
      <span class="sl-opt-body"><b>${escapeHtml(r.text)}</b></span>
      <kbd>${at + 1}</kbd>
    </button>`,
    )
    .join("");
  const cantTell = pairs.some((p) => p.words.length > 0)
    ? `<div class="sl-actions"><button class="btn btn-sm btn-quiet" data-action="cant-tell" data-turn-index="${turn.index}">Can\u2019t tell<kbd>3</kbd></button></div>`
    : "";
  return `<div class="sl-card" role="group" aria-label="Which line did you hear?">
    <div class="sl-card-head"><span>Which did you hear?</span></div>
    ${options}
    ${cantTell}
  </div>`;
}

/** Both readings where the word stands. The first open pair takes the keys. */
function renderPair(turn: TurnDto, pair: OpenPair, at: number): string {
  const next = at === 0;
  const key = (n: number) => (next ? `<kbd>${n}</kbd>` : "");
  const readings = inOrder(pair.first, pair.second)
    .map(
      (r, i) =>
        `<button data-action="pick-reading" data-turn-index="${turn.index}" data-pair="${at}" data-side="${r.side}">${escapeHtml(r.text)}${key(i + 1)}</button>`,
    )
    .join("");
  const cantTell =
    pair.words.length > 0
      ? `<button class="rev-pair-none" data-action="cant-tell" data-turn-index="${turn.index}" data-pair="${at}">Can\u2019t tell${key(3)}</button>`
      : "";
  return `<span class="rev-pair${next ? " is-next" : ""}" role="group" aria-label="Which did you hear?">${readings}${cantTell}</span>`;
}

/** What the passage in hand holds back, and what it asks. */
interface Asking {
  covered: Map<number, number>;
  pairs: OpenPair[];
}

function renderTurnTextContent(
  turn: TurnDto,
  detail: JobDetailDto,
  ui: ReviewUiState,
  turnHighlights: HighlightDto[],
  asking: Asking,
): string {
  const words = turnWords(detail, turn);
  const activeSel = ui.selectedWordRange;
  const activeWord = ui.isListening ? (ui.activeWordIndex ?? null) : null;
  if (words.length === 0) return highlightTurnText(turn.text, turnHighlights);

  return words
    .map((w) => {
      // Words only the second listen heard are asked after the word they follow.
      const added = asking.pairs
        .map((p, at) => (p.words.length === 0 && p.anchor === w.index ? ` ${renderPair(turn, p, at)}` : ""))
        .join("");
      const at = asking.pairs.findIndex((p) => p.words.includes(w.index));
      if (at >= 0) {
        return asking.pairs[at].words[0] === w.index ? renderPair(turn, asking.pairs[at], at) + added : added;
      }
      const classes = ["rev-word"];
      if (w.unclear) classes.push("is-unclear");
      if (w.fixed) classes.push("is-fixed");
      if (w.hidden) classes.push("is-hidden");
      if (activeWord === w.index) classes.push("is-now");
      const inQuote = turnHighlights.some((h) => w.index >= h.first && w.index <= h.last);
      const inSel = activeSel && w.index >= activeSel.first && w.index <= activeSel.last;
      if (inQuote || inSel) classes.push("is-sel");
      const where = `data-word-index="${w.index}" data-turn-index="${turn.index}"`;
      const width = asking.covered.get(w.index);
      if (width !== undefined) {
        // The word is left out of the page, not only out of sight.
        const covered = classes.filter((c) => c !== "is-unclear" && c !== "is-fixed").join(" ");
        return `<span class="${covered} rev-cover" ${where} style="width:${width}ch"><span class="sr-only">covered until heard</span></span>${added}`;
      }
      const quote = turnHighlights.find((h) => w.index >= h.first && w.index <= h.last) ?? turnHighlights[0];
      if (isHidingNames(ui, turn, turnHighlights) && (inQuote || w.hidden)) {
        return `<button type="button" class="${classes.join(" ")}" data-action="toggle-hidden-word" ${where} data-highlight-index="${quote.index}" aria-pressed="${w.hidden}">${escapeHtml(w.text)}</button>${added}`;
      }
      return `<span class="${classes.join(" ")}" ${where}>${escapeHtml(w.text)}</span>${added}`;
    })
    .filter(Boolean)
    .join(" ");
}

function isHidingNames(ui: ReviewUiState, turn: TurnDto, turnHighlights: HighlightDto[]): boolean {
  return ui.hidingTurn === turn.index && ui.selectedTurnIndex === turn.index && turnHighlights.length > 0;
}

/** The six states of a passage, each with its own words, icon and colour. */
function passageState(
  detail: JobDetailDto,
  passage: Passage,
  quote = quoteCovering(detail, passage),
  refused = false,
) {
  // A locked quote a second listen disagrees with asks for one more answer.
  const reopened = Boolean(quote?.checked) && openPairs(detail, passage).length > 0;
  const locked = Boolean(quote?.checked) && !reopened;
  const heard = isHeard(detail, passage.first, passage.last);
  // Words Study cues refuses to act on may sit inside quotes, so "not a quote" would be false.
  const settled = locked || (!quote && !refused && isSettled(detail, passage.first, passage.last));
  const [kind, iconName, label]: [string, Parameters<typeof icon>[0], string] = reopened
    ? ["is-waiting", "quote", "Quote, one word to hear"]
    : quote
    ? locked
      ? ["is-locked", "lock", "Quote, locked"]
      : heard
        ? ["is-quoted", "quote", "Quote, not locked yet"]
        : ["is-waiting", "quote", "Quote, listen to lock"]
    : settled
      ? ["is-locked", "circle-check", "Checked, not a quote"]
      : heard
        ? ["is-heard", "check", "Heard. Do the words match?"]
        : ["", "play", "Not heard yet"];
  return { quote, locked, heard, settled, kind, iconName, label };
}

/** Why a passage is waiting; nothing once it has been dealt with. */
function waitingReason(detail: JobDetailDto, turn: TurnDto, passage: Passage, settled: boolean) {
  if (settled) return "";
  const moment = keyMomentForTurn(detail, turn.index);
  const queued = detail.queue?.find(
    (q) => q.turn_index === turn.index && q.first <= passage.last && q.last >= passage.first,
  );
  const [kind, iconName, text]: [string, Parameters<typeof icon>[0], string] | ["", "quote", ""] =
    moment && !moment.locked
      ? [moment.source, moment.source === "marked" ? "bookmark" : "audio-lines", keyMomentSourceText(moment.source)]
      : queued?.kind === "quote"
        ? ["quote", "quote", "You are quoting this"]
        : ["", "quote", ""];
  return text ? `<p class="km-why is-${kind}">${icon(iconName)}<span>${text}</span></p>` : "";
}

function renderMarginCard(
  turn: TurnDto,
  detail: JobDetailDto,
  ui: ReviewUiState,
  isSelected: boolean,
): string {
  const moment = keyMomentForTurn(detail, turn.index);
  const passage = passageInHand(detail, turn.index, isSelected ? ui.selectedWordRange : null)!;
  const target = ui.study ? studyTarget(detail, turn.index, ui.study.highlightId, ui.selectedWordRange) : null;
  const hl = target ? target.quote : quoteInHand(detail, passage);
  const slHtml = renderSecondListenCard(turn, detail, ui, passage, isSelected, Boolean(hl));
  // With no one passage to describe, the card holds only an open second listen.
  if (target?.refusal) return slHtml ? `<div class="rev-card is-cur">${slHtml}</div>` : "";
  const state = target ? passageState(detail, passage, hl) : passageState(detail, passage);
  const found = detail.words?.length
    ? ui.ask.status?.record.found.find(
        (f) =>
          ui.ask.jobId === detail.job_id &&
          f.start_ms >= turn.start_ms &&
          f.end_ms <= turn.end_ms,
      )
    : undefined;
  if (!hl && !moment && !isSelected && !slHtml && !state.settled && !found) return "";
  const foundHtml = found
    ? `<p class="km-why">${icon("message-square-text")}<span>Found with ${found.app === "Claude" ? "Claude" : "AI"}</span></p>`
    : "";

  const isLocked = Boolean(hl?.checked);
  const askingWho = ui.askingWhoForTurn === turn.index && turnNeedsSpeaker(turn);
  const labels = hl?.labels ?? [];
  const suggestions = (isSelected ? (ui.suggestedLabels ?? []) : []).filter(
    (s) => !labels.some((l) => l.toLowerCase() === s.toLowerCase()),
  );

  const lockState = `<span class="rev-card-lock ${state.kind}">${icon(state.iconName)}<span>${state.label}</span></span>`;

  const uncertain =
    turn.speaker_unsure && !isLocked
      ? `<p class="km-why is-unclear">${icon("triangle-alert")}<span>Speaker not certain</span></p>`
      : "";
  const sourceHint = waitingReason(detail, turn, passage, state.settled) + uncertain;

  const whoPrompt = askingWho
    ? `<div class="rev-who-ask" role="group" aria-label="Who said this?">
        <b>Who said this?</b>
        <div class="rev-who-ask-actions">
          ${[...new Set(["Interviewer", "Participant 1", "Participant 2", ...detail.speakers])]
            .map(
              (sp) =>
                `<button class="btn btn-sm" data-action="assign-speaker" data-turn-index="${turn.index}" data-speaker="${escapeHtml(sp)}">${escapeHtml(detail.participant_codes[sp] || sp)}</button>`,
            )
            .join("")}
        </div>
      </div>`
    : "";

  const chipsHtml = labels
    .map(
      (lbl) =>
        `<button class="rev-chip is-on" data-action="remove-label" data-highlight-index="${hl!.index}" data-label="${escapeHtml(lbl)}" aria-label="Remove label ${escapeHtml(lbl)}">${escapeHtml(lbl)}${icon("x")}</button>`,
    )
    .join("");

  const suggestHtml = suggestions
    .slice(0, 2)
    .map(
      (lbl) =>
        `<button class="rev-chip is-suggest" data-action="add-label" data-turn-index="${turn.index}" data-label="${escapeHtml(lbl)}">+ ${escapeHtml(lbl)}</button>`,
    )
    .join("");

  const labelInputHtml = isSelected
    ? `<input class="rev-chip-input" id="rev-label-input-${turn.index}" data-label-turn="${turn.index}" type="text" placeholder="Add label" aria-label="Add label" />`
    : "";

  const noteHtml =
    hl && isSelected
      ? `<input class="rev-note-input" id="rev-note-input-${hl.index}" data-note-highlight="${hl.index}" type="text" value="${escapeHtml(hl.note ?? "")}" placeholder="Add a note" aria-label="Quote note" />`
      : hl?.note
        ? `<p class="rev-note-text">${escapeHtml(hl.note)}</p>`
        : "";

  const hiding = Boolean(hl) && isSelected && ui.hidingTurn === turn.index && ui.fixTurnIndex !== turn.index;
  const hideHint = hiding
    ? `<p class="rev-note-text" role="status">Press a word to hide it in saved files and clips. Press [name] to show it again.</p>`
    : "";
  // The practice interview is never saved, so it has nothing to hide from.
  const hideBtn =
    hl && isSelected && !ui.isPractice
      ? `<button class="btn btn-sm btn-quiet" data-action="toggle-hiding" data-turn-index="${turn.index}" aria-pressed="${hiding}">${icon("lock")}<span>Hide a name</span></button>`
      : "";

  const refusal =
    isLocked && ui.copyRefusal?.jobId === detail.job_id && ui.copyRefusal.highlightIndex === hl!.index
      ? ui.copyRefusal
      : null;
  const refusalHtml = refusal
    ? `<div class="rev-copy-refusal">
        <p class="km-why is-unclear" role="alert">${icon("triangle-alert")}<span>${escapeHtml(refusal.message)}</span></p>
        ${
          refusal.text
            ? `<textarea readonly rows="4" aria-label="Text kept visible after copy failure">${escapeHtml(refusal.text)}</textarea>`
            : ""
        }
      </div>`
    : "";

  const actionsHtml = hl
    ? `<div class="rev-margin-actions">
        ${isLocked ? `<button class="btn btn-sm btn-quiet rev-margin-copy" data-action="copy-quote" data-highlight-index="${hl.index}">${icon("copy")}<span>Copy</span></button>` : ""}
        ${isLocked ? `<button class="btn btn-sm btn-quiet" data-action="unlock-highlight" data-highlight-index="${hl.index}">Unlock</button>` : ""}
        <button class="btn btn-sm btn-quiet" data-action="remove-highlight" data-highlight-index="${hl.index}">${icon("rotate-ccw")}<span>Take back</span></button>
      </div>`
    : "";

  return `<div class="rev-card${isSelected ? " is-cur" : ""}">
    <div class="rev-card-head">${lockState}</div>
    ${sourceHint}
    ${foundHtml}
    ${slHtml}
    ${whoPrompt}
    ${chipsHtml || suggestHtml || labelInputHtml ? `<div class="rev-card-chips">${chipsHtml}${suggestHtml}${labelInputHtml}</div>` : ""}
    ${noteHtml}
    ${hideBtn ? `<div class="rev-margin-actions">${hideBtn}</div>` : ""}
    ${hideHint}
    ${actionsHtml}
    ${refusalHtml}
  </div>`;
}

function renderTurn(turn: TurnDto, d: JobDetailDto, ui: ReviewUiState): string {
  const role = speakerRoleIndex(turn, d.speakers);
  const isQuestion = role === 0;
  const isSelected = ui.selectedTurnIndex === turn.index;
  const isNow = ui.isListening && ui.activeTurnIndex === turn.index;
  const isFixingWords = ui.fixTurnIndex === turn.index;
  const nextTurn = d.turns.find((t) => t.index === turn.index + 1);
  const turnHighlights = d.highlights.filter((h) => turnOverlapsHighlight(turn, h));
  const primaryHl = turnHighlights[0] ?? null;
  const turnFixes = fixesForTurn(d, turn);

  const inHand = isSelected ? passageInHand(d, turn.index, ui.selectedWordRange) : null;
  const covered = inHand ? coveredWords(d, inHand) : new Map<number, number>();
  const open =
    inHand && !isFixingWords && !noPassageInHand(d, turn.index, ui) && isHeard(d, inHand.first, inHand.last)
      ? openPairs(d, inHand)
      : [];
  const pairs = inHand && !showsWholeLines(open, inHand) ? open : [];
  const bodyHtml = isFixingWords
    ? `<textarea class="rev-fix-editor ${isQuestion ? "question" : "answer"}" id="rev-fix-input" data-fix-turn="${turn.index}" spellcheck="false" aria-label="Fix the words">${escapeHtml(ui.fixDraftText ?? turn.text)}</textarea>
      <div class="rev-fix-actions">
        <button class="btn btn-primary btn-sm" data-action="save-fix" data-turn-index="${turn.index}">Save</button>
        <button class="btn btn-sm" data-action="cancel-fix">Cancel</button>
        <button class="btn btn-sm btn-quiet" data-action="cant-tell-selection" data-turn-index="${turn.index}">Can\u2019t tell</button>
        <span class="rev-note-text">Enter saves and replays. Ctrl+Space plays.</span>
      </div>`
    : `<div class="rev-text ${isQuestion ? "question" : "answer"} rev-turn-words" ${
        // Buttons cannot stand inside a button.
        isHidingNames(ui, turn, turnHighlights)
          ? `role="group" aria-label="Words to hide"`
          : `data-action="select-turn"${pairs.length > 0 ? "" : ` role="button" tabindex="0" aria-expanded="${isSelected}"`}`
      } data-turn-index="${turn.index}">${renderTurnTextContent(turn, d, ui, turnHighlights, { covered, pairs })}</div>`;

  const fixDiffHtml = turnFixes
    // The line beneath a fix would spell a covered word out.
    .filter((fx) => ![...covered.keys()].some((i) => i >= fx.first && i <= fx.last))
    .map(
      (fx) => `<div class="rev-fix-diff">
        ${icon("rotate-ccw")}
        <span>${fixLine(fx)}</span>
        <button class="btn btn-sm btn-quiet" data-action="undo-fix" data-fix-index="${fx.index}">Put back</button>
      </div>`,
    )
    .join("");

  const marginHtml = renderMarginCard(turn, d, ui, isSelected);

  const picking = ui.aiOpen && ui.ask.jobId === ui.detail?.job_id && ui.ask.screen === "share" && ui.ask.scope === "picked";
  const pickKey = `${turn.start_ms}-${turn.end_ms}`;
  const pickHtml = picking
    ? `<label class="ask-pick"><input type="checkbox" data-ask="pick" id="ask-pick-${turn.index}" data-turn="${pickKey}"${ui.ask.picked.has(pickKey) ? " checked" : ""} /><span>Share</span><span class="sr-only"> the passage at ${formatClock(turn.start_ms)}</span></label>`
    : "";

  return `<div class="rev-turn${isQuestion ? " is-ask" : ""}${isSelected ? " is-sel" : ""}${isNow ? " is-now" : ""}" data-turn-index="${turn.index}">
    <div class="rev-turn-main">
      <button class="who who-${role} rev-who" data-action="menu-speaker" data-turn-index="${turn.index}" title="${turn.speaker_unsure && !primaryHl?.checked ? "Speaker not certain. Click to change" : "Change speaker"}">
        <span>${escapeHtml(speakerDisplayCode(turn, Boolean(primaryHl?.checked)))}</span>
        <time class="mono">${formatClock(turn.start_ms)}</time>
      </button>
      ${pickHtml}
      ${bodyHtml}
      ${fixDiffHtml}
      ${isSelected && !isFixingWords ? renderTurnBubble(turn, nextTurn, d, ui) : ""}
      ${isSelected && ui.hint ? `<p class="rev-hint" role="status">${escapeHtml(ui.hint)}</p>` : ""}
    </div>
    <div class="rev-margin">${marginHtml}</div>
  </div>`;
}

function renderDetailPage(snapshot: AppSnapshotDto, ui: ReviewUiState): string {
  const d = ui.detail;
  if (!d) return renderListPage(snapshot);
  if (ui.whoOpen) return renderWhoScreen(d);
  const summary = snapshot.jobs.find((j) => j.job_id === d.job_id);
  const study = ui.studyData;
  if (ui.study && study && ui.study.mode !== "list") {
    return renderStudyPreview(ui.study, study, d, studyMasks(ui, d.job_id));
  }

  // Screen 7: Still transcribing / failed / no transcript yet
  if (!d.has_raw_transcript) {
    const isFailed = snapshot.queue.status === "failed" && snapshot.queue.paused_job_id === d.job_id;
    let statusLine = "No transcript yet. Transcribe it on this PC to read and quote it.";
    if (isFailed) {
      statusLine = failedTranscription(snapshot).reason;
    } else if (summary?.transcribing) {
      const pct = summary.chunks_total > 0 ? Math.round((summary.chunks_done / summary.chunks_total) * 100) : 0;
      const mins =
        snapshot.queue.active_job_id === d.job_id && snapshot.queue.done_chunks > 0
          ? snapshot.queue.estimated_minutes_left
          : null;
      statusLine =
        mins != null && mins > 0
          ? `Transcribing, ${pct}%, about ${mins} minute${mins === 1 ? "" : "s"} left. The text appears here when it is ready.`
          : `Transcribing, ${pct}%. The text appears here when it is ready.`;
    } else if (summary?.paused) {
      const pct = summary.chunks_total > 0 ? Math.round((summary.chunks_done / summary.chunks_total) * 100) : 0;
      statusLine = `Paused at ${pct}%. Resume transcription to finish the text.`;
    } else if (summary?.queued) {
      statusLine = "Waiting to transcribe. The text appears here when it is ready.";
    }

    const waitAction = d.has_audio
      ? `<div class="rev-wait-actions">
          <button class="btn" data-action="play-start">${icon("play")}<span>Listen while you wait</span></button>
        </div>`
      : "";

    return `<div class="rev-page">
      <h1 class="rev-display">${escapeHtml(jobDisplayName(d))}</h1>
      <p class="rev-subtitle">${escapeHtml(statusLine)}</p>
      ${waitAction}
      ${ui.isPractice ? "" : renderWaitingMarks(ui.studyData ?? null, d)}
    </div>`;
  }

  const visibleTurns =
    ui.showMarkedOnly && d.marks.length > 0
      ? d.turns.filter((turn) =>
          d.marks.some(
            (m) =>
              turn.end_ms >= Math.max(0, m.offset_ms - MARK_WINDOW_MS) &&
              turn.start_ms <= m.offset_ms + MARK_WINDOW_MS,
          ),
        )
      : d.turns;

  const filterNote =
    ui.showMarkedOnly && d.marks.length > 0
      ? `<div class="rev-filter-note">Showing marked moments only. <button class="btn-link" data-action="toggle-marked-only">Show full transcript</button></div>`
      : "";

  const turnHtml = (turn: TurnDto): string => renderTurn(turn, d, ui);
  if (ui.study && study) {
    const turn = d.turns.find((t) => t.index === ui.selectedTurnIndex) ?? d.turns[0] ?? null;
    return `${renderStudyList(ui.study, study, d, turn, turn ? turnHtml(turn) : "", {
      secondListenOpen: Boolean(
        turn &&
          !noPassageInHand(d, turn.index, ui) &&
          openPairs(d, passageInHand(d, turn.index, ui.selectedWordRange)!).length > 0,
      ),
      fixing: ui.fixTurnIndex != null,
      hinted: Boolean(ui.hint),
      selectedWordRange: ui.selectedWordRange,
    })}`;
  }

  const missingAudioBanner = !d.has_audio
    ? `<div class="rev-state-card" role="alert">
        <h2>Sound file missing</h2>
        <p>Quotes cannot be replayed or fixed until the sound file is found.</p>
        ${ui.audioLengthWarning ? `<p class="km-why is-unclear">${icon("triangle-alert")}<span>${escapeHtml(ui.audioLengthWarning)}</span></p>` : ""}
        <div class="rev-state-actions">
          <button class="btn btn-primary" data-action="find-audio">Find sound file</button>
        </div>
      </div>`
    : ui.audioLengthWarning
      ? `<div class="rev-state-card" role="status">
          <p class="km-why is-unclear">${icon("triangle-alert")}<span>${escapeHtml(ui.audioLengthWarning)}</span></p>
        </div>`
      : "";

  const needed = (d.queue ?? []).filter((q) => q.kind !== "spot");
  const spots = (d.queue ?? []).filter((q) => q.kind === "spot");
  const queueHtml =
    needed.length === 0
      ? renderFinishCard(snapshot, ui, d, spots)
      : spots.length > 0
        ? `<p class="rev-spots">Then ${pluralize(spots.length, "hard-to-hear spot")}, if you have time</p>`
        : "";
  const turnsHtml =
    visibleTurns.length === 0
      ? `<div class="empty-state"><b>No passages match</b>${
          ui.showMarkedOnly
            ? "No passages overlap the marked moments. Show the full transcript to read everything."
            : "This transcript has no words yet."
        }</div>`
      : visibleTurns
          .map(turnHtml)
          .join("");

  const practiceBanner = ui.isPractice
    ? `<div class="glass notice practice-notice" role="status">
        <div class="notice-title">${icon("circle-help")}Practice interview</div>
        <p class="notice-copy">Two minutes, only for practice. It never enters your table. Tab plays the next one, Enter when it sounds right, Q to quote it.</p>
      </div>`
    : "";
  const quoteTip =
    ui.selectedTurnIndex === null && isTipVisible(snapshot.settings, TIP_IDS.reviewQuote)
      ? `<p class="tip-pill" style="margin-bottom:18px">${icon("quote")}<span>Select a passage to hear it or quote it.</span></p>`
      : "";

  return `<div class="rev-page">
    ${practiceBanner}
    <h1 class="rev-display">${escapeHtml(jobDisplayName(d))}</h1>
    <p class="rev-subtitle">${escapeHtml(detailSubtitle(d, summary))}</p>
    ${missingAudioBanner}
    ${queueHtml}
    ${quoteTip}
    ${filterNote}
    ${turnsHtml}
  </div>`;
}

function fixLine(fx: FixDto): string {
  const was = `\u201c${escapeHtml(fx.was_text)}\u201d`;
  const now = `\u201c${escapeHtml(fx.now_text)}\u201d`;
  if (fx.by_talaris) return `Talaris heard ${was} and changed it to ${now} from My words.`;
  return `Talaris heard ${was}. You ${fx.picked ? "picked" : "typed"} ${now}.`;
}

function renderFinishCard(
  snapshot: AppSnapshotDto,
  ui: ReviewUiState,
  d: JobDetailDto,
  spots: NonNullable<JobDetailDto["queue"]>,
): string {
  const quotes = d.highlights.filter((h) => h.checked);
  // Each word once, however many quotes or fixes reach it.
  const quoted = (d.words ?? []).filter((w) => quotes.some((h) => w.index >= h.first && w.index <= h.last));
  const unclear = quoted.filter((w) => w.text.includes("[unclear]")).length;
  const fixed = quoted.filter((w) => w.fixed && !w.swapped_by_talaris && !w.text.includes("[unclear]")).length;

  const heading =
    quotes.length === 0
      ? "Nothing left to check"
      : quotes.length === 1
        ? "The quote from this interview is ready"
        : `All ${quotes.length} quotes from this interview are ready`;
  const line =
    quotes.length === 0
      ? "Quote a line with Q when you find one."
      : [
          quotes.every((h) => isHeard(d, h.first, h.last))
            ? `You heard ${quotes.length === 1 ? "it" : "each one"} to the end.`
            : "",
          fixed ? `You corrected ${pluralize(fixed, "word")}.` : "",
          unclear ? `${pluralize(unclear, "word")} ${unclear === 1 ? "stays" : "stay"} as [unclear].` : "",
        ]
          .filter(Boolean)
          .join(" ");
  const spotsLine = spots.length
    ? `<p>${pluralize(spots.length, "hard-to-hear spot")} left, ${queueTimeText(spots, snapshot.passage_extra_ms)}. ${spots.length === 1 ? "It matters" : "They matter"} only if you quote ${spots.length === 1 ? "it" : "them"}.</p>`
    : "";

  // Jobs come newest first, so the last one with work is the one that has waited longest.
  const next = snapshot.jobs.filter((j) => j.job_id !== d.job_id && (j.to_check ?? 0) > 0).pop();
  const primary =
    quotes.length === 0 || ui.isPractice
      ? ""
      : next
        ? `<button class="btn btn-primary" data-action="continue-job" data-job-id="${escapeHtml(next.job_id)}">Next interview</button>`
        : canOpenThemeTable(snapshot, d)
          ? `<button class="btn btn-primary" data-action="open-theme-table">Open theme table</button>`
          : "";
  const spotsButton =
    spots.length && !ui.checkingSpots
      ? `<button class="btn" data-action="check-spots">Check ${spots.length === 1 ? "it" : "them"} too<kbd>Tab</kbd></button>`
      : "";
  const noteButton =
    quotes.length && !ui.isPractice
      ? `<button class="btn btn-quiet" data-action="open-chapter-note">Note for Chapter 3</button>`
      : "";
  const buttons = primary + spotsButton + noteButton;
  const actions = buttons ? `<div class="rev-done-actions">${buttons}</div>` : "";

  return `<section class="rev-done${quotes.length ? " is-ready" : ""}" aria-label="Finished">
    ${icon(quotes.length ? "circle-check" : "quote")}
    <div><h2>${heading}</h2><p>${line}</p>${spotsLine}${actions}</div>
  </section>`;
}

function renderPlayer(ui: ReviewUiState): string {
  const d = ui.detail;
  if (ui.view !== "detail" || !d) return "";
  const duration = Math.max(1, d.duration_ms);
  const progressPct = Math.max(0, Math.min(100, (ui.activePlayMs / duration) * 100));

  const pinsHtml = d.has_raw_transcript
    ? layoutPins(d)
        .map((pin) => {
          const isActive = ui.selectedTurnIndex === pin.turnIndex;
          const pinClass = pin.locked
            ? "is-locked"
            : pin.source === "marked"
              ? "is-marked"
              : "is-unclear";
          const pinIcon = pin.locked ? "check" : pin.source === "marked" ? "bookmark" : "audio-lines";
          return `<button class="pin rev-pin ${pinClass}${isActive ? " is-active" : ""}" data-action="jump-pin" data-turn-index="${pin.turnIndex}" data-offset-ms="${pin.timeMs}" style="left:${pin.displayLeftPct.toFixed(2)}%" aria-label="${escapeHtml(`${pin.label}, ${formatClock(pin.timeMs)}`)}" title="${escapeHtml(`${pin.label}, ${formatClock(pin.timeMs)}`)}"${d.has_audio ? "" : " disabled"}>${icon(pinIcon)}</button>`;
        })
        .join("")
    : "";

  return `<div class="glass player rev-player" role="group" aria-label="Player">
    <button class="play" data-action="player-toggle" aria-label="${ui.isListening ? "Pause" : "Play"}" title="${ui.isListening ? "Pause" : "Play"}"${d.has_audio ? "" : " disabled"}>${icon(ui.isListening ? "pause" : "play")}</button>
    <div class="track rev-track">
      <button class="rev-seek" data-action="player-seek" aria-label="Interview timeline, click to jump"${d.has_audio ? "" : " disabled"}>
        ${voiceRibbonSvg(d.job_id, 110, "ribbon")}
      </button>
      ${pinsHtml}
      <i class="playhead rev-playhead" style="left:${progressPct.toFixed(2)}%"></i>
    </div>
    <time class="mono">${formatClock(ui.activePlayMs)} / ${formatClock(d.duration_ms)}</time>
  </div>`;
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
        ? `<p class="section-label">Rename interview</p>
      <div class="rev-menu-field">
        <input id="rev-rename-input" type="text" value="${escapeHtml(currentName)}" maxlength="80" aria-label="Interview name" />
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
    ${ui.toast.second ? `<button class="btn btn-sm" data-action="${escapeHtml(ui.toast.second.actionId)}">${escapeHtml(ui.toast.second.label)}</button>` : ""}
    ${ui.toast.actionLabel && ui.toast.actionId ? `<button class="btn btn-sm" data-action="${escapeHtml(ui.toast.actionId)}">${escapeHtml(ui.toast.actionLabel)}</button>` : ""}
  </div>`;
}

function renderErrorBanner(ui: ReviewUiState): string {
  if (!ui.errorMessage) return "";
  return `<div class="rev-error-wrap">
    <div class="banner banner-danger" role="alert">
      <span class="banner-title">Something went wrong</span>
      <span>${escapeHtml(ui.errorMessage)}</span>
    </div>
  </div>`;
}

export function renderGuideSheet(snapshot: AppSnapshotDto, ui: ReviewUiState): string {
  const guide = guideFor(snapshot, ui);
  const at = Math.min(Math.max(0, ui.guide?.step ?? 0), guide.steps.length - 1);
  const shown = guide.steps[at];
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
      ? "Record an interview"
      : ui.view === "list"
        ? "Open an interview"
        : "Back to interviews";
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
      <p class="section-label">Study cues</p>
      <p class="study-note">Open an interview, choose Study cues, play a passage to the end and choose Sounds right. If it is not a quote yet, press Q. Then add it as Revisit or Exam hint. Preview before you copy.</p>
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

  let body = "";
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

export function renderReviewHtml(
  snapshot: AppSnapshotDto,
  ui: ReviewUiState,
  logos: ReviewLogos = DEFAULT_LOGOS,
): string {
  const gate = renderGate(snapshot.protection, ui.protection ?? createProtectionUi());
  if (gate !== null) {
    return `<div class="rev-scroll">
      ${renderErrorBanner(ui)}
      <div class="rev-gate">${gate}</div>
    </div>
    ${renderToast(ui)}`;
  }

  const scrollClasses = ["rev-scroll"];
  if (ui.isListening) scrollClasses.push("is-listening");
  if (ui.guideHint) scrollClasses.push("has-guide-hint");

  const pageBody =
    ui.view === "list"
      ? renderListPage(snapshot)
      : ui.view === "themes"
        ? renderThemeTablePage(snapshot, ui.themeTable ?? createInitialThemeTableUiState())
        : renderDetailPage(snapshot, ui);

  return `<div class="${scrollClasses.join(" ")}">
      ${renderErrorBanner(ui)}
      ${pageBody}
    </div>
    ${renderTopBar(snapshot, ui, logos)}
    ${renderPlayer(ui)}
    ${renderToast(ui)}
    ${renderMatchAside(snapshot, ui)}
    ${renderProofPackSheet(ui)}
    ${renderChapterNoteSheet(ui)}
    ${renderCopySheet(ui)}
    ${ui.aiOpen && ui.view === "detail" && ui.detail && ui.ask.jobId === ui.detail.job_id ? renderAskSheet(ui.ask, ui.detail) : ""}
    ${renderHelpSheet(snapshot, ui)}
    ${renderMenu(snapshot, ui)}
    ${renderDeleteDialog(ui)}`;
}
