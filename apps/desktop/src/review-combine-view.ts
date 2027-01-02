import { formatClock } from "./api.ts";
import { icon } from "./icons.ts";
import { escapeHtml, jobDisplayName, voiceRibbonSvg } from "./panel-view.ts";
import type { ReviewUiState } from "./review-view.ts";
import type { JobSummaryDto } from "./types.ts";
import {
  isCombinableJob,
  multiImportLabels,
  multiImportRowSub,
  totalVoiceNotesDurationMs,
} from "./voice-notes.ts";

export function renderSelectRow(
  job: JobSummaryDto,
  selectedIds: readonly string[],
  subtitle: string,
): string {
  const disabled = !isCombinableJob(job);
  const order = selectedIds.indexOf(job.job_id);
  const checked = order >= 0;
  const sub = !job.has_audio && !job.unreadable && job.recording_status !== "recording"
    ? "No audio"
    : subtitle;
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

export function renderSelectBar(
  selectMode: boolean,
  selectedIds: readonly string[],
  combineNameDraft: string,
  busy = false,
): string {
  if (!selectMode) return "";
  const count = selectedIds.length;
  const label = count >= 2 ? `Combine ${count} into one` : "Combine into one";
  return `<div class="glass rev-select-bar" role="region" aria-label="Combine selected recordings">
    <span class="rev-select-count">${count === 0 ? "Select 2 or more" : `${count} selected`}</span>
    <input id="rev-combine-name-input" data-field="rev-combine-name" type="text" maxlength="80" placeholder="Recording name (optional)" value="${escapeHtml(combineNameDraft)}" aria-label="Combined recording name"${busy ? " disabled" : ""} />
    <button type="button" class="btn btn-primary btn-sm" data-action="combine-selected"${count < 2 || busy ? " disabled" : ""}>${escapeHtml(label)}</button>
  </div>`;
}

export function renderEmptyRecordingsWays(): string {
  return `<div class="empty-ways">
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

export function renderMultiImportModal(ui: ReviewUiState): string {
  const sheet = ui.multiImport;
  if (!sheet || sheet.notes.length === 0) return "";
  const { notes, allOrderedByName, participantCode, nameDraft } = sheet;
  const busy = Boolean(ui.multiImportBusy);
  const count = notes.length;
  const labels = multiImportLabels(notes);
  const totalMs = totalVoiceNotesDurationMs(notes);
  const badge = totalMs !== null ? `<span class="badge">${escapeHtml(formatClock(totalMs))}</span>` : "";
  const orderLine = allOrderedByName
    ? `<p class="voice-notes-ordered">${icon("circle-check")}In order, by the time in each file name</p>`
    : `<p class="voice-notes-ordered is-check">${icon("triangle-alert")}Check the order</p>`;
  const rows = notes
    .map((n, i) => {
      const lengthText = n.durationMs !== null ? ` · ${formatClock(n.durationMs)}` : "";
      const isParticipant = n.sender === "participant";
      const moveControls = allOrderedByName
        ? ""
        : `<div class="voice-note-move">
            <button type="button" class="round round-sm" data-action="rev-import-move-up" data-index="${i}" aria-label="Move clip ${i + 1} up" title="Move up"${i === 0 || busy ? " disabled" : ""}>${icon("arrow-up")}</button>
            <button type="button" class="round round-sm" data-action="rev-import-move-down" data-index="${i}" aria-label="Move clip ${i + 1} down" title="Move down"${i === count - 1 || busy ? " disabled" : ""}>${icon("arrow-down")}</button>
          </div>`;
      const senderToggle = labels.showSenders
        ? `<div class="mode-toggle" role="group" aria-label="Who sent note ${i + 1}">
            <button type="button" class="seg-btn${isParticipant ? " seg-active" : ""}" data-action="rev-import-sender" data-index="${i}" data-sender="participant" aria-pressed="${isParticipant}"${busy ? " disabled" : ""}>${escapeHtml(participantCode)}</button>
            <button type="button" class="seg-btn${!isParticipant ? " seg-active" : ""}" data-action="rev-import-sender" data-index="${i}" data-sender="me" aria-pressed="${!isParticipant}"${busy ? " disabled" : ""}>Me</button>
          </div>`
        : "";
      return `<div class="voice-note-row" data-note-index="${i}"${allOrderedByName || busy ? "" : ' draggable="true" tabindex="0"'}>
        ${moveControls}
        <div class="voice-note-meta">
          <b>${escapeHtml(n.dateLabel)}</b>${escapeHtml(lengthText)}
          <small>${escapeHtml(multiImportRowSub(n, labels.showSenders))}</small>
        </div>
        ${senderToggle}
      </div>`;
    })
    .join("");
  return `<div class="modal-backdrop" role="presentation" data-action="rev-import-cancel-backdrop">
    <div class="glass thick modal-card multi-import-modal" role="dialog" aria-modal="true" aria-labelledby="rev-multi-import-title">
      <div class="sheet-head">
        <h2 id="rev-multi-import-title">${escapeHtml(labels.heading)}</h2>
        ${badge}
        <button type="button" class="round round-sm" data-action="rev-import-cancel" aria-label="Close" title="Close"${busy ? " disabled" : ""}>${icon("x")}</button>
      </div>
      ${orderLine}
      <div class="plate plate-stack multi-import-list">${rows}</div>
      <div class="voice-notes-name-wrap">
        <input id="rev-multi-import-name" data-field="rev-multi-import-name" type="text" maxlength="80" placeholder="Recording name (optional)" value="${escapeHtml(nameDraft)}" aria-label="Recording name"${busy ? " disabled" : ""} />
      </div>
      <div class="voice-note-actions">
        <button type="button" class="btn btn-primary" data-action="rev-import-combine"${count === 0 || busy ? " disabled" : ""}>${escapeHtml(labels.combineLabel)}</button>
      </div>
      <div class="voice-note-separate">
        <button type="button" class="btn btn-sm btn-quiet" data-action="rev-import-keep-separate"${count === 0 || busy ? " disabled" : ""}>${escapeHtml(labels.separateLabel)}</button>
      </div>
    </div>
  </div>`;
}
