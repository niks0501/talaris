import { formatBytes, formatClock } from "./api.ts";
import { icon } from "./icons.ts";
import type {
  AppSnapshotDto,
  ExportFormat,
  JobDetailDto,
  JobSummaryDto,
  ModelInfoDto,
  QueueMode,
} from "./types.ts";

export interface PanelLogos {
  light: string;
  dark: string;
}

const DEFAULT_LOGOS: PanelLogos = { light: "", dark: "" };

export type PanelTab = "rec" | "list" | "set";
export type PanelSubpage = "item" | "quotes" | "ai" | "models" | "storage";
export type PanelMenuKind = "fmt" | "job" | "lang" | null;

export interface PanelToast {
  message: string;
  iconName?: "circle-check" | "bookmark" | "folder" | "import" | "rotate-ccw" | "trash-2";
  actionLabel?: string;
  actionId?: string;
}

export interface PanelUiState {
  tab: PanelTab;
  sub: PanelSubpage[];
  selectedJobId: string | null;
  selectedDetail: JobDetailDto | null;
  selectedAiHighlights: Set<number>;
  redactions: string[];
  aiPreviewText: string;
  aiPreviewReady: boolean;
  aiPreviewStatus: string;
  aiCopyFailedMessage: string | null;
  copyFailedMessage: string | null;
  copyFailedText: string;
  pendingCopyQuoteIndex: number | null;
  models: ModelInfoDto[];
  modelsLoaded: boolean;
  firstRunDismissed: boolean;
  micTested: boolean;
  micTestMessage: string | null;
  dropping: boolean;
  menu: PanelMenuKind;
  menuStyle: string;
  toast: PanelToast | null;
  problemMessage: string | null;
  savedDismissed: boolean;
  capturingShortcut: "wake" | "mark" | null;
  shortcutError: string | null;
  recordTransitionInFlight: boolean;
}

export const EXPORT_FORMATS: { format: ExportFormat; label: string; ext: string }[] = [
  { format: "docx", label: "Word", ext: ".docx" },
  { format: "markdown", label: "Markdown", ext: ".md" },
  { format: "txt", label: "Plain text", ext: ".txt" },
  { format: "json", label: "Data", ext: ".json" },
  { format: "srt", label: "Subtitles", ext: ".srt" },
  { format: "vtt", label: "Web subtitles", ext: ".vtt" },
];

export const MODEL_META: Record<string, { ramLabel: string; ramPercent: number; fallbackSize: string }> = {
  Tiny: { ramLabel: "Memory not measured yet", ramPercent: 0, fallbackSize: "78 MB" },
  Base: { ramLabel: "Uses about 388 MB while transcribing", ramPercent: 25, fallbackSize: "148 MB" },
  Small: { ramLabel: "Uses about 852 MB while transcribing", ramPercent: 55, fallbackSize: "488 MB" },
  Medium: { ramLabel: "Uses high memory while transcribing", ramPercent: 85, fallbackSize: "1.5 GB" },
};

export const LANGUAGE_OPTIONS: { code: string; label: string }[] = [
  { code: "auto", label: "Detect" },
  { code: "tl", label: "Filipino" },
  { code: "en", label: "English" },
  { code: "taglish", label: "Taglish" },
];

export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"]/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    return "&quot;";
  });
}

export function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function languageLabel(code: string): string {
  const found = LANGUAGE_OPTIONS.find((opt) => opt.code === code.toLowerCase());
  return found ? found.label : code || "Detect";
}

export function formatExportButtonLabel(format: ExportFormat): string {
  const found = EXPORT_FORMATS.find((item) => item.format === format);
  return `Save as ${found ? found.label : "Word"}`;
}

export function currentPanelView(ui: PanelUiState): PanelTab | PanelSubpage {
  return ui.sub.length > 0 ? ui.sub[ui.sub.length - 1] : ui.tab;
}

export function isFirstRun(snapshot: AppSnapshotDto, ui: PanelUiState): boolean {
  if (ui.firstRunDismissed || snapshot.recording.active || snapshot.jobs.length > 0) return false;
  if (!ui.modelsLoaded) return false;
  return !ui.models.some((m) => m.installed);
}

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

function jobStatusText(job: JobSummaryDto): string {
  if (job.transcribing) {
    const pct = job.chunks_total > 0 ? Math.round((job.chunks_done / job.chunks_total) * 100) : 0;
    return `Transcribing · ${pct}%`;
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

function renderActiveQueueRow(snapshot: AppSnapshotDto): string {
  const q = snapshot.queue;
  const active = activeJobSummary(snapshot);
  const title = active?.interview_id ?? q.active_interview_id ?? "Interview";
  const pct = activeJobPercent(snapshot);
  const isPaused = q.status === "paused" || (!active?.transcribing && Boolean(active?.paused));
  const isQueued = q.status === "queued";
  const statusLine = isPaused
    ? `Paused · ${pct}%`
    : isQueued
      ? "Waiting to transcribe"
      : `Transcribing · ${pct}%`;

  return `<div class="row">
    ${progressRingSvg(pct)}
    <div class="grow">
      <span class="row-title">${escapeHtml(title)}</span>
      <span class="row-sub mono">${escapeHtml(statusLine)}</span>
    </div>
    <button class="round round-sm" data-action="${isPaused ? "queue-resume" : "queue-pause"}" aria-label="${isPaused ? "Resume transcription" : "Pause transcription"}" title="${isPaused ? "Resume transcription" : "Pause transcription"}">${icon(isPaused ? "play" : "pause")}</button>
    <button class="round round-sm" data-action="menu-job" aria-label="Transcription options" title="Transcription options">${icon("ellipsis")}</button>
  </div>`;
}

function renderSheetHead(title: string, backAction?: string): string {
  return `<div class="sheet-head">
    ${backAction ? `<button class="round" data-action="${backAction}" aria-label="Back" title="Back">${icon("chevron-left")}</button>` : ""}
    <h1>${escapeHtml(title)}</h1>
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
    const hasModel = ui.models.some((m) => m.installed);
    return `<div class="welcome-hero">
      <img class="welcome-logo welcome-logo-light" src="${escapeHtml(logos.light)}" alt="Talaris" />
      <img class="welcome-logo welcome-logo-dark" src="${escapeHtml(logos.dark)}" alt="Talaris" />
      <h1>Welcome to Talaris</h1>
      <p>Two steps, then you can record. Nothing leaves this PC.</p>
    </div>
    <div class="plate plate-stack">
      <div class="row">
        <span class="${hasModel ? "row-icon-ok" : ""}">${icon(hasModel ? "circle-check" : "circle-dashed")}</span>
        <div class="grow">
          <span class="row-title">Speech model</span>
          <span class="row-sub">${hasModel ? escapeHtml(snapshot.settings.model_name) : "Turns speech into text here"}</span>
        </div>
        ${hasModel ? "" : `<button class="btn btn-sm btn-primary" data-action="first-run-model">Choose file</button>`}
      </div>
      <div class="row">
        <span class="${ui.micTested ? "row-icon-ok" : ""}">${icon(ui.micTested ? "circle-check" : "mic")}</span>
        <div class="grow">
          <span class="row-title">Microphone</span>
          <span class="row-sub">${
            ui.micTestMessage
              ? escapeHtml(ui.micTestMessage)
              : hasModel
                ? "Say something to check it"
                : "Add a speech model first"
          }</span>
        </div>
        <button class="btn btn-sm${hasModel ? " btn-primary" : ""}" data-action="first-run-mic"${hasModel ? "" : " disabled"}>Test</button>
      </div>
    </div>`;
  }

  return `<div class="record-hero">
    <button class="glass record" data-action="start-record" aria-label="Start recording"${ui.recordTransitionInFlight ? " disabled" : ""}><i></i></button>
    <h1>${ui.recordTransitionInFlight ? "Starting" : "Start recording"}</h1>
    <p>${ui.recordTransitionInFlight ? "Opening the microphone" : "The microphone is off"}</p>
    <button class="btn" data-action="import-audio">${icon("import")}Import audio</button>
  </div>`;
}

function renderListPage(snapshot: AppSnapshotDto): string {
  const q = snapshot.queue;
  const showActive = q.status === "running" || q.status === "paused" || q.status === "queued";
  const activeId = activeJobSummary(snapshot)?.job_id ?? null;
  const otherJobs = snapshot.jobs.filter((j) => !(showActive && j.job_id === activeId));

  let rows = "";
  if (showActive) rows += renderActiveQueueRow(snapshot);
  if (otherJobs.length === 0 && !showActive) {
    rows = `<div class="empty-state"><b>No interviews yet</b>Record one, or drop an audio file here.</div>`;
  } else {
    rows += otherJobs
      .map(
        (job) => `<button class="row" data-action="open-job" data-job-id="${escapeHtml(job.job_id)}">
          ${voiceRibbonSvg(job.job_id, 12, "ribbon row-ribbon")}
          <div class="grow">
            <span class="row-title">${escapeHtml(job.interview_id)}</span>
            <span class="row-sub">${escapeHtml(jobStatusText(job))}</span>
          </div>
          <span class="row-chevron">${icon("chevron-right")}</span>
        </button>`,
      )
      .join("");
  }

  return `${renderSheetHead("Interviews")}<div class="plate plate-stack">${rows}</div>`;
}

function renderItemPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const job = snapshot.jobs.find((j) => j.job_id === ui.selectedJobId);
  if (!job) return renderListPage(snapshot);
  const lastFmt = job.last_export_format ?? snapshot.settings.last_export_format;
  const ready = job.has_raw_transcript;

  return `${renderSheetHead(job.interview_id, "back")}
    <div class="sheet-ribbon">${voiceRibbonSvg(job.job_id, 48, "ribbon")}</div>
    ${ready ? renderSplitExportButton(lastFmt) : ""}
    ${
      ready
        ? `<div class="tiles sheet-tiles">
            <button class="tile" data-action="go-quotes">${icon("quote")}Copy a quote</button>
            <button class="tile" data-action="copy-all">${icon("copy")}Copy all text</button>
            <button class="tile" data-action="go-ai">${icon("message-square-text")}Prepare for AI chat</button>
          </div>`
        : job.has_audio && !job.queued && !job.transcribing && !job.paused
          ? `<div class="sheet-split"><button class="btn btn-primary" style="width:100%" data-action="enqueue-job" data-job-id="${escapeHtml(job.job_id)}">Transcribe audio</button></div>`
          : job.transcribing || job.paused || job.queued
            ? `<div class="plate plate-stack">${renderActiveQueueRow(snapshot)}</div>`
            : ""
    }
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
            <span class="row-sub">${escapeHtml(ui.copyFailedMessage)}</span>
            <div class="actions notice-actions">
              <button class="btn btn-sm btn-primary" data-action="retry-copy">Try again</button>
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

function renderAiPage(ui: PanelUiState): string {
  const checked = ui.selectedDetail?.highlights.filter((h) => h.checked) ?? [];
  const quotesHtml =
    checked.length === 0
      ? `<div class="empty-state">Check a quote in Review first.</div>`
      : checked
          .map((hl) => {
            const isChecked = ui.selectedAiHighlights.has(hl.index);
            return `<label class="row" style="cursor:pointer">
              <input type="checkbox" data-ai-highlight="${hl.index}"${isChecked ? " checked" : ""} />
              <div class="grow">
                <span class="panel-quote-text">${escapeHtml(hl.text)}</span>
                <span class="row-sub">${escapeHtml(`${hl.participant_code ?? "Speaker"} · ${hl.time_range}`)}</span>
              </div>
            </label>`;
          })
          .join("");

  const tagsHtml = ui.redactions
    .map(
      (term, index) => `<button class="tag" data-action="remove-redaction" data-index="${index}" aria-label="Stop hiding ${escapeHtml(term)}">${escapeHtml(term)}${icon("x")}</button>`,
    )
    .join("");

  const failHtml = ui.aiCopyFailedMessage
    ? `<div class="plate plate-stack"><div class="warning">${icon("triangle-alert")}<div class="grow"><span class="row-title">Windows did not accept the copy</span><span class="row-sub">${escapeHtml(ui.aiCopyFailedMessage)}</span></div></div></div>`
    : "";

  return `${renderSheetHead("AI chat", "back")}
    <div class="plate plate-stack">
      <div class="warning">
        ${icon("triangle-alert")}
        <div class="grow">
          <span class="row-title">This text leaves your PC when you paste it</span>
          <span class="row-sub">Read the preview before you copy.</span>
        </div>
      </div>
    </div>
    ${failHtml}
    <p class="section-label">Quotes to include</p>
    <div class="plate plate-stack">${quotesHtml}</div>
    <p class="section-label">Words to hide</p>
    <div class="plate plate-stack">
      <div class="tags">
        ${tagsHtml}
        <input id="ai-redaction-input" type="text" placeholder="Add a name" aria-label="Add a word to hide" />
      </div>
    </div>
    <p class="section-label">Preview</p>
    <div class="plate plate-stack">
      <div class="preview" tabindex="0" aria-label="Preview">${escapeHtml(ui.aiPreviewText || ui.aiPreviewStatus || "Select a quote to build the preview.")}</div>
    </div>`;
}

function renderAiFooter(ui: PanelUiState): string {
  const quoteCount = ui.selectedAiHighlights.size;
  const wordCount = ui.redactions.length;
  const status = ui.aiPreviewReady
    ? `${pluralize(quoteCount, "quote")}, ${pluralize(wordCount, "word")} hidden`
    : ui.aiPreviewStatus || "Update preview first";
  return `<div class="sheet-footer">
    <span>${escapeHtml(status)}</span>
    <button class="btn btn-primary" data-action="copy-ai"${ui.aiPreviewReady ? "" : " disabled"}>Copy</button>
  </div>`;
}

function renderSettingsPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const s = snapshot.settings;
  const mode: QueueMode = s.mode;
  const notesName = s.notes_folder ? s.notes_folder.split(/[\\/]/).pop() || s.notes_folder : "Choose folder";
  const engineState = s.whisper_cli_path ? "Found" : "Choose file";

  const wakeError =
    ui.shortcutError && ui.capturingShortcut !== "mark"
      ? `<span class="row-error">${escapeHtml(ui.shortcutError)}</span>`
      : "";
  const markError =
    ui.shortcutError && ui.capturingShortcut === "mark"
      ? `<span class="row-error">${escapeHtml(ui.shortcutError)}</span>`
      : "";

  return `${renderSheetHead("Settings")}
    <p class="section-label">Shortcuts</p>
    <div class="plate plate-stack">
      <div class="row">
        <div class="grow">
          <span class="row-title">Show or hide Talaris</span>
          ${wakeError}
        </div>
        <button class="btn btn-sm" data-action="capture-shortcut" data-which="wake">${escapeHtml(ui.capturingShortcut === "wake" ? "Press keys" : s.wake_shortcut)}</button>
      </div>
      <div class="row">
        <div class="grow">
          <span class="row-title">Mark a moment</span>
          ${markError}
        </div>
        <button class="btn btn-sm" data-action="capture-shortcut" data-which="mark">${escapeHtml(ui.capturingShortcut === "mark" ? "Press keys" : s.mark_shortcut)}</button>
      </div>
    </div>
    <p class="section-label">Transcription</p>
    <div class="plate plate-stack">
      <button class="row" data-action="go-models">
        <div class="grow">Speech model</div>
        <span class="row-value">${escapeHtml(s.model_name)}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <div class="row">
        <div class="grow">Speed</div>
        <div class="mode-toggle" role="group" aria-label="Speed">
          <button class="seg-btn${mode === "quiet" ? " seg-active" : ""}" data-action="set-mode" data-mode="quiet" aria-pressed="${mode === "quiet"}">Quiet</button>
          <button class="seg-btn${mode === "fast" ? " seg-active" : ""}" data-action="set-mode" data-mode="fast" aria-pressed="${mode === "fast"}">Fast</button>
        </div>
      </div>
      <button class="row" data-action="menu-lang">
        <div class="grow">Language</div>
        <span class="row-value">${escapeHtml(languageLabel(s.language))}</span>
        <span class="row-chevron">${icon("chevron-down")}</span>
      </button>
    </div>
    <p class="section-label">Files</p>
    <div class="plate plate-stack">
      <button class="row" data-action="pick-notes">
        <div class="grow">Notes folder</div>
        <span class="row-value">${escapeHtml(notesName)}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="pick-engine">
        <div class="grow">Transcription engine</div>
        <span class="row-value">${escapeHtml(engineState)}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="go-storage">
        <div class="grow">Storage</div>
        <span class="row-value">${escapeHtml(formatBytes(snapshot.jobs.length * 1024 * 1024))}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>
    <p class="section-label">Appearance</p>
    <div class="plate plate-stack">
      <div class="row">
        <div class="grow">
          <span class="row-title">Liquid glass</span>
          <span class="row-sub">${s.desktop_glass ? "Bend the desktop behind the panel" : "Uses the frosted window instead"}</span>
        </div>
        <div class="mode-toggle" role="group" aria-label="Liquid glass">
          <button class="seg-btn${s.desktop_glass ? " seg-active" : ""}" data-action="set-desktop-glass" data-enabled="true" aria-pressed="${s.desktop_glass}">On</button>
          <button class="seg-btn${!s.desktop_glass ? " seg-active" : ""}" data-action="set-desktop-glass" data-enabled="false" aria-pressed="${!s.desktop_glass}">Off</button>
        </div>
      </div>
    </div>`;
}

function renderModelsPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const names = ui.models.length > 0 ? ui.models : [
    { name: "Tiny", file: "", size: 78 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
    { name: "Base", file: "", size: 148 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
    { name: "Small", file: "", size: 488 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
    { name: "Medium", file: "", size: 1536 * 1024 * 1024, sha256: "", installed: false, installed_path: null },
  ];

  const rows = names
    .map((m) => {
      const meta = MODEL_META[m.name] ?? { ramLabel: "Memory not measured yet", ramPercent: 0, fallbackSize: formatBytes(m.size) };
      const selected = snapshot.settings.model_name === m.name;
      const sizeText = m.size > 0 ? formatBytes(m.size) : meta.fallbackSize;
      const bar = meta.ramPercent > 0 ? `<div class="memory panel-model-mem"><i style="width:${meta.ramPercent}%"></i></div>` : "";
      const body = `<div class="grow"><span class="row-title">${escapeHtml(m.name)}</span><span class="row-sub">${escapeHtml(meta.ramLabel)}</span>${bar}</div>`;

      if (m.installed) {
        return `<button class="row" role="radio" aria-checked="${selected}" data-action="select-model" data-model="${escapeHtml(m.name)}">${body}<span class="row-value">${escapeHtml(sizeText)}</span>${selected ? `<span class="row-icon-ok">${icon("check")}</span>` : `<span class="panel-menu-icon-spacer"></span>`}</button>`;
      }
      return `<div class="panel-model-row">${body}<button class="btn btn-sm" data-action="import-model">Add file</button></div>`;
    })
    .join("");

  return `${renderSheetHead("Speech model", "back")}
    <div class="plate plate-stack" role="radiogroup" aria-label="Speech model">${rows}</div>
    <p class="footnote">Larger models hear more and use more memory.</p>`;
}

function renderStoragePage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const installedModelsBytes = ui.models
    .filter((m) => m.installed)
    .reduce((sum, m) => sum + m.size, 0);
  const interviewsCount = snapshot.jobs.length;
  const totalBytes = installedModelsBytes;
  const modelsPct = totalBytes > 0 ? 100 : 0;

  return `${renderSheetHead("Storage", "back")}
    <h2 class="big-stat">${totalBytes > 0 ? escapeHtml(formatBytes(totalBytes)) : escapeHtml(pluralize(interviewsCount, "interview"))}</h2>
    <p class="big-sub">Everything Talaris keeps on this PC</p>
    <div class="plate plate-stack">
      <div class="row">
        <div class="grow">
          <span class="row-title">Interviews</span>
          <span class="row-sub">${escapeHtml(pluralize(interviewsCount, "interview"))} stored locally</span>
        </div>
        <span class="row-value">${escapeHtml(String(interviewsCount))}</span>
      </div>
      <div class="row">
        <div class="grow">
          <span class="row-title">Speech models</span>
          <div class="memory panel-model-mem"><i style="width:${modelsPct}%"></i></div>
        </div>
        <span class="row-value">${escapeHtml(installedModelsBytes > 0 ? formatBytes(installedModelsBytes) : "None")}</span>
      </div>
      <button class="row" data-action="open-folder">
        <div class="grow">Open interviews folder</div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>`;
}

function renderNotices(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  let html = "";
  const rec = snapshot.recording;
  const problem = ui.problemMessage || rec.problem;

  if (problem) {
    const isNoMic = problem.toLowerCase().includes("no microphone");
    const heading = isNoMic ? "No microphone was found" : "The microphone stopped responding";
    html += `<div class="glass notice" role="alert" data-glass-piece="notice-problem" data-glass-kind="notice">
      <div class="notice-title">${icon("triangle-alert").replace('class="icon"', 'class="icon danger-icon"')}${escapeHtml(heading)}</div>
      <p class="notice-copy">${escapeHtml(problem)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="start-record">Record again</button>
        <button class="btn btn-sm" data-action="dismiss-problem">Dismiss</button>
      </div>
    </div>`;
  } else if (snapshot.recovery.length > 0) {
    const item = snapshot.recovery[0];
    const detail = item.error
      ? `${item.interview_id} could not be recovered completely.`
      : `${formatClock(item.duration_ms ?? 0)} of ${item.interview_id} is safe on this PC.`;
    html += `<div class="glass notice" role="status" data-glass-piece="notice-recovery" data-glass-kind="notice">
      <div class="notice-title">${icon("rotate-ccw")}An interview was interrupted</div>
      <p class="notice-copy">${escapeHtml(detail)}</p>
      <div class="actions notice-actions">
        <button class="btn btn-sm btn-primary" data-action="recover-job" data-job-id="${escapeHtml(item.job_id)}">Recover it</button>
        <button class="btn btn-sm" data-action="dismiss-recovery">Not now</button>
      </div>
    </div>`;
  } else if (rec.saved_banner && !ui.savedDismissed) {
    html += `<div class="glass notice" role="status" data-glass-piece="notice-saved" data-glass-kind="notice">
      <div class="notice-title">${icon("circle-check").replace('class="icon"', 'class="icon ok-icon"')}Saved</div>
      <p class="notice-copy">It is being transcribed in the background. You can go back to your work.</p>
    </div>`;
  }

  if (ui.toast) {
    html += `<div class="glass toast" role="status" data-glass-piece="toast" data-glass-kind="toast">
      ${icon(ui.toast.iconName ?? "circle-check").replace('class="icon"', 'class="icon ok-icon"')}
      <span class="grow">${escapeHtml(ui.toast.message)}</span>
      ${ui.toast.actionLabel && ui.toast.actionId ? `<button class="btn btn-sm" data-action="${escapeHtml(ui.toast.actionId)}">${escapeHtml(ui.toast.actionLabel)}</button>` : ""}
    </div>`;
  }

  return html;
}

function renderLatestChip(snapshot: AppSnapshotDto, ui: PanelUiState, view: PanelTab | PanelSubpage): string {
  if (view !== "rec") return "";
  if (isFirstRun(snapshot, ui)) return "";
  if (ui.problemMessage || snapshot.recording.problem || snapshot.recovery.length > 0) return "";
  if (snapshot.recording.saved_banner && !ui.savedDismissed) return "";
  if (ui.dropping) return "";

  const q = snapshot.queue;
  if (q.status === "running" || q.status === "paused" || q.status === "queued") {
    return `<div class="glass chip chip-flush" data-glass-piece="chip-active" data-glass-kind="chip">${renderActiveQueueRow(snapshot)}</div>`;
  }

  const latest = snapshot.jobs[0];
  if (!latest) return "";
  const fmt = latest.last_export_format ?? snapshot.settings.last_export_format;
  const actionBtn = latest.has_raw_transcript
    ? `<button class="btn btn-sm" data-action="quick-export" data-job-id="${escapeHtml(latest.job_id)}" data-format="${fmt}">${escapeHtml(formatExportButtonLabel(fmt))}</button>`
    : latest.has_audio
      ? `<button class="btn btn-sm" data-action="enqueue-job" data-job-id="${escapeHtml(latest.job_id)}">Transcribe</button>`
      : "";

  return `<div class="glass chip" data-glass-piece="chip-latest" data-glass-kind="chip">
    <div class="chip-main">
      <span class="chip-title">${escapeHtml(latest.interview_id)}</span>
      <span class="chip-sub">${escapeHtml(jobStatusText(latest))}</span>
    </div>
    ${actionBtn}
    <button class="round round-sm" data-action="open-job" data-job-id="${escapeHtml(latest.job_id)}" aria-label="Open this interview" title="Open this interview">${icon("chevron-right")}</button>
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
  }

  return `<div class="glass thick menu panel-menu" role="menu" data-glass-piece="menu-${ui.menu}" data-glass-kind="menu" style="${ui.menuStyle}">${body}</div>`;
}

function renderRecordingIsland(snapshot: AppSnapshotDto): string {
  const rec = snapshot.recording;
  const activeJob = rec.job_id ? snapshot.jobs.find((j) => j.job_id === rec.job_id) : undefined;
  const marks = activeJob?.mark_count ?? 0;
  const bars = "<i></i>".repeat(17);

  return `<div class="glass island" data-glass-piece="recording-island" data-glass-kind="island">
    <div class="grow">
      <div class="timer" id="rec-timer" role="timer">${formatClock(rec.duration_ms)}</div>
      <div class="level island-meter" id="rec-level" role="img" aria-label="Microphone level">${bars}</div>
    </div>
    <button class="btn mark" data-action="mark-moment" aria-label="Mark a moment, ${marks} marked" title="Mark a moment (${escapeHtml(snapshot.settings.mark_shortcut)})">${icon("bookmark")}<span id="rec-marks">${marks > 0 ? marks : "Mark"}</span></button>
    <button class="stop" data-action="stop-record" aria-label="Stop and save" title="Stop and save"><i></i></button>
  </div>`;
}

function renderDock(ui: PanelUiState): string {
  const tabs: { id: PanelTab; iconName: "mic" | "audio-lines" | "settings"; label: string }[] = [
    { id: "rec", iconName: "mic", label: "Record" },
    { id: "list", iconName: "audio-lines", label: "Interviews" },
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

export function renderPanelHtml(
  snapshot: AppSnapshotDto,
  ui: PanelUiState,
  logos: PanelLogos = DEFAULT_LOGOS,
): string {
  if (snapshot.recording.active) {
    return `${renderNotices(snapshot, ui)}${renderRecordingIsland(snapshot)}`;
  }

  const view = currentPanelView(ui);
  let mainPiece = "";

  if (ui.dropping) {
    mainPiece = `<div class="glass drop-target drop-panel" data-glass-piece="drop-target" data-glass-kind="drop">
      ${icon("import")}
      <b>Drop to import</b>
      <span class="drop-sub">WAV, M4A, MP3, FLAC or OGG</span>
    </div>`;
  } else {
    let inner = "";
    let footer = "";
    if (view === "rec") inner = renderRecordPage(snapshot, ui, logos);
    else if (view === "list") inner = renderListPage(snapshot);
    else if (view === "item") inner = renderItemPage(snapshot, ui);
    else if (view === "quotes") inner = renderQuotesPage(ui);
    else if (view === "ai") {
      inner = renderAiPage(ui);
      footer = renderAiFooter(ui);
    } else if (view === "set") inner = renderSettingsPage(snapshot, ui);
    else if (view === "models") inner = renderModelsPage(snapshot, ui);
    else if (view === "storage") inner = renderStoragePage(snapshot, ui);

    mainPiece = `<div class="glass sheet" id="panel-sheet" data-glass-piece="sheet" data-glass-kind="sheet">
      <div class="sheet-inner${footer ? " has-footer" : ""}">${inner}</div>
      ${footer}
    </div>`;
  }

  return `${renderNotices(snapshot, ui)}${mainPiece}${renderLatestChip(snapshot, ui, view)}${renderDock(ui)}${renderMenu(snapshot, ui)}`;
}
