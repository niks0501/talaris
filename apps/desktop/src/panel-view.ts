import { actionFor, detailsButton } from "./details.ts";
import { plain } from "./plain.ts";
import { markRow } from "./ask-ai.ts";
import { formatClock } from "./api.ts";
import { listenRow } from "./check-quotes.ts";
import { filterJobsByFolder, renderFolderSelect } from "./folders.ts";
import { renderPanelFolderModal } from "./panel-folders.ts";
import { icon } from "./icons.ts";
import {
  renderPanelSearchResultsHtml,
  renderSearchBarHtml,
} from "./library-search.ts";
import { TIP_IDS, isTipVisible } from "./practice.ts";
import { multiImportLabels, multiImportRowSub, totalVoiceNotesDurationMs } from "./voice-notes.ts";
import {
  createProtectionUi,
  renderGate,
  needsRecoveryReminder,
  renderRecoveryReminder,
} from "./protection-view.ts";
import {
  type AppSnapshotDto,
  type ExportFormat,
  type JobDetailDto,
  type JobSummaryDto,
} from "./types.ts";
import {
  type PanelLogos,
  DEFAULT_LOGOS,
  PANEL_CLOSE_LABEL,
  PANEL_CLOSE_RECORDING_LABEL,
  PANEL_DRAG_LABEL,
  type PanelTab,
  type PanelSubpage,
  type PanelUiState,
  jobDisplayName,
  parseStoppedPart,
  problemAdvice,
  microphoneBlocked,
  problemHeading,
  EXPORT_FORMATS,
  LANGUAGE_OPTIONS,
  escapeHtml,
  pluralize,
  formatExportButtonLabel,
  currentPanelView,
} from "./panel-common.ts";
import {
  needsSpeechFilesStep,
  renderSpeechFilesPage,
  renderSpeechFilesActions,
  isFirstRun,
  renderPanelControls,
  renderSheetHead,
  renderMicTestButton,
  renderMicTestMeter,
  renderOtherMicrophones,
  renderListeningPage,
  renderMyWordsPage,
  renderNoSpeechFile,
  renderSettingsPage,
  renderModelsPage,
  renderHelpPage,
  renderStoragePage,
  renderRecoveryKeyPage,
} from "./panel-settings.ts";

export {
  type PanelLogos,
  type PanelTab,
  type PanelSubpage,
  type PanelMenuKind,
  type PanelToast,
  type PanelUiState,
  jobDisplayName,
  parseStoppedPart,
  EXPORT_FORMATS,
  escapeHtml,
  pluralize,
  formatExportButtonLabel,
  currentPanelView,
} from "./panel-common.ts";
export {
  sameControl,
  needsSpeechFilesStep,
  revealSpeechFileError,
  importedMessage,
  renderPanelControls,
} from "./panel-settings.ts";

export function voiceRibbonSvg(seed: string, barCount = 16, className = "ribbon"): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const paths = ["", "", ""];
  for (let i = 0; i < barCount; i++) {
    const t = Math.abs(Math.sin((i + 1) * 1.7 + hash) * Math.cos((i + 1) * 0.43 + hash * 0.1));
    const half = 3 + t * 17;
    const speaker = (Math.abs(hash + i * 3) % 10) < 2 ? 0 : (Math.abs(hash + i) % 2) + 1;
    paths[speaker] += `M${i * 5 + 2} ${(22 - half).toFixed(1)}v${(2 * half).toFixed(1)}`;
  }
  return `<svg class="${className}" viewBox="0 0 ${barCount * 5} 44" preserveAspectRatio="none" aria-hidden="true">${paths
    .map((d, idx) => `<path class="voice-${idx}" d="${d}"/>`)
    .join("")}</svg>`;
}

export function progressRingSvg(percent: number): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const circumference = 59.7;
  const offset = (circumference * (1 - clamped / 100)).toFixed(2);
  return `<svg class="ring" viewBox="0 0 24 24" role="img" aria-label="${clamped} percent"><circle cx="12" cy="12" r="9.5"/><circle cx="12" cy="12" r="9.5" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"/></svg>`;
}

function activeJobPercent(snapshot: AppSnapshotDto): number {
  const q = snapshot.queue;
  if (q.total_chunks <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((q.done_chunks / q.total_chunks) * 100)));
}

function activeJobSummary(snapshot: AppSnapshotDto): JobSummaryDto | null {
  const q = snapshot.queue;
  if (q.active_job_id) {
    return snapshot.jobs.find((j) => j.job_id === q.active_job_id) ?? null;
  }
  if (q.paused_job_id) {
    return snapshot.jobs.find((j) => j.job_id === q.paused_job_id) ?? null;
  }
  return snapshot.jobs.find((j) => j.transcribing || j.paused || j.queued) ?? null;
}

function formatMinutesLeft(minutes: number | null | undefined): string | null {
  if (minutes == null || minutes <= 0) return null;
  return `about ${minutes} minute${minutes === 1 ? "" : "s"} left`;
}

function jobStatusText(job: JobSummaryDto, snapshot?: AppSnapshotDto): string {
  if (job.unreadable) return job.unreadable.plain;
  const q = snapshot?.queue;
  if (q && q.status === "failed" && q.paused_job_id === job.job_id) {
    return "Stopped. The recording is safe";
  }
  if (job.transcribing) {
    const pct = job.chunks_total > 0 ? Math.round((job.chunks_done / job.chunks_total) * 100) : 0;
    const eta =
      q && q.active_job_id === job.job_id && q.done_chunks > 0
        ? formatMinutesLeft(q.estimated_minutes_left)
        : null;
    return eta ? `Transcribing · ${pct}% · ${eta}` : `Transcribing · ${pct}%`;
  }
  if (job.paused) return "Paused";
  if (job.queued) return "Waiting to transcribe";
  if (job.has_raw_transcript) {
    if (job.checked_highlight_count > 0) {
      return `Ready, ${pluralize(job.checked_highlight_count, "quote")}`;
    }
    return "Ready";
  }
  if (job.recording_status === "recovered") return "Recovered";
  if (job.recording_status === "finished") return "Saved";
  return formatClock(job.duration_ms);
}

/** Why a transcription stopped, and the one step that moves it on. */
export function failedTranscription(snapshot: AppSnapshotDto) {
  const q = snapshot.queue;
  const reason = q.last_error_message?.plain ?? "";
  const goOn = { action: "queue-resume", label: "Go on" };
  const fastAdded = /free memory for more accurate/i.test(reason) && snapshot.fast_file_added;
  if (!fastAdded && !/speech (model|file) is missing/i.test(reason)) {
    return { heading: problemHeading(reason), reason, next: goOn };
  }
  if (fastAdded || snapshot.selected_speech_ready) {
    return {
      heading: "Ready to go on",
      reason: "The speech file is ready. The recording is safe. Go on to finish turning it into text.",
      next: goOn,
    };
  }
  const next = reason.includes("under Speech model")
    ? { action: "go-models", label: "Speech model" }
    : { action: "go-speech-files", label: "Speech files" };
  return { heading: problemHeading(reason), reason, next };
}

function renderActiveQueueRow(snapshot: AppSnapshotDto): string {
  const q = snapshot.queue;
  const active = activeJobSummary(snapshot);
  const title = active ? jobDisplayName(active) : (q.active_interview_id ?? "Recording");
  const pct = activeJobPercent(snapshot);
  const isFailed = q.status === "failed";
  const isPaused = q.status === "paused" || (!active?.transcribing && Boolean(active?.paused));
  const isQueued = q.status === "queued";
  const eta = !isPaused && !isQueued && !isFailed && q.done_chunks > 0 ? formatMinutesLeft(q.estimated_minutes_left) : null;
  const failed = isFailed ? failedTranscription(snapshot) : null;
  const statusLine = failed
    ? failed.reason
    : isPaused
      ? `Paused · ${pct}%`
      : isQueued
        ? "Waiting to transcribe"
        : eta
          ? `Turning into text, ${eta}`
          : `Transcribing · ${pct}%`;

  if (failed) {
    return `<div class="row">
      <span class="danger-icon">${icon("triangle-alert")}</span>
      <div class="grow">
        <span class="row-title is-name">${escapeHtml(title)}</span>
        <span class="row-sub">${escapeHtml(statusLine)}</span>
      </div>
      <button class="btn btn-sm" data-action="${failed.next.action}">${failed.next.label}</button>
    </div>`;
  }

  return `<div class="row">
    ${progressRingSvg(pct)}
    <div class="grow">
      <span class="row-title is-name">${escapeHtml(title)}</span>
      <span class="row-sub mono">${escapeHtml(statusLine)}</span>
    </div>
    <button class="round round-sm" data-action="${isPaused ? "queue-resume" : "queue-pause"}" aria-label="${isPaused ? "Resume transcription" : "Pause transcription"}" title="${isPaused ? "Resume transcription" : "Pause transcription"}">${icon(isPaused ? "play" : "pause")}</button>
    <button class="round round-sm" data-action="menu-job" aria-label="Transcription options" title="Transcription options">${icon("ellipsis")}</button>
  </div>`;
}

function renderSplitExportButton(format: ExportFormat): string {
  return `<div class="split sheet-split">
    <button class="btn btn-primary" data-action="export-primary">${escapeHtml(formatExportButtonLabel(format))}</button>
    <button class="btn btn-primary" data-action="menu-fmt" aria-label="Other formats" title="Other formats">${icon("chevron-down")}</button>
  </div>`;
}

function renderRecordPage(snapshot: AppSnapshotDto, ui: PanelUiState, logos: PanelLogos): string {
  if (isFirstRun(snapshot, ui)) {
    if (snapshot.settings.mic_setup_done && needsSpeechFilesStep(snapshot)) {
      return renderSpeechFilesPage(snapshot, ui, true);
    }
    if (snapshot.settings.mic_setup_done && snapshot.bundled_both_ready && !snapshot.settings.listening_setup_done) {
      return renderListeningPage(snapshot, true);
    }
    if (
      snapshot.settings.mic_setup_done &&
      (!snapshot.bundled_both_ready || snapshot.settings.listening_setup_done) &&
      !snapshot.settings.my_words_setup_done
    ) {
      return renderMyWordsPage(snapshot, ui, true);
    }
    const hasModel = Boolean(snapshot.selected_speech_ready);
    const micState = ui.micTestState ?? (ui.micTested ? "heard" : "idle");

    const levelPlate = ui.micTestRunning
      ? `<div class="plate plate-stack mic-level">
        <div class="row">
          <div class="grow"><span class="row-title">Microphone level</span>${renderMicTestMeter(ui)}</div>
          ${renderMicTestButton(ui, 'data-action="first-run-mic"', "btn btn-sm")}
        </div>
      </div>`
      : "";

    if (micState === "heard") {
      return `<div class="welcome-hero">
        <div class="welcome-big-mic row-icon-ok">${icon("circle-check")}</div>
        <h1>Talaris hears you</h1>
        <p aria-live="polite">This microphone is ready to record.</p>
      </div>
      ${levelPlate}
      <div class="welcome-actions">
        <button class="btn btn-primary" data-action="finish-first-run">${needsSpeechFilesStep(snapshot) || (snapshot.bundled_both_ready && !snapshot.settings.listening_setup_done) ? "Go on" : "Done"}</button>
        <button class="btn btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Try a practice interview</span></button>
      </div>`;
    }

    if (micState === "silent" || micState === "failed") {
      const failure = micState === "failed" ? (ui.micTestMessage?.plain ?? "") : "";
      const advice = failure
        ? problemAdvice(failure)
        : `${ui.micTestRunning ? "Still listening. " : ""}Try another microphone, or check that this one is not muted.`;
      return `<div class="welcome-hero">
        <div class="welcome-big-mic is-warn">${icon("triangle-alert")}</div>
        <h1>${escapeHtml(failure ? problemHeading(failure) : "No sound yet")}</h1>
        <p aria-live="polite">${escapeHtml(advice)}</p>
      </div>
      ${levelPlate}
      ${renderOtherMicrophones(snapshot, ui)}
      <div class="welcome-actions">
        ${ui.micTestRunning ? "" : `<button class="btn btn-primary" data-action="first-run-mic">Test again</button>`}
        ${
          microphoneBlocked(failure)
            ? `<button class="btn btn-quiet" data-action="open-microphone-settings">Open microphone settings</button>`
            : `<button class="btn btn-quiet" data-action="open-sound-settings">Open Windows sound settings</button>`
        }
        ${micState === "failed" ? detailsButton("check microphone", ui.micTestMessage) : ""}
        <button class="btn btn-quiet" data-action="skip-first-run">Skip for now</button>
      </div>`;
    }

    const micSub = ui.micTestMessage?.plain ?? "Runs until you stop it, not kept";
    const speechSub = hasModel
      ? "Ready to use"
      : snapshot.speech_files_checking
        ? "Checking the speech files"
        : "Add it after the microphone check";
    const showMicTip = micState === "idle" && isTipVisible(snapshot.settings, TIP_IDS.setupMic);

    return `<div class="welcome-hero welcome-setup-hero">
      <div class="welcome-head">
        <img class="welcome-logo welcome-logo-light" src="${escapeHtml(logos.light)}" alt="Talaris" />
        <img class="welcome-logo welcome-logo-dark" src="${escapeHtml(logos.dark)}" alt="Talaris" />
        <h1>Welcome to Talaris</h1>
      </div>
      <p>One check, then you can record. Ask people before you record them.</p>
    </div>
    <div class="plate plate-stack welcome-setup">
      <div class="row">
        <span class="${hasModel ? "row-icon-ok" : ""}">${icon(hasModel ? "circle-check" : "circle-dashed")}</span>
        <div class="grow">
          <span class="row-title">Speech to text</span>
          <span class="row-sub">${escapeHtml(speechSub)}</span>
        </div>
      </div>
      <div class="row">
        <span class="${micState === "listening" ? "row-icon-warn" : ""}">${icon("mic")}</span>
        <div class="grow">
          <span class="row-title">Microphone</span>
          <span class="row-sub">${escapeHtml(micSub)}</span>
          ${renderMicTestMeter(ui)}
        </div>
        ${renderMicTestButton(ui, 'data-action="first-run-mic"', "btn btn-sm btn-primary")}
      </div>
    </div>
    ${showMicTip ? `<div class="welcome-center welcome-tip"><p class="tip-pill">${icon("mic")}<span>Press Test and say a few words.</span></p></div>` : ""}
    <div class="welcome-center welcome-links">
      <button class="btn btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Try a practice interview</span></button>
      <button class="btn btn-quiet" data-action="skip-first-run">Skip for now</button>
    </div>`;
  }

  return `<div class="record-hero">
    <button class="record" data-action="start-record" aria-label="Start recording"${ui.recordTransitionInFlight ? " disabled" : ""}><i></i></button>
    <h1>${ui.recordTransitionInFlight ? "Starting" : "Start recording"}</h1>
    <p>${ui.recordTransitionInFlight ? "Opening the microphone" : "The microphone is off. Ask before you record."}</p>
    <button class="btn" data-action="import-audio">${icon("import")}Import audio</button>
  </div>
  ${renderNoSpeechFile(snapshot)}`;
}

export function renderPanelListRowsHtml(snapshot: AppSnapshotDto, folderFilter = "all"): string {
  const q = snapshot.queue;
  const showActive = q.status === "running" || q.status === "paused" || q.status === "queued" || q.status === "failed";
  const activeId = activeJobSummary(snapshot)?.job_id ?? null;
  const folders = snapshot.folders ?? [];
  const activeFilter =
    folderFilter === "all" || folderFilter === "none" || folders.some((f) => f.id === folderFilter)
      ? folderFilter
      : "all";
  const nonActiveJobs = snapshot.jobs.filter((j) => !(showActive && j.job_id === activeId));
  const otherJobs = folders.length > 0 ? filterJobsByFolder(nonActiveJobs, activeFilter) : nonActiveJobs;

  let rows = "";
  if (showActive && activeFilter === "all") rows += renderActiveQueueRow(snapshot);
  if (otherJobs.length === 0 && !(showActive && activeFilter === "all")) {
    rows =
      nonActiveJobs.length === 0 && !showActive
        ? `<div class="empty-state"><b>No recordings yet</b>Record one, bring in audio, or practise.
      <div class="welcome-actions" style="margin-top:12px">
        <button class="btn btn-sm" data-action="import-audio">${icon("import")}<span>Bring in audio</span></button>
        <button class="btn btn-sm btn-quiet" data-action="open-practice">${icon("circle-help")}<span>Practice first</span></button>
      </div>
    </div>`
        : `<div class="empty-state"><b>No recordings in this folder</b>Choose another folder or assign a recording here.</div>`;
  } else {
    rows += otherJobs
      .map(
        (job) => `<button class="row" data-action="open-job" data-job-id="${escapeHtml(job.job_id)}">
          ${voiceRibbonSvg(job.job_id, 12, "ribbon row-ribbon")}
          <div class="grow">
            <span class="row-title is-name">${escapeHtml(jobDisplayName(job))}</span>
            <span class="row-sub">${escapeHtml(jobStatusText(job, snapshot))}</span>
            ${markRow(job.ask, "row-sub")}
          </div>
          <span class="row-chevron">${icon("chevron-right")}</span>
        </button>`,
      )
      .join("");
  }
  return rows;
}

function renderListPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const folders = snapshot.folders ?? [];
  const rawFilter = ui.folderFilter ?? "all";
  const activeFilter =
    rawFilter === "all" || rawFilter === "none" || folders.some((f) => f.id === rawFilter)
      ? rawFilter
      : "all";
  const newFolderBtn = `<button type="button" class="round round-sm" data-action="panel-new-folder" aria-label="New folder" title="New folder">${icon("plus")}</button>`;
  const filterBar =
    folders.length > 0
      ? `<div class="panel-folder-filter">${renderFolderSelect(folders, activeFilter, {
          id: "panel-folder-filter",
          field: "panel-folder-filter",
          ariaLabel: "Filter by folder",
          includeAll: true,
        })}</div>`
      : "";
  const search = ui.search;
  const showSearch = Boolean(search && (snapshot.jobs.length > 0 || search.query.trim()));
  const searchBar = showSearch && search
    ? renderSearchBarHtml({
        inputId: "panel-lib-search",
        countId: "panel-lib-count",
        clearAttr: 'data-action="panel-search-clear"',
        scopeAttr: 'data-action="panel-search-scope"',
        search,
        placeholder: "Search recordings",
        compact: true,
      })
    : "";
  const results =
    search?.query.trim() && search.results
      ? renderPanelSearchResultsHtml(search.results, search.query, 'data-action="panel-open-search-hit"')
      : renderPanelListRowsHtml(snapshot, activeFilter);

  return `${renderSheetHead("Recordings", undefined, false, newFolderBtn)}${filterBar}${searchBar}<div id="panel-lib-results" class="plate plate-stack">${results}</div>`;
}

const LISTEN_ICONS = {
  done: ["circle-check", "row-icon-ok"],
  listening: ["audio-lines", ""],
  waiting: ["pause", "row-icon-warn"],
} as const;

export function renderListenRows(detail: JobDetailDto | null): string {
  const row = (state: keyof typeof LISTEN_ICONS, text: string) => {
    const [name, tone] = LISTEN_ICONS[state];
    return `<div class="row"><span class="${tone}">${icon(name)}</span><div class="grow"><span class="row-title">${escapeHtml(text)}</span></div></div>`;
  };
  const second = detail ? listenRow(detail) : null;
  return `<div class="plate plate-stack listen-rows">${row("done", "Text is ready")}${second ? row(second.state, second.text) : ""}</div>`;
}

function renderItemPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const job = snapshot.jobs.find((j) => j.job_id === ui.selectedJobId);
  if (!job) return renderListPage(snapshot, ui);
  const folders = snapshot.folders ?? [];
  const folderRow =
    folders.length > 0
      ? `<div class="plate plate-stack"><div class="panel-folder-row"><span class="panel-folder-label">Folder</span>${renderFolderSelect(
          folders,
          job.folder_id ?? "",
          {
            id: "panel-item-folder",
            field: "panel-item-folder",
            jobId: job.job_id,
            ariaLabel: `Folder for ${jobDisplayName(job)}`,
          },
        )}</div></div>`
      : "";
  const lastFmt = job.last_export_format ?? snapshot.settings.last_export_format;
  const ready = job.has_raw_transcript;
  const isRenaming = ui.panelRenamingJobId === job.job_id;
  const renameButton = isRenaming
    ? ""
    : `<button type="button" class="round round-sm" data-action="panel-rename-start" aria-label="Rename recording" title="Rename recording">${icon("pencil")}</button>`;
  const renameBar = isRenaming
    ? `<div class="panel-rename-bar" role="group" aria-label="Rename recording">
        <input id="panel-rename-input" data-field="panel-rename" type="text" maxlength="80" value="${escapeHtml(ui.panelRenameDraft ?? jobDisplayName(job))}" aria-label="Recording name" />
        <div class="actions">
          <button type="button" class="btn btn-sm btn-primary" data-action="panel-rename-save"${(ui.panelRenameDraft ?? "").trim() ? "" : " disabled"}>Save</button>
          <button type="button" class="btn btn-sm btn-quiet" data-action="panel-rename-cancel">Cancel</button>
        </div>
      </div>`
    : "";

  return `${renderSheetHead(jobDisplayName(job), "back", true, renameButton)}
    ${renameBar}
    <div class="sheet-ribbon">${voiceRibbonSvg(job.job_id, 48, "ribbon")}</div>
    ${ready ? renderSplitExportButton(lastFmt) : ""}
    ${
      ready
        ? `<div class="tiles sheet-tiles">
            <button class="tile" data-action="go-quotes">${icon("quote")}Copy a quote</button>
            <button class="tile" data-action="copy-all">${icon("copy")}Copy all text</button>
            <button class="tile" data-action="go-ai">${icon("message-square-text")}Ask AI</button>
          </div>`
        : job.has_audio && !job.queued && !job.transcribing && !job.paused
          ? `<div class="sheet-split"><button class="btn btn-primary" style="width:100%" data-action="enqueue-job" data-job-id="${escapeHtml(job.job_id)}">Transcribe audio</button></div>`
          : job.transcribing || job.paused || job.queued
            ? `<div class="plate plate-stack">${renderActiveQueueRow(snapshot)}</div>`
            : ""
    }
    ${ready ? renderListenRows(ui.selectedDetail?.job_id === job.job_id ? ui.selectedDetail : null) : ""}
    ${folderRow}
    <div class="plate plate-stack">
      <button class="row" data-action="open-review" data-job-id="${escapeHtml(job.job_id)}">
        ${icon("app-window")}
        <div class="grow">
          <span class="row-title">Open in Review</span>
          <span class="row-sub">Listen, fix speakers, choose quotes</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>`;
}

function renderQuotesPage(ui: PanelUiState): string {
  const checked = ui.selectedDetail?.highlights.filter((h) => h.checked) ?? [];
  const copyFailPlate = ui.copyFailedMessage
    ? `<div class="plate plate-stack">
        <div class="warning">
          ${icon("triangle-alert")}
          <div class="grow">
            <span class="row-title">Windows did not accept the copy</span>
            <span class="row-sub">${escapeHtml(ui.copyFailedMessage.plain)}</span>
            <div class="actions notice-actions">
              <button class="btn btn-sm btn-primary" data-action="retry-copy">Try again</button>
              ${detailsButton("copy text", ui.copyFailedMessage)}
            </div>
          </div>
        </div>
        <div class="panel-textarea-wrap">
          <textarea id="copy-fallback-text" readonly rows="4" aria-label="Text kept visible after copy failure">${escapeHtml(ui.copyFailedText)}</textarea>
        </div>
      </div>`
    : "";

  const list =
    checked.length === 0
      ? `<div class="empty-state"><b>No checked quotes yet</b>Listen to one in Review, then tick it.</div>`
      : checked
          .map(
            (hl) => `<button class="row" data-action="copy-quote" data-highlight-index="${hl.index}">
              <div class="grow">
                <span class="panel-quote-text">\u201c${escapeHtml(hl.text)}\u201d</span>
                <span class="row-sub">${escapeHtml(`${hl.participant_code ?? "Speaker"} · ${hl.time_range}`)}</span>
              </div>
              <span class="row-chevron">${icon("copy")}</span>
            </button>`,
          )
          .join("");

  return `${renderSheetHead("Copy a quote", "back")}${copyFailPlate}<div class="plate plate-stack">${list}</div><p class="footnote">Speaker, time and interview are added for you.</p>`;
}

function renderVoiceNotesPage(ui: PanelUiState): string {
  const notes = ui.voiceNotes ?? [];
  const count = notes.length;
  const labels = multiImportLabels(notes);
  const totalMs = totalVoiceNotesDurationMs(notes);
  const participant = ui.voiceNotesParticipantCode?.trim() || "P01";
  const allOrdered = ui.voiceNotesOrderedByName === true;

  const badge = totalMs !== null ? `<span class="badge">${escapeHtml(formatClock(totalMs))}</span>` : "";
  const orderLine = allOrdered
    ? `<p class="voice-notes-ordered">${icon("circle-check")}In order, by the time in each file name</p>`
    : `<p class="voice-notes-ordered is-check">${icon("triangle-alert")}Check the order</p>`;

  const rows = notes
    .map((n, i) => {
      const lengthText = n.durationMs !== null ? ` · ${formatClock(n.durationMs)}` : "";
      const isParticipant = n.sender === "participant";
      const moveControls = allOrdered
        ? ""
        : `<div class="voice-note-move">
            <button class="round round-sm" data-action="voice-note-move-up" data-index="${i}" aria-label="Move note ${i + 1} up" title="Move up"${i === 0 ? " disabled" : ""}>${icon("arrow-up")}</button>
            <button class="round round-sm" data-action="voice-note-move-down" data-index="${i}" aria-label="Move note ${i + 1} down" title="Move down"${i === count - 1 ? " disabled" : ""}>${icon("arrow-down")}</button>
          </div>`;
      const senderToggle = labels.showSenders
        ? `<div class="mode-toggle" role="group" aria-label="Who sent note ${i + 1}">
          <button class="seg-btn${isParticipant ? " seg-active" : ""}" data-action="voice-note-sender" data-index="${i}" data-sender="participant" aria-pressed="${isParticipant}">${escapeHtml(participant)}</button>
          <button class="seg-btn${!isParticipant ? " seg-active" : ""}" data-action="voice-note-sender" data-index="${i}" data-sender="me" aria-pressed="${!isParticipant}">Me</button>
        </div>`
        : "";
      return `<div class="voice-note-row" data-note-index="${i}"${allOrdered ? "" : ' draggable="true" tabindex="0"'}>
        ${moveControls}
        <div class="voice-note-meta">
          <b>${escapeHtml(n.dateLabel)}</b>${escapeHtml(lengthText)}
          <small>${escapeHtml(multiImportRowSub(n, labels.showSenders))}</small>
        </div>
        ${senderToggle}
      </div>`;
    })
    .join("");

  return `<div class="sheet-head" data-panel-drag="true"><h1>${escapeHtml(labels.heading)}</h1>${badge}</div>
    ${orderLine}
    <div class="plate plate-stack">${rows}</div>
    <div class="voice-notes-name-wrap">
      <input id="voice-notes-name-input" data-field="voice-notes-name" type="text" maxlength="80" placeholder="Recording name (optional)" value="${escapeHtml(ui.voiceNotesNameDraft ?? "")}" aria-label="Recording name" />
    </div>
    <div class="voice-note-actions">
      <button class="btn btn-primary" data-action="voice-notes-make-one"${count === 0 || ui.voiceNotesBusy ? " disabled" : ""}>${escapeHtml(labels.combineLabel)}</button>
    </div>
    <div class="voice-note-separate">
      <button class="btn btn-sm btn-quiet" data-action="voice-notes-keep-separate"${count === 0 || ui.voiceNotesBusy ? " disabled" : ""}>${escapeHtml(labels.separateLabel)}</button>
    </div>`;
}

/** It can wait: not over a recording, a task in hand or the key's own page. */
function showsRecoveryReminder(snapshot: AppSnapshotDto, ui: PanelUiState): boolean {
  const view = currentPanelView(ui);
  if (snapshot.recording.active || ui.dropping || (view !== "rec" && view !== "list" && view !== "set")) return false;
  return needsRecoveryReminder(snapshot.protection, snapshot.jobs.length, snapshot.settings.recovery_reminder_dismissed);
}

/**
 * What a new snapshot does to the notices. True when it brought a failed tray
 * Start or Stop, which the caller then takes from the app.
 */
export function noticesAfter(ui: PanelUiState, next: AppSnapshotDto, wasRecording: boolean): boolean {
  if (next.recording.active && !wasRecording) {
    ui.problemMessage = null;
    ui.stoppedPart = null;
  }
  if (!next.tray_failure) return false;
  ui.stoppedPart = parseStoppedPart(next.tray_failure.plain);
  ui.problemMessage = ui.stoppedPart
    ? null
    : { heading: plain("Recording did not start"), message: next.tray_failure };
  ui.savedDismissed = true;
  return true;
}

export function activeSavedNotice(snapshot: AppSnapshotDto, ui: PanelUiState): { jobId: string; kind: "recorded" | "imported"; suggestedName: string | null } | null {
  if (ui.savedNotice) return ui.savedNotice;
  const rec = snapshot.recording;
  if (rec.saved_banner && !ui.savedDismissed && rec.saved_job_id) {
    return { jobId: rec.saved_job_id, kind: "recorded", suggestedName: null };
  }
  return null;
}

function renderSavedNameNotice(snapshot: AppSnapshotDto, ui: PanelUiState, notice: { jobId: string; kind: "recorded" | "imported"; suggestedName: string | null }): string {
  const job = snapshot.jobs.find((j) => j.job_id === notice.jobId);
  const name = job ? jobDisplayName(job) : "Recording";
  const badge = job && job.duration_ms > 0 ? `<span class="badge">${escapeHtml(formatClock(job.duration_ms))}</span>` : "";
  const verb = notice.kind === "imported" ? "Imported" : "Saved";
  const copy = snapshot.selected_speech_ready
    ? "Transcribing in the background. Name it now or later."
    : "Saved on this PC. Name it now or later.";
  const draft = ui.savedNameDraft ?? "";
  const chip = notice.suggestedName
    ? `<div class="name-chip-row"><button type="button" class="tag name-chip" data-action="saved-name-use-chip" aria-label="Use ${escapeHtml(notice.suggestedName)}">Use ${escapeHtml(notice.suggestedName)}</button></div>`
    : "";
  return `<div class="glass notice" role="status" data-glass-piece="notice-saved" data-glass-kind="notice">
    <div class="notice-title">${icon("circle-check").replace('class="icon"', 'class="icon ok-icon"')}<span class="grow">${escapeHtml(`${verb} as ${name}`)}</span>${badge}</div>
    <p class="notice-copy">${escapeHtml(copy)}</p>
    ${chip}
    <div class="saved-name-field">
      <input id="saved-name-input" data-field="saved-name" type="text" maxlength="80" placeholder="${escapeHtml(name)}" value="${escapeHtml(draft)}" aria-label="Recording name" />
    </div>
    <div class="actions notice-actions">
      <button type="button" class="btn btn-sm btn-primary" data-action="saved-name-save"${draft.trim() ? "" : " disabled"}>Save</button>
      <button type="button" class="btn btn-sm btn-quiet" data-action="saved-name-keep">Keep ${escapeHtml(name)}</button>
    </div>
  </div>`;
}

function renderNotices(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  let html = "";
  const rec = snapshot.recording;
  const problem = ui.problemMessage?.message.plain;
  const stoppedPart = ui.stoppedPart ?? null;
  const noteFailures = ui.voiceNoteFailures ?? [];
  const savedNotice = activeSavedNotice(snapshot, ui);

  if (rec.active && rec.problem) {
    const lost = rec.problem === "microphone_lost";
    const at = formatClock(rec.duration_ms);
    const heading = lost ? `The microphone stopped at ${at}` : `Saving stopped at ${at}`;
    const copy = lost
      ? "Nothing is being recorded now. Everything up to then is saved. Stop and save, then record part 2."
      : "Nothing is being recorded now. Stop to keep what was saved, then check the free space on this PC.";
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-problem" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(copy)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="stop-record">Stop and save</button>
      </div>
    </div>`;
  } else if (noteFailures[0]) {
    const first = noteFailures[0];
    const remaining = ui.voiceNotes?.length ?? 0;
    const heading = `${pluralize(noteFailures.length, "voice note")} did not open`;
    const details = detailsButton("import audio", first.message);
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-voice-note" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(first.message.plain)}</p>
      <div class="actions notice-actions">
        ${details || (remaining > 0 ? `<button class="btn btn-sm" data-action="voice-note-use-remaining">Use the other ${remaining}</button>` : "")}
        <button class="btn btn-sm btn-quiet" data-action="voice-note-leave-it">Leave it</button>
      </div>
    </div>`;
  } else if (stoppedPart) {
    const saving = stoppedPart.cause === "saving";
    const heading = `${saving ? "Saving" : "The microphone"} stopped at ${stoppedPart.stoppedAtText}`;
    const kept = saving
      ? "What was saved before then is kept. Check the free space on this PC."
      : "Everything up to then is saved.";
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-problem" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(`${kept} The rest becomes ${stoppedPart.nextName}.`)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="record-part-2" data-part-name="${escapeHtml(stoppedPart.nextName)}">Record part 2</button>
        ${saving ? "" : `<button class="btn btn-sm" data-action="change-mic">Change microphone</button>`}
      </div>
    </div>`;
  } else if (problem) {
    const named = problemHeading(problem);
    const heading = named === "Something went wrong" ? ui.problemMessage!.heading.plain : named;
    const saved = heading === "The recording was saved" || heading === "The speed changed";
    const details = detailsButton(actionFor(ui.problemMessage!.heading), ui.problemMessage!.message);
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-problem" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(problemAdvice(problem))}</p>
      <div class="actions notice-actions">
        ${
          // WHY: A notice holds two buttons, and the round record button still records.
          details || (saved ? "" : microphoneBlocked(problem)
            ? `<button class="btn btn-sm btn-primary" data-action="open-microphone-settings">Open microphone settings</button>`
            : `<button class="btn btn-sm btn-primary" data-action="start-record">Record again</button>`)
        }
        <button class="btn btn-sm" data-action="dismiss-problem">Dismiss</button>
      </div>
    </div>`;
  } else if (snapshot.recovery[0]) {
    const item = snapshot.recovery[0];
    const detail = item.error
      ? `${item.interview_id} could not be recovered completely.`
      : `${formatClock(item.duration_ms ?? 0)} of ${item.interview_id} is safe on this PC.`;
    html += `<div class="glass notice" role="status" data-glass-piece="notice-recovery" data-glass-kind="notice">
      <div class="notice-title">${icon("rotate-ccw")}A recording was interrupted</div>
      <p class="notice-copy">${escapeHtml(detail)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="recover-job" data-job-id="${escapeHtml(item.job_id)}">Recover it</button>
        <button class="btn btn-sm" data-action="dismiss-recovery">Not now</button>
      </div>
    </div>`;
  } else if (snapshot.queue.status === "failed") {
    const { heading, reason, next } = failedTranscription(snapshot);
    const view: string = ui.sub[ui.sub.length - 1] ?? ui.tab;
    const firstRun = view === "rec" && isFirstRun(snapshot, ui);
    const setup = view === "speech-files" || firstRun;
    const onDestination =
      (next.action === "go-models" && view === "models") ||
      (next.action === "go-speech-files" && (view === "speech-files" || (firstRun && needsSpeechFilesStep(snapshot))));
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-failed" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(reason)}</p>
      ${onDestination ? "" : `<div class="actions notice-actions">
        <button class="btn btn-sm${setup ? "" : " btn-primary"}" data-action="${next.action}">${next.label}</button>
      </div>`}
    </div>`;
  } else if (savedNotice) {
    html += renderSavedNameNotice(snapshot, ui, savedNotice);
  } else if (rec.saved_banner && !ui.savedDismissed) {
    html += `<div class="glass notice" role="status" data-glass-piece="notice-saved" data-glass-kind="notice">
      <div class="notice-title">${icon("circle-check").replace('class="icon"', 'class="icon ok-icon"')}Saved</div>
      <p class="notice-copy">It is being transcribed in the background. You can go back to your work.</p>
    </div>`;
  } else if (showsRecoveryReminder(snapshot, ui)) {
    html += renderRecoveryReminder();
  }

  if (ui.toast) {
    html += `<div class="glass toast" role="status" data-glass-piece="toast" data-glass-kind="toast">
      ${icon(ui.toast.iconName ?? "circle-check").replace('class="icon"', 'class="icon ok-icon"')}
      <span class="grow">${escapeHtml(ui.toast.message)}</span>
      ${detailsButton("open Review", ui.toast.details)}
      ${ui.toast.actionLabel && ui.toast.actionId ? `<button class="btn btn-sm" data-action="${escapeHtml(ui.toast.actionId)}">${escapeHtml(ui.toast.actionLabel)}</button>` : ""}
    </div>`;
  }

  return html;
}

function renderLatestChip(snapshot: AppSnapshotDto, ui: PanelUiState, view: PanelTab | PanelSubpage): string {
  if (view !== "rec") return "";
  if (isFirstRun(snapshot, ui)) return "";
  if (ui.stoppedPart || ui.problemMessage || snapshot.recovery.length > 0) return "";
  if (snapshot.queue.status === "failed") return "";
  if (activeSavedNotice(snapshot, ui)) return "";
  if (snapshot.recording.saved_banner && !ui.savedDismissed) return "";
  if (ui.dropping) return "";

  const q = snapshot.queue;
  if (q.status === "running" || q.status === "paused" || q.status === "queued") {
    return `<div class="glass chip chip-flush" data-glass-piece="chip-active" data-glass-kind="chip">${renderActiveQueueRow(snapshot)}</div>`;
  }

  const latest = snapshot.jobs[0];
  if (!latest || showsRecoveryReminder(snapshot, ui)) return "";
  const fmt = latest.last_export_format ?? snapshot.settings.last_export_format;
  const actionBtn = latest.has_raw_transcript
    ? `<button class="btn btn-sm" data-action="quick-export" data-job-id="${escapeHtml(latest.job_id)}" data-format="${fmt}">${escapeHtml(formatExportButtonLabel(fmt))}</button>`
    : latest.has_audio
      ? `<button class="btn btn-sm" data-action="enqueue-job" data-job-id="${escapeHtml(latest.job_id)}">Transcribe</button>`
      : "";

  return `<div class="glass chip" data-glass-piece="chip-latest" data-glass-kind="chip">
    <div class="chip-main">
      <span class="chip-title">${escapeHtml(jobDisplayName(latest))}</span>
      <span class="chip-sub">${escapeHtml(jobStatusText(latest, snapshot))}</span>
    </div>
    ${actionBtn}
    <button class="round round-sm" data-action="open-job" data-job-id="${escapeHtml(latest.job_id)}" aria-label="Open this recording" title="Open this recording">${icon("chevron-right")}</button>
  </div>`;
}

function renderMenu(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  if (!ui.menu) return "";
  let body = "";
  if (ui.menu === "fmt") {
    body = EXPORT_FORMATS.map(
      (item) => `<button role="menuitem" data-action="export-format" data-format="${item.format}">
        <span class="panel-menu-icon-spacer"></span>${escapeHtml(item.label)}<small>${escapeHtml(item.ext)}</small>
      </button>`,
    ).join("");
  } else if (ui.menu === "job") {
    const mode = snapshot.settings.mode;
    body = `<button role="menuitem" data-action="set-mode" data-mode="quiet">${mode === "quiet" ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}Work quietly</button>
      <button role="menuitem" data-action="set-mode" data-mode="fast">${mode === "fast" ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}Finish faster</button>
      <hr />
      <button role="menuitem" data-action="queue-cancel">${icon("x").replace('class="icon"', 'class="icon menu-danger-icon"')}Stop transcribing</button>`;
  } else if (ui.menu === "lang") {
    const current = snapshot.settings.language.toLowerCase();
    body = LANGUAGE_OPTIONS.map(
      (opt) => `<button role="menuitem" data-action="set-language" data-language="${opt.code}">${current === opt.code ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}${escapeHtml(opt.label)}</button>`,
    ).join("");
  } else if (ui.menu === "mic") {
    const current = snapshot.settings.input_device ?? "";
    const devices = ui.inputDevices ?? [];
    body = `<button role="menuitem" data-action="set-input-device" data-device="">${current === "" ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}Windows default</button>`;
    body += devices
      .map(
        (d) => `<button role="menuitem" data-action="set-input-device" data-device="${escapeHtml(d.name)}">${current === d.name ? icon("check") : '<span class="panel-menu-icon-spacer"></span>'}${escapeHtml(d.name)}</button>`,
      )
      .join("");
  }

  return `<div class="glass thick menu panel-menu" role="menu" data-glass-piece="menu-${ui.menu}" data-glass-kind="menu"><div class="panel-menu-list">${body}</div></div>`;
}

function renderRecordingIsland(snapshot: AppSnapshotDto): string {
  const rec = snapshot.recording;
  const activeJob = rec.job_id ? snapshot.jobs.find((j) => j.job_id === rec.job_id) : undefined;
  const marks = activeJob?.mark_count ?? 0;
  const bars = "<i></i>".repeat(17);

  const stopped = rec.problem !== null;
  const closeLabel = stopped ? PANEL_CLOSE_LABEL : PANEL_CLOSE_RECORDING_LABEL;

  return `<div class="glass island${stopped ? " is-stopped" : ""}" data-glass-piece="recording-island" data-glass-kind="island" data-panel-drag="true">
    <div class="island-top" data-panel-drag="true">
      <span class="panel-drag-grip island-grip" data-panel-drag="true" title="${PANEL_DRAG_LABEL}" aria-hidden="true">${icon("grip-vertical")}</span>
      <div class="island-status">
        <div class="timer" id="rec-timer" role="timer">${formatClock(rec.duration_ms)}</div>
        <div class="level island-meter" id="rec-level" role="img" aria-label="${stopped ? "Not recording" : "Microphone level"}">${bars}</div>
      </div>
      <button type="button" class="round round-sm panel-close island-close" data-action="close-panel" aria-label="${closeLabel}" title="${closeLabel}">${icon("x")}</button>
    </div>
    <div class="island-actions" data-panel-drag="true">
      <button class="btn mark"${stopped ? " disabled" : ""} data-action="mark-moment" aria-label="Mark a moment, ${marks} marked" title="Mark a moment (${escapeHtml(snapshot.settings.mark_shortcut)})">${icon("bookmark")}<span id="rec-marks">${marks > 0 ? marks : "Mark"}</span></button>
      <button class="stop" data-action="stop-record" aria-label="Stop and save" title="Stop and save"><i></i></button>
    </div>
  </div>`;
}

function renderDock(ui: PanelUiState): string {
  const tabs: { id: PanelTab; iconName: "mic" | "audio-lines" | "settings"; label: string }[] = [
    { id: "rec", iconName: "mic", label: "Record" },
    { id: "list", iconName: "audio-lines", label: "Recordings" },
    { id: "set", iconName: "settings", label: "Settings" },
  ];
  const tabsHtml = tabs
    .map(
      (t) => `<button class="tab" role="tab" data-action="tab" data-tab="${t.id}" aria-selected="${ui.tab === t.id}">${icon(t.iconName)}${t.label}</button>`,
    )
    .join("");

  return `<div class="dock">
    <div class="glass tabs" role="tablist" aria-label="Pages" data-glass-piece="dock-tabs" data-glass-kind="dock">${tabsHtml}</div>
    <button class="glass round dock-review" data-action="open-review" aria-label="Open Review" title="Open Review" data-glass-piece="dock-review" data-glass-kind="button">${icon("app-window")}</button>
  </div>`;
}

const SHEET_HEAD_RE = /^<div class="sheet-head"([^>]*)>([\s\S]*?)<\/div>/;
const GATE_TITLE_RE = /^<h1 class="gate-title">([\s\S]*?)<\/h1>/;

function liftSheetHead(html: string): { header: string; body: string } {
  const match = SHEET_HEAD_RE.exec(html);
  if (!match) return { header: "", body: html };
  const rawAttrs = match[1] ?? "";
  const headInner = match[2] ?? "";
  const attrs = rawAttrs.includes("data-panel-drag") ? rawAttrs : `${rawAttrs} data-panel-drag="true"`;
  const header = `<div class="sheet-head sheet-head-fixed"${attrs}>${headInner}${renderPanelControls(false)}</div>`;
  return { header, body: html.slice(match[0].length) };
}

function liftGateHead(html: string): { header: string; body: string } {
  const match = GATE_TITLE_RE.exec(html);
  if (!match) {
    return {
      header: `<div class="panel-sheet-top panel-sheet-top-flush" data-panel-drag="true">${renderPanelControls(false)}</div>`,
      body: html,
    };
  }
  const titleInner = match[1] ?? "";
  const header = `<div class="panel-sheet-top" data-panel-drag="true"><h1 class="gate-title">${titleInner}</h1>${renderPanelControls(false)}</div>`;
  return { header, body: html.slice(match[0].length) };
}

export function renderPanelHtml(
  snapshot: AppSnapshotDto,
  ui: PanelUiState,
  logos: PanelLogos = DEFAULT_LOGOS,
): string {
  const gate = snapshot.recording.active ? null : renderGate(snapshot.protection, ui.protection ?? createProtectionUi());
  if (gate !== null) {
    const { header, body } = liftGateHead(gate);
    return `<div class="glass sheet" id="panel-sheet" data-glass-piece="sheet" data-glass-kind="sheet">
      ${header}
      <div class="sheet-inner">${body}</div>
    </div>`;
  }
  if (snapshot.recording.active) {
    return `${renderNotices(snapshot, ui)}${renderRecordingIsland(snapshot)}`;
  }

  const view = currentPanelView(ui);
  let mainPiece: string;

  if (ui.dropping) {
    mainPiece = `<div class="glass drop-target drop-panel" data-glass-piece="drop-target" data-glass-kind="drop">
      ${icon("import")}
      <b>Drop to import</b>
      <span class="drop-sub">WAV, M4A, MP3, FLAC, OGG, Opus, OGA, MP4 or AAC</span>
    </div>`;
  } else {
    let inner = "";
    let footer = "";
    if (view === "rec") inner = renderRecordPage(snapshot, ui, logos);
    else if (view === "list") inner = renderListPage(snapshot, ui);
    else if (view === "item") inner = renderItemPage(snapshot, ui);
    else if (view === "quotes") inner = renderQuotesPage(ui);
    else if (view === "set") inner = renderSettingsPage(snapshot, ui);
    else if (view === "models") inner = renderModelsPage(snapshot, ui);
    else if (view === "speech-files") inner = renderSpeechFilesPage(snapshot, ui, false);
    else if (view === "listening") inner = renderListeningPage(snapshot, false);
    else if (view === "my-words") inner = renderMyWordsPage(snapshot, ui, false);
    else if (view === "storage") inner = renderStoragePage(snapshot, ui);
    else if (view === "help") inner = renderHelpPage(snapshot);
    else if (view === "voice-notes") inner = renderVoiceNotesPage(ui);
    else if (view === "recovery-key") inner = renderRecoveryKeyPage(snapshot, ui);

    const firstOpenFiles = !!(
      view === "rec" && isFirstRun(snapshot, ui) && snapshot.settings.mic_setup_done && needsSpeechFilesStep(snapshot));
    if (view === "speech-files" || firstOpenFiles) footer = renderSpeechFilesActions(snapshot, ui, firstOpenFiles);

    const { header: sheetHead, body } = liftSheetHead(inner);
    const isWelcomeSetup = inner.includes("welcome-setup-hero");
    const chrome = sheetHead
      ? sheetHead
      : isWelcomeSetup
        ? `<div class="panel-sheet-chrome" data-panel-drag="true">${renderPanelControls(false)}</div>`
        : `<div class="panel-sheet-top panel-sheet-top-flush" data-panel-drag="true">${renderPanelControls(false)}</div>`;
    const innerClass = `${footer ? " has-footer" : ""}${sheetHead ? " has-fixed-head" : ""}${!sheetHead && !isWelcomeSetup ? " has-top-controls" : ""}`;

    mainPiece = `<div class="glass sheet" id="panel-sheet" data-glass-piece="sheet" data-glass-kind="sheet">
      ${chrome}
      <div class="sheet-inner${innerClass}">${body}</div>
      ${footer}
    </div>`;
  }

  return `${renderNotices(snapshot, ui)}${mainPiece}${renderLatestChip(snapshot, ui, view)}${renderDock(ui)}${renderMenu(snapshot, ui)}${renderPanelFolderModal(ui.folderModal ?? null)}`;
}
