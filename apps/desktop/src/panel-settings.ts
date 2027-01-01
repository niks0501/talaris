import { formatBytes } from "./api.ts";
import { icon } from "./icons.ts";
import { myWordsSummaryText, parseMyWordsText } from "./my-words.ts";
import { HELP_KEYS, renderHelpPrivacy } from "./practice.ts";
import {
  NO_PROTECTION,
  createProtectionUi,
  renderEncryptionStatus,
  renderRecoveryKey,
} from "./protection-view.ts";
import {
  type AppSnapshotDto,
  type ListeningChoice,
  type QueueMode,
  type WordMatchMode,
} from "./types.ts";
import {
  type PanelUiState,
  PANEL_CLOSE_LABEL,
  PANEL_CLOSE_RECORDING_LABEL,
  PANEL_DRAG_LABEL,
  microphoneBlocked,
  MODEL_META,
  escapeHtml,
  pluralize,
  languageLabel,
  formatMeasuredDuration,
  suggestedListeningChoice,
  listeningChoiceLabel,
  listeningSummaryText,
} from "./panel-common.ts";

const SPEECH_FILES = [
  {
    choice: "fast",
    name: "Fast",
    file: "ggml-small.bin",
    size: "488 MB",
    use: "Turns sound into text",
    page: "fast-speech-file",
  },
  {
    choice: "accurate",
    name: "More accurate",
    file: "ggml-large-v3-turbo-q5_0.bin",
    size: "574 MB",
    use: "Adds More accurate and second listens",
    page: "accurate-speech-file",
  },
] as const;

function speechFileAdded(snapshot: AppSnapshotDto, choice: ListeningChoice): boolean {
  return Boolean(choice === "fast" ? snapshot.fast_file_added : snapshot.accurate_file_added);
}

function needsSpeechFile(snapshot: AppSnapshotDto): boolean {
  return SPEECH_FILES.some((f) => !speechFileAdded(snapshot, f.choice));
}

/** The way whose file the next interview needs; null when a custom model is picked. */
function selectedWay(snapshot: AppSnapshotDto) {
  if (snapshot.selected_model === "Small") return SPEECH_FILES[0];
  return snapshot.selected_model === "Large v3 Turbo" ? SPEECH_FILES[1] : null;
}

/** Finds the focused control again after a redraw; an action alone can name several. */
export function sameControl(data: Record<string, string | undefined>): string {
  return Object.entries(data)
    .map(([key, value]) => {
      const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      return `[data-${name}="${(value ?? "").replace(/["\\]/g, "\\$&")}"]`;
    })
    .join("");
}

export function needsSpeechFilesStep(snapshot: AppSnapshotDto): boolean {
  return (
    !snapshot.speech_files_checking &&
    needsSpeechFile(snapshot) &&
    !snapshot.settings.speech_files_setup_done
  );
}

function speechFilesSummary(snapshot: AppSnapshotDto): string {
  if (snapshot.speech_files_checking) return "Checking";
  const damaged = snapshot.damaged_model_files ?? [];
  if (SPEECH_FILES.some((f) => damaged.includes(f.file))) return "Check a file";
  const added = SPEECH_FILES.filter((f) => speechFileAdded(snapshot, f.choice));
  if (added.length === SPEECH_FILES.length) return "Both added";
  return !added[0] ? "Not added" : `${added[0].name} added`;
}

/** Plain words for a refused file. The text from Windows holds paths. */
export function describeSpeechFileError(error: string): string {
  const lower = error.toLowerCase();
  if (lower.includes("os error 112") || lower.includes("not enough space") || lower.includes("no space")) {
    return "There is not enough free space for this file. Nothing changed. Free some space, then add it again.";
  }
  if (lower.includes("incomplete")) {
    return "That is not a speech file Talaris knows, or it did not finish downloading. Nothing changed. Download it again, then add it.";
  }
  return "Talaris could not add that file. Nothing changed. Try again.";
}

function renderSpeechFileError(ui: PanelUiState): string {
  return ui.speechFileError
    ? `<div class="plate plate-stack" role="alert"><div class="warning">${icon("triangle-alert")}<div class="grow"><span class="row-sub">${escapeHtml(ui.speechFileError)}</span></div></div></div>`
    : "";
}

export function revealSpeechFileError(): void {
  document.querySelector('.sheet-inner [role="alert"]')?.scrollIntoView({ block: "nearest" });
}

export function renderSpeechFilesPage(
  snapshot: AppSnapshotDto,
  ui: PanelUiState,
  isFirstOpen: boolean,
): string {
  const damaged = snapshot.damaged_model_files ?? [];
  const rows = SPEECH_FILES.map((f) => {
    const added = speechFileAdded(snapshot, f.choice);
    const checking = !added && snapshot.speech_files_checking;
    const state = added
      ? "Added"
      : checking
        ? "Checking"
        : damaged.includes(f.file)
          ? "Damaged, add it again"
          : "Not added";
    const mark = added ? "circle-check" : damaged.includes(f.file) ? "triangle-alert" : "circle-dashed";
    return `<div class="row">
      <span class="${added ? "row-icon-ok" : ""}">${icon(mark)}</span>
      <div class="grow">
        <span class="row-title">${f.name}</span>
        <span class="row-sub">${f.use}</span>
        <span class="row-sub">${f.size} · ${state}</span>
        ${added ? "" : `<span class="row-sub mono">${f.file}</span>`}
      </div>
      ${added || checking ? "" : `<button class="btn btn-sm" data-action="open-web-page" data-page="${f.page}" aria-label="Download the ${f.name} file in your browser">Download</button>`}
    </div>`;
  }).join("");

  const selected = selectedWay(snapshot);
  const other = SPEECH_FILES.find(
    (f) => f !== selected && speechFileAdded(snapshot, f.choice),
  );
  const switchWay =
    selected && other && !snapshot.selected_speech_ready && !snapshot.speech_files_checking
      ? `<div class="plate plate-stack"><div class="row">
      <div class="grow"><span class="row-sub">Talaris is set to ${selected.name}, whose file is not added.</span></div>
      <button class="btn btn-sm" data-action="use-speech-way" data-choice="${other.choice}">Use ${other.name}</button>
    </div></div>`
      : "";

  return `${renderSheetHead("Speech files", isFirstOpen ? undefined : "back")}
    <p class="listen-sub">Talaris needs a speech file to turn sound into text. Recording works without one.</p>
    <div class="plate plate-stack">${rows}</div>
    ${switchWay}
    ${renderSpeechFileError(ui)}
    ${needsSpeechFile(snapshot) && !snapshot.speech_files_checking ? `<p class="footnote">Download opens huggingface.co in your browser, 1.06 GB for both. Then choose Add file. Talaris keeps its own checked copy.</p>` : ""}
    `;
}

export function renderSpeechFilesActions(snapshot: AppSnapshotDto, ui: PanelUiState, isFirstOpen: boolean): string {
  const actions = needsSpeechFile(snapshot)
    ? `${isFirstOpen ? `<button class="btn" data-action="skip-speech-files">Later</button>` : ""}
      <button class="btn btn-primary" data-action="import-model"${ui.speechFileBusy ? " disabled" : ""}>${ui.speechFileBusy ? "Checking the file" : "Add file"}</button>`
    : `<button class="btn btn-primary" data-action="close-speech-files">Done</button>`;
  return `<div class="sheet-footer sheet-actions">${actions}</div>`;
}

/** What an import says it did. An unverified file or a stopped queue starts nothing. */
export function importedMessage(snapshot: AppSnapshotDto, done = "Imported"): string {
  const { status } = snapshot.queue;
  const starts = snapshot.selected_speech_ready && status !== "failed" && status !== "paused";
  return starts ? `${done}. Transcribing now` : done;
}

export function isFirstRun(snapshot: AppSnapshotDto, ui: PanelUiState): boolean {
  if (ui.firstRunDismissed || snapshot.recording.active || snapshot.jobs.length > 0) return false;
  if (!snapshot.settings.mic_setup_done) return true;
  if (needsSpeechFilesStep(snapshot)) return true;
  if (snapshot.bundled_both_ready && !snapshot.settings.listening_setup_done) return true;
  if (!snapshot.settings.my_words_setup_done) return true;
  return false;
}

export function renderPanelControls(liveRecording = false): string {
  const closeLabel = liveRecording ? PANEL_CLOSE_RECORDING_LABEL : PANEL_CLOSE_LABEL;
  return `<div class="panel-window-controls" data-panel-drag="true">
    <span class="panel-drag-grip" data-panel-drag="true" title="${PANEL_DRAG_LABEL}" aria-hidden="true">${icon("grip-vertical")}</span>
    <button type="button" class="round round-sm panel-close" data-action="close-panel" title="${closeLabel}" aria-label="${closeLabel}">${icon("x")}</button>
  </div>`;
}

export function renderSheetHead(title: string, backAction?: string, isName = false): string {
  return `<div class="sheet-head" data-panel-drag="true">
    ${backAction ? `<button class="round" data-action="${backAction}" aria-label="Back" title="Back">${icon("chevron-left")}</button>` : ""}
    <h1${isName ? ` class="is-name"` : ""}>${escapeHtml(title)}</h1>
  </div>`;
}

/** -50 dBFS or quieter draws nothing, full scale the whole bar. */
export function micBarScale(level: number): string {
  const share = Math.min(1, Math.max(0, (20 * Math.log10(level) + 50) / 50));
  return `scaleX(${share.toFixed(2)})`;
}

export function renderMicTestMeter(ui: PanelUiState): string {
  const state = ui.micTestState ?? (ui.micTested ? "heard" : "idle");
  if (state === "idle" || state === "failed" || ui.micTestRunning === false) return "";
  const cls = state === "heard" ? " is-ok" : state === "listening" ? "" : " is-warn";
  return `<div class="mic-meter${cls}" aria-hidden="true"><i style="transform:${micBarScale(ui.micTestPeak ?? 0)}"></i></div>`;
}

/** Test becomes Stop while the microphone is open. */
export function renderMicTestButton(ui: PanelUiState, action: 'data-action="test-mic"' | 'data-action="first-run-mic"', cls: string): string {
  const waiting = !ui.micTestRunning && ui.micTestState === "listening";
  const label = ui.micTestRunning ? "Stop" : waiting ? "Listening" : "Test";
  return `<button class="${cls}" ${action}${waiting ? " disabled" : ""}>${label}</button>`;
}

export function renderOtherMicrophones(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  if (ui.micTestState !== "silent" && ui.micTestState !== "failed") return "";
  const devices = ui.inputDevices ?? [];
  const current = snapshot.settings.input_device ?? "";
  const others = devices.filter((d) => d.name !== current);
  if (others.length === 0) return "";
  return `<div class="mic-device-list">${others
    .map(
      (d) =>
        `<button class="btn btn-sm" data-action="set-input-device" data-device="${escapeHtml(d.name)}">${icon("mic")}<span>Try ${escapeHtml(d.name)}</span></button>`,
    )
    .join("")}</div>`;
}

export function renderListeningPage(
  snapshot: AppSnapshotDto,
  isFirstOpen: boolean,
): string {
  const s = snapshot.settings;
  const fastTime = formatMeasuredDuration(s.measured_fast_seconds_per_hour);
  const accTime = formatMeasuredDuration(s.measured_accurate_seconds_per_hour);
  const fastAdded = speechFileAdded(snapshot, "fast");
  const accAdded = speechFileAdded(snapshot, "accurate");
  const measuredChoice = suggestedListeningChoice(s.measured_accurate_seconds_per_hour);
  const suggested = measuredChoice === "accurate" && !accAdded ? null : measuredChoice;
  const autoChoice: ListeningChoice = suggested ?? "fast";

  if (isFirstOpen && s.first_open_listening === "none") {
    return `<div class="welcome-hero">
      <h1>Talaris is ready</h1>
      <p>It uses ${escapeHtml(listeningChoiceLabel(autoChoice))} on this PC. You can change that in Settings.</p>
    </div>
    <div class="welcome-actions">
      <button class="btn btn-primary" data-action="pick-listening" data-choice="${autoChoice}">Go on</button>
    </div>`;
  }

  const notTimed = Boolean(snapshot.timing_failed);
  const allTimed =
    (!fastAdded || Boolean(fastTime)) && (!accAdded || Boolean(accTime)) && Boolean(fastTime || accTime);
  const subText =
    allTimed
      ? "Time for a 1-hour interview, tried on this PC just now."
      : notTimed
        ? "Talaris could not time this PC. You can still pick."
        : "Pick how Talaris listens. Time updates once this PC is measured.";

  const noticeHtml = snapshot.listening_notice
    ? `<div class="plate plate-stack"><div class="warning">${icon("triangle-alert")}<div class="grow"><span class="row-sub">${escapeHtml(snapshot.listening_notice)}</span></div></div></div>`
    : "";

  const way = (choice: ListeningChoice, name: string, time: string | null, desc: string): string => {
    const isSuggested = suggested === choice;
    const isCurrent = !isFirstOpen && (s.listening_choice ?? "fast") === choice;
    const cls = isSuggested || isCurrent ? "listen-way is-rec" : "listen-way";
    if (!speechFileAdded(snapshot, choice)) {
      const missing = snapshot.speech_files_checking ? "Checking" : "Not added";
      return `<button class="listen-way" data-action="go-speech-files">
        <b>${escapeHtml(name)}</b>
        <span class="listen-way-min">${missing}</span>
        <span class="listen-way-desc">${escapeHtml(desc)}</span>
      </button>`;
    }
    const minText = time ?? (notTimed ? "Not timed" : "Timing this PC");
    const badge = isSuggested
      ? `<span class="listen-way-tag">Suggested for this PC</span>`
      : isCurrent
        ? `<span class="listen-way-tag">Selected now</span>`
        : "";
    return `<button class="${cls}" data-action="pick-listening" data-choice="${choice}">
      <b>${escapeHtml(name)}</b>
      <span class="listen-way-min">${escapeHtml(minText)}</span>
      <span class="listen-way-desc">${escapeHtml(desc)}</span>
      ${badge}
    </button>`;
  };

  return `${renderSheetHead("How should Talaris listen?", isFirstOpen ? undefined : "back")}
    <p class="listen-sub">${escapeHtml(subText)}</p>
    ${noticeHtml}
    ${way(
      "fast",
      "Fast",
      fastTime,
      accAdded
        ? "For regular laptops. Text comes soon, then Talaris listens again to the parts you will quote."
        : snapshot.speech_files_checking
          ? "For regular laptops. Text comes soon."
          : "For regular laptops. Text comes soon. Add More accurate for a second listen to your quotes.",
    )}
    ${way(
      "accurate",
      "More accurate",
      accTime,
      "Listens carefully to every minute. Good for a night when the PC is plugged in.",
    )}
    <p class="listen-foot">${fastAdded && accAdded ? "Both work offline." : snapshot.speech_files_checking ? "Checking the speech files." : "Add the missing speech file to pick that way."}</p>`;
}

export function renderMyWordsPage(
  snapshot: AppSnapshotDto,
  ui: PanelUiState,
  isFirstOpen: boolean,
): string {
  const s = snapshot.settings;
  const raw = ui.myWordsText ?? (s.my_words ?? []).map((w) => w.text).join(", ");
  const entries = parseMyWordsText(raw, ui.myWordsOverrides ?? {}, s.my_words ?? []);
  const mode: WordMatchMode = ui.myWordsMode ?? s.word_match_mode ?? "auto";
  const count = entries.length;
  const saveLabel = count > 0 ? `Save ${count} word${count === 1 ? "" : "s"}` : "Save";

  const tagsHtml =
    entries.length > 0
      ? entries
          .map((e) => {
            const key = e.text.toLowerCase();
            const stateLabel = e.hidden ? "Hidden in saved files" : "Shown in saved files";
            return `<button class="tag" type="button" data-action="toggle-my-word" data-key="${escapeHtml(key)}" aria-pressed="${e.hidden}" aria-label="${escapeHtml(e.text)}: ${stateLabel}. Press to change." title="${stateLabel}">${e.hidden ? icon("lock") : ""}${escapeHtml(e.text)}</button>`;
          })
          .join("")
      : `<span class="my-words-quiet">No words yet</span>`;

  return `${renderSheetHead("My words", isFirstOpen ? undefined : "back")}
    <div class="plate my-words-card">
    <p class="my-words-sub">Paste your thesis title, places and names once. Talaris listens for them in every interview.</p>
    <label class="my-words-label" for="my-words-input">Separate with commas or new lines (up to 60)</label>
    <textarea id="my-words-input" class="my-words-input" data-field="my-words" spellcheck="false" placeholder="GCash, Brgy. San Roque, Ate Liwayway">${escapeHtml(raw)}</textarea>
    <div class="my-words-tags" aria-label="Words found">${tagsHtml}</div>
    <p class="my-words-hint">${icon("lock")} A locked name reads [name] in saved and copied text, and proof clips are silent there. Only the name as typed is found. Review and a copied interview folder keep it. Press a word to change it.</p>
    </div>
    <div class="my-words-mode">
      <span>A word that sounds like yours</span>
      <div class="mode-toggle" role="group" aria-label="A word that sounds like yours">
        <button type="button" class="seg-btn${mode === "hear" ? " seg-active" : ""}" data-action="set-my-words-mode" data-mode="hear" aria-pressed="${mode === "hear"}">Hear each one</button>
        <button type="button" class="seg-btn${mode === "auto" ? " seg-active" : ""}" data-action="set-my-words-mode" data-mode="auto" aria-pressed="${mode === "auto"}">Change by itself</button>
      </div>
    </div>
    <div class="my-words-actions">
      <button type="button" class="btn btn-primary" data-action="save-my-words">${saveLabel}</button>
      ${isFirstOpen ? `<button type="button" class="btn" data-action="skip-my-words">Later</button>` : ""}
    </div>`;
}

/** Shown when the next interview could not be turned into text. */
export function renderNoSpeechFile(snapshot: AppSnapshotDto): string {
  if (snapshot.selected_speech_ready || snapshot.speech_files_checking) return "";
  const way = selectedWay(snapshot);
  const custom = !way && snapshot.selected_model;
  const anyAdded = SPEECH_FILES.some((f) => speechFileAdded(snapshot, f.choice));
  const title = custom
    ? `The ${custom} speech model is not added`
    : way && anyAdded
      ? `The ${way.name} speech file is not added`
      : "No speech file yet";
  const [action, label] = custom ? ["go-models", "Speech model"] : ["go-speech-files", "Speech files"];
  return `<div class="plate plate-stack">
    <div class="row">
      <div class="grow">
        <span class="row-title">${escapeHtml(title)}</span>
        <span class="row-sub">Recordings are kept. Add one to get text.</span>
      </div>
      <button class="btn btn-sm" data-action="${action}">${label}</button>
    </div>
  </div>`;
}

export function renderSettingsPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const s = snapshot.settings;
  const mode: QueueMode = s.mode;
  const notesName = s.notes_folder ? s.notes_folder.split(/[\\/]/).pop() || s.notes_folder : "Choose folder";
  const engineState = snapshot.engine_ready ? "Found" : "Choose file";

  const wakeError =
    ui.shortcutError && ui.capturingShortcut !== "mark"
      ? `<span class="row-error">${icon("triangle-alert")}${escapeHtml(ui.shortcutError)}</span>`
      : "";
  const markError =
    ui.shortcutError && ui.capturingShortcut === "mark"
      ? `<span class="row-error">${icon("triangle-alert")}${escapeHtml(ui.shortcutError)}</span>`
      : "";

  const micLabel = s.input_device?.trim() || "Windows default";
  const micSub = ui.micTestMessage ?? micLabel;
  const jobsBytes = snapshot.jobs_bytes ?? 0;

  return `${renderSheetHead("Settings")}
    <div class="plate plate-stack">
      <button class="row" data-action="go-help">
        ${icon("circle-help")}
        <div class="grow">
          <span class="row-title">Help and practice</span>
          <span class="row-sub">Your next step, the keys, a sample interview</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>
    <p class="section-label">Microphone</p>
    <div class="plate plate-stack">
      <button class="row" data-action="menu-mic">
        <div class="grow">Input device</div>
        <span class="row-value">${escapeHtml(micLabel)}</span>
        <span class="row-chevron">${icon("chevron-down")}</span>
      </button>
      <div class="row">
        <div class="grow">
          <span class="row-title">Check microphone</span>
          <span class="row-sub">${escapeHtml(micSub)}</span>
          ${renderMicTestMeter(ui)}
          ${microphoneBlocked(micSub) ? `<div class="mic-device-list"><button class="btn btn-sm" data-action="open-microphone-settings">Open microphone settings</button></div>` : ""}
          ${renderOtherMicrophones(snapshot, ui)}
        </div>
        ${renderMicTestButton(ui, 'data-action="test-mic"', "btn btn-sm")}
      </div>
    </div>
    <p class="section-label">Shortcuts</p>
    <div class="plate plate-stack">
      <div class="row shortcut-row">
        <div class="grow">
          <span class="row-title">Show or hide Talaris</span>
          ${wakeError}
        </div>
        <button class="btn btn-sm" data-action="capture-shortcut" data-which="wake">${escapeHtml(ui.capturingShortcut === "wake" ? "Press keys" : s.wake_shortcut)}</button>
      </div>
      <div class="row shortcut-row">
        <div class="grow">
          <span class="row-title">Mark a moment</span>
          ${markError}
        </div>
        <button class="btn btn-sm" data-action="capture-shortcut" data-which="mark">${escapeHtml(ui.capturingShortcut === "mark" ? "Press keys" : s.mark_shortcut)}</button>
      </div>
    </div>
    <p class="section-label">Transcription</p>
    <div class="plate plate-stack">
      <button class="row" data-action="go-listening">
        <div class="grow">
          <span class="row-title">Listening</span>
          <span class="row-sub">${escapeHtml(listeningSummaryText(s))}</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="go-my-words">
        <div class="grow">
          <span class="row-title">My words</span>
          <span class="row-sub">${escapeHtml(myWordsSummaryText(s))}</span>
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
      <button class="row" data-action="go-speech-files">
        <div class="grow">Speech files</div>
        <span class="row-value">${escapeHtml(speechFilesSummary(snapshot))}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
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
        <span class="row-value">${escapeHtml(formatBytes(jobsBytes))}</span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>
    </div>
    <p class="section-label">Appearance</p>
    <div class="plate plate-stack">
      <div class="row">
        <div class="grow">
          <span class="row-title">Liquid glass</span>
          <span class="row-sub">${ui.solid ? "Surfaces stay solid: no graphics acceleration" : s.desktop_glass ? "Bend the desktop behind the panel" : "Uses the frosted window instead"}</span>
        </div>
        <div class="mode-toggle" role="group" aria-label="Liquid glass">
          <button class="seg-btn${s.desktop_glass ? " seg-active" : ""}" data-action="set-desktop-glass" data-enabled="true" aria-pressed="${s.desktop_glass}">On</button>
          <button class="seg-btn${!s.desktop_glass ? " seg-active" : ""}" data-action="set-desktop-glass" data-enabled="false" aria-pressed="${!s.desktop_glass}">Off</button>
        </div>
      </div>
    </div>`;
}

export function renderModelsPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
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
      const reading =
        snapshot.speech_files_checking && (m.name === "Small" || m.name === "Large v3 Turbo");
      return `<div class="panel-model-row">${body}${reading ? `<span class="row-value">Checking</span>` : `<button class="btn btn-sm" data-action="import-model">Add file</button>`}</div>`;
    })
    .join("");

  return `${renderSheetHead("Speech model", "back")}
    <div class="plate plate-stack" role="radiogroup" aria-label="Speech model">${rows}</div>
    ${renderSpeechFileError(ui)}
    <p class="footnote">Larger models hear more and use more memory.</p>`;
}

export function renderHelpPage(snapshot: AppSnapshotDto): string {
  const hasJobs = snapshot.jobs.length > 0;
  const nextLabel = hasJobs ? "Open Interviews" : "Record an interview";
  const nextAction = hasJobs ? "go-list-tab" : "go-record-tab";
  const keysHtml = HELP_KEYS.map(
    (item) => `<div class="row">
      <div class="grow">${escapeHtml(item.label)}</div>
      <kbd>${escapeHtml(item.key)}</kbd>
    </div>`,
  ).join("");

  return `${renderSheetHead("Help", "back")}
    <p class="section-label">Your next step</p>
    <div class="welcome-actions">
      <button class="btn btn-primary" data-action="${nextAction}">${escapeHtml(nextLabel)}</button>
    </div>
    <p class="section-label">Keys while checking</p>
    <div class="plate plate-stack help-keys">${keysHtml}</div>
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
    </div>`;
}

export function renderStoragePage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  const installedModelsBytes = ui.models
    .filter((m) => m.installed)
    .reduce((sum, m) => sum + m.size, 0);
  const interviewsBytes = snapshot.jobs_bytes ?? 0;
  const interviewsCount = snapshot.jobs.length;
  const totalBytes = interviewsBytes + installedModelsBytes;
  const interviewsPct = totalBytes > 0 ? Math.round((interviewsBytes / totalBytes) * 100) : 0;
  const modelsPct = totalBytes > 0 ? Math.round((installedModelsBytes / totalBytes) * 100) : 0;

  return `${renderSheetHead("Storage", "back")}
    ${renderEncryptionStatus(snapshot.protection ?? NO_PROTECTION)}
    <div class="storage-total">
      <h2 class="big-stat">${escapeHtml(formatBytes(totalBytes))}</h2>
      <p class="big-sub">Everything Talaris keeps on this PC</p>
    </div>
    <div class="plate plate-stack">
      <div class="row">
        <div class="grow">
          <span class="row-title">Interviews</span>
          <span class="row-sub">${escapeHtml(pluralize(interviewsCount, "interview"))} stored locally</span>
          <div class="memory panel-model-mem"><i style="width:${interviewsPct}%"></i></div>
        </div>
        <span class="row-value">${escapeHtml(formatBytes(interviewsBytes))}</span>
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

export function renderRecoveryKeyPage(snapshot: AppSnapshotDto, ui: PanelUiState): string {
  return `${renderSheetHead("Recovery key", "back")}
    ${renderRecoveryKey(snapshot.protection ?? NO_PROTECTION, ui.protection ?? createProtectionUi())}`;
}
