import logoDark from "../../../assets/brand/talaris-logo-dark.svg";
import logoLight from "../../../assets/brand/talaris-logo.svg";
import { open, save } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { applyAppearance } from "./appearance";
import { bendGlass } from "./glass";
import {
  activeWordIndexAtMs,
  clampSelectionToSameSpeaker,
  firstUnclearRangeInTurn,
  highlightForTurn,
  nextUnlockedKeyMoment,
  replayWindowMs,
  resolveCheckQuoteKey,
  resumeTurnIndex,
  turnNeedsSpeaker,
  turnWords,
} from "./check-quotes";
import {
  type ReviewMenuKind,
  type ReviewToast,
  type ReviewUiState,
  highlightRestoreMeta,
  renderReviewHtml,
} from "./review-view";
import { PRACTICE_JOB_ID, TIP_IDS, createPracticeDetail, withTipSeen } from "./practice";
import type { AppSnapshotDto, ExportFormat } from "./types";

const rootEl = document.getElementById("review-root");
if (!rootEl) throw new Error("Missing #review-root");
const root: HTMLElement = rootEl;

let snapshot: AppSnapshotDto | null = null;
let toastTimer: number | null = null;
let playTimer: number | null = null;
let previewSeq = 0;
let undoAction: (() => Promise<void>) | null = null;
const initializedAiJobs = new Set<string>();
const playPositions = new Map<string, number>();
const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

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
  whoOpen: false,
  isPractice: false,
  fixWordsEnabled: true,
  fixTurnIndex: null,
  fixDraftText: undefined,
  selectedWordRange: null,
  heardTurns: new Set<number>(),
  suggestedLabels: [],
  askingWhoForTurn: null,
  audioLengthWarning: null,
  selectedAiHighlights: new Set<number>(),
  redactions: [],
  aiPreviewText: "",
  aiPreviewReady: false,
  aiPreviewStatus: "",
  aiCopyFailedText: null,
  copyFailedText: null,
  menu: null,
  menuStyle: "",
  deleteDialogOpen: false,
  toast: null,
  errorMessage: null,
};

function clearToast(): void {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  ui.toast = null;
  undoAction = null;
}

function showToast(toast: ReviewToast, undo?: () => Promise<void>): void {
  clearToast();
  ui.toast = toast;
  undoAction = undo ?? null;
  toastTimer = window.setTimeout(() => {
    clearToast();
    render();
  }, 5000);
  render();
}

function showError(msg: string | null): void {
  ui.errorMessage = msg;
  render();
}

function stopPlaybackTicker(): void {
  if (playTimer !== null) {
    window.clearInterval(playTimer);
    playTimer = null;
  }
  ui.isListening = false;
  ui.activeWordIndex = null;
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

function startPlaybackTicker(startMs: number, stopAfterMs?: number): void {
  stopPlaybackTicker();
  ui.isListening = true;
  ui.activePlayMs = Math.max(0, startMs);
  ui.activeTurnIndex = findTurnAtMs(ui.activePlayMs);
  const startedAt = Date.now();
  const initialMs = ui.activePlayMs;
  const maxDuration = ui.detail?.duration_ms ?? 0;

  render();
  scrollActiveTurnIntoView();

  playTimer = window.setInterval(() => {
    if (!ui.isListening || !ui.detail) {
      stopPlaybackTicker();
      return;
    }
    const elapsed = Date.now() - startedAt;
    const nextMs = initialMs + elapsed;
    if ((stopAfterMs !== undefined && elapsed >= stopAfterMs) || (maxDuration > 0 && nextMs >= maxDuration)) {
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
      scrollActiveTurnIntoView();
    }
    if (wordChanged) {
      root.querySelectorAll<HTMLElement>(".rev-word").forEach((node) => {
        node.classList.toggle("is-now", Number(node.dataset.wordIndex) === ui.activeWordIndex);
      });
    }
  }, 80);
}

function invalidateAiPreview(reason = "Selection changed. Update preview before copying."): void {
  previewSeq += 1;
  ui.aiPreviewText = "";
  ui.aiPreviewReady = false;
  ui.aiPreviewStatus = reason;
}

function syncAiSelection(): void {
  if (!ui.detail) return;
  const checked = ui.detail.highlights.filter((h) => h.checked);
  const valid = new Set(checked.map((h) => h.index));
  ui.selectedAiHighlights = new Set([...ui.selectedAiHighlights].filter((i) => valid.has(i)));
  if (!initializedAiJobs.has(ui.detail.job_id)) {
    initializedAiJobs.add(ui.detail.job_id);
    for (const h of checked) ui.selectedAiHighlights.add(h.index);
  }
}

function render(): void {
  if (!snapshot) return;
  const active = document.activeElement as HTMLElement | null;
  const focusId = active?.id || null;
  const focusAction = active?.dataset.action || null;
  const prevScroll = root.querySelector<HTMLElement>(".rev-scroll")?.scrollTop ?? 0;

  root.classList.toggle("has-side", Boolean(ui.helpOpen || (ui.aiOpen && ui.view === "detail")));
  root.innerHTML = renderReviewHtml(snapshot, ui, { light: logoLight, dark: logoDark });

  const nextScroll = root.querySelector<HTMLElement>(".rev-scroll");
  if (nextScroll && prevScroll > 0) nextScroll.scrollTop = prevScroll;

  if (!document.documentElement.classList.contains("solid")) {
    bendGlass(root, { overText: true });
  }

  if (focusId) {
    document.getElementById(focusId)?.focus({ preventScroll: true });
  } else if (focusAction) {
    root.querySelector<HTMLElement>(`[data-action="${focusAction}"]`)?.focus({ preventScroll: true });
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
  const hl = highlightForTurn(ui.detail, turn);
  try {
    ui.suggestedLabels = await api.suggestLabels(hl?.text ?? turn.text, hl?.labels ?? []);
  } catch {
    ui.suggestedLabels = [];
  }
}

async function replayTurnWithPreRoll(turnIndex: number): Promise<void> {
  if (!ui.detail || !ui.detail.has_audio) return;
  const turn = ui.detail.turns.find((t) => t.index === turnIndex);
  if (!turn) return;
  const hl = highlightForTurn(ui.detail, turn);
  const words = turnWords(ui.detail, turn);
  const rangeFirst = hl?.first ?? ui.selectedWordRange?.first ?? turn.first_word;
  const rangeLast = hl?.last ?? ui.selectedWordRange?.last ?? turn.last_word;
  const startWord = words.find((w) => w.index === rangeFirst) ?? words[0];
  const endWord = [...words].reverse().find((w) => w.index === rangeLast) ?? words[words.length - 1];
  const win = replayWindowMs(
    startWord?.start_ms ?? turn.start_ms,
    endWord?.end_ms ?? turn.end_ms,
    ui.detail.duration_ms,
  );
  ui.heardTurns?.add(turnIndex);
  if (hl && !hl.heard && !ui.isPractice) {
    try {
      ui.detail = await api.setHighlightHeard(ui.detail.job_id, hl.index, true);
    } catch {
      // Keep session heard state even if offline persistence fails.
    }
  }
  if (ui.isPractice) {
    startPlaybackTicker(win.startMs, win.durationMs);
    return;
  }
  try {
    await api.playRange(ui.detail.job_id, win.startMs, win.endMs);
    startPlaybackTicker(win.startMs, win.durationMs);
  } catch (e) {
    showError(String(e));
  }
}

async function lockTurnOrReplay(turnIndex: number): Promise<void> {
  if (!ui.detail || !ui.detail.has_audio) return;
  const turn = ui.detail.turns.find((t) => t.index === turnIndex);
  if (!turn) return;
  const hl = highlightForTurn(ui.detail, turn);
  const heard = Boolean(hl?.heard || ui.heardTurns?.has(turnIndex));
  if (!heard) {
    await replayTurnWithPreRoll(turnIndex);
    return;
  }
  if (turnNeedsSpeaker(turn)) {
    ui.askingWhoForTurn = turnIndex;
    render();
    return;
  }
  const first = hl?.first ?? ui.selectedWordRange?.first ?? turn.first_word;
  const last = hl?.last ?? ui.selectedWordRange?.last ?? turn.last_word;
  if (ui.isPractice) {
    if (hl) {
      hl.checked = true;
      hl.heard = true;
    } else {
      ui.detail.highlights.push({
        index: ui.detail.highlights.length,
        first,
        last,
        checked: true,
        heard: true,
        labels: [],
        note: "",
        hidden: [],
        text: turn.text,
        speaker: turn.speaker,
        participant_code: turn.participant_code,
        time_range: `${Math.floor(turn.start_ms / 1000)}s`,
      });
    }
    showToast({ message: "Practice quote locked for this session.", iconName: "circle-check" });
    return;
  }
  try {
    invalidateAiPreview();
    if (hl) {
      ui.detail = await api.setHighlightChecked(ui.detail.job_id, hl.index, true);
    } else {
      ui.detail = await api.addHighlight(ui.detail.job_id, first, last, true);
    }
    ui.askingWhoForTurn = null;
    syncAiSelection();
    await refreshSuggestionsForTurn(turnIndex);
    showToast({ message: "Quote locked.", iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
}

function openFixEditorForTurn(turnIndex: number, preselectWord?: number): void {
  if (!ui.detail || !ui.detail.has_audio || !(ui.fixWordsEnabled ?? true)) return;
  const turn = ui.detail.turns.find((t) => t.index === turnIndex);
  if (!turn) return;
  ui.selectedTurnIndex = turnIndex;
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

async function selectJob(jobId: string, jumpToResume = false): Promise<void> {
  try {
    ui.errorMessage = null;
    if (ui.detail && !ui.isPractice) {
      playPositions.set(ui.detail.job_id, ui.activePlayMs);
    }
    stopPlaybackTicker();
    if (!ui.isPractice) api.stopPlayback().catch(() => {});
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
      render();
      return;
    }
    ui.isPractice = false;
    if (ui.selectedJobId !== jobId) {
      ui.selectedAiHighlights.clear();
      invalidateAiPreview("Choose checked quotes, then update the preview.");
      ui.aiCopyFailedText = null;
      ui.copyFailedText = null;
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      ui.whoOpen = false;
      ui.fixTurnIndex = null;
      ui.fixDraftText = undefined;
      ui.selectedWordRange = null;
      ui.heardTurns = new Set<number>();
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
    syncAiSelection();
    if (jumpToResume) {
      const targetTurn = resumeTurnIndex(detail);
      if (targetTurn !== null) {
        ui.selectedTurnIndex = targetTurn;
        await refreshSuggestionsForTurn(targetTurn);
      }
    }
    render();
    if (jumpToResume && ui.selectedTurnIndex !== null) {
      root
        .querySelector<HTMLElement>(`.rev-turn[data-turn-index="${ui.selectedTurnIndex}"]`)
        ?.scrollIntoView({ behavior: reducedMotionQuery.matches ? "auto" : "smooth", block: "center" });
    }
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

async function previewAi(): Promise<void> {
  if (!ui.detail) return;
  const reqJob = ui.detail.job_id;
  const chosen = [...ui.selectedAiHighlights];
  if (chosen.length === 0) {
    invalidateAiPreview("Select at least one checked quote first.");
    render();
    return;
  }
  const seq = ++previewSeq;
  try {
    const pack = await api.previewPromptPack(reqJob, chosen, ui.redactions);
    if (seq !== previewSeq || ui.detail?.job_id !== reqJob) return;
    ui.aiPreviewText = pack;
    ui.aiPreviewReady = true;
    ui.aiPreviewStatus = "Preview ready.";
    ui.aiCopyFailedText = null;
    ui.errorMessage = null;
    render();
  } catch (e) {
    if (seq !== previewSeq) return;
    invalidateAiPreview(String(e));
    render();
  }
}

async function handleAction(action: string, el: HTMLElement): Promise<void> {
  if (!snapshot) return;

  if (action === "toggle-help") {
    ui.menu = null;
    ui.helpOpen = !ui.helpOpen;
    if (ui.helpOpen) {
      ui.aiOpen = false;
      ui.matchAsideOpen = false;
    }
    render();
    return;
  }

  if (action === "toggle-match-aside") {
    ui.menu = null;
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
        ui.detail = await api.undoAppliedWordMatch(ui.detail.job_id, matchId);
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
        showToast({ message: "Imported. Transcribing now", iconName: "circle-check" });
      } catch (e) {
        showError(String(e));
      }
    }
    return;
  }

  if (action === "go-list") {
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

  if (action === "next-key-moment") {
    if (!ui.detail) return;
    const next = nextUnlockedKeyMoment(ui.detail, ui.selectedTurnIndex, true);
    if (next) {
      ui.selectedTurnIndex = next.turn_index;
      ui.fixingBoundary = false;
      ui.selectedWordRange = null;
      await refreshSuggestionsForTurn(next.turn_index);
      render();
      root
        .querySelector<HTMLElement>(`.rev-turn[data-turn-index="${next.turn_index}"]`)
        ?.scrollIntoView({ behavior: reducedMotionQuery.matches ? "auto" : "smooth", block: "center" });
    }
    return;
  }

  if (action === "jump-pin") {
    if (!ui.detail || !ui.detail.has_audio) return;
    const turnIdx = Number(el.dataset.turnIndex);
    const offsetMs = Number(el.dataset.offsetMs ?? 0);
    if (!Number.isNaN(turnIdx)) {
      ui.selectedTurnIndex = turnIdx;
      ui.fixingBoundary = false;
      await refreshSuggestionsForTurn(turnIdx);
      await replayTurnWithPreRoll(turnIdx);
    } else if (!ui.isPractice) {
      await api.replayMark(ui.detail.job_id, offsetMs).catch((e) => showError(String(e)));
      startPlaybackTicker(Math.max(0, offsetMs - 5000), 10_000);
    }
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
      invalidateAiPreview();
      ui.detail = await api.replaceWords(ui.detail.job_id, turn.first_word, turn.last_word, nextText);
      const fixIndex = Math.max(0, (ui.detail.fixes?.length ?? 1) - 1);
      const jobId = ui.detail.job_id;
      ui.fixTurnIndex = null;
      ui.fixDraftText = undefined;
      ui.heardTurns?.delete(turnIdx);
      showToast(
        {
          message: "Words saved. Listen again before locking.",
          iconName: "rotate-ccw",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          invalidateAiPreview();
          ui.detail = await api.undoFix(jobId, fixIndex);
          clearToast();
          render();
        },
      );
      await replayTurnWithPreRoll(turnIdx);
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "undo-fix") {
    if (!ui.detail) return;
    const fixIdx = Number(el.dataset.fixIndex);
    if (Number.isNaN(fixIdx)) return;
    try {
      invalidateAiPreview();
      ui.detail = await api.undoFix(ui.detail.job_id, fixIdx);
      showToast({ message: "First words restored.", iconName: "rotate-ccw" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "lock-turn") {
    const turnIdx = Number(el.dataset.turnIndex);
    if (!Number.isNaN(turnIdx)) await lockTurnOrReplay(turnIdx);
    return;
  }

  if (action === "unlock-highlight") {
    if (!ui.detail) return;
    const hlIdx = Number(el.dataset.highlightIndex);
    try {
      invalidateAiPreview();
      ui.detail = await api.setHighlightChecked(ui.detail.job_id, hlIdx, false);
      syncAiSelection();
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
      let hl = highlightForTurn(ui.detail, turn);
      if (!hl) {
        const first = ui.selectedWordRange?.first ?? turn.first_word;
        const last = ui.selectedWordRange?.last ?? turn.last_word;
        ui.detail = await api.addHighlight(ui.detail.job_id, first, last, false);
        hl = highlightForTurn(ui.detail, turn);
      }
      if (!hl) return;
      ui.detail = await api.moveQuoteLabel(ui.detail.job_id, hl.index, null, label);
      await refreshSuggestionsForTurn(turnIdx);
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

  if (action === "open-folder") {
    ui.menu = null;
    await api.openJobFolder().catch((e) => showError(String(e)));
    return;
  }

  if (action === "export-portable") {
    ui.menu = null;
    if (!ui.detail) return;
    const dest = await open({ directory: true });
    if (typeof dest !== "string") return;
    try {
      const msg = await api.exportPortableJob(ui.detail.job_id, dest);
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
      ui.selectedAiHighlights.clear();
      invalidateAiPreview();
      showToast({ message: "Interview deleted.", iconName: "trash-2" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "select-turn") {
    const idx = Number(el.dataset.turnIndex);
    ui.menu = null;
    if (!(snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewQuote)) {
      const next = withTipSeen(snapshot.settings, TIP_IDS.reviewQuote);
      snapshot.settings = next;
      void api.saveSettings(next).catch(() => {});
    }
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

  if (action === "remove-highlight") {
    if (!ui.detail) return;
    const hlIdx = Number(el.dataset.highlightIndex);
    const hl = ui.detail.highlights.find((h) => h.index === hlIdx);
    if (!hl) return;
    const saved = { ...hl };
    const jobId = ui.detail.job_id;
    try {
      invalidateAiPreview();
      ui.detail = await api.removeHighlight(jobId, hlIdx);
      syncAiSelection();
      showToast(
        {
          message: "Quote removed.",
          iconName: "rotate-ccw",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          invalidateAiPreview();
          ui.detail = await api.restoreHighlight(
            jobId,
            saved.index,
            saved.first,
            saved.last,
            saved.checked,
            highlightRestoreMeta(saved),
          );
          syncAiSelection();
          clearToast();
          render();
        },
      );
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "play-turn" || action === "play-start") {
    if (!ui.detail || !ui.detail.has_audio) return;
    if (action === "play-turn") {
      const turnIdx = Number(el.dataset.turnIndex);
      if (!Number.isNaN(turnIdx)) {
        await replayTurnWithPreRoll(turnIdx);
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
      invalidateAiPreview();
      ui.detail = await api.moveWords(jobId, turnIdx, direction, 1);
      showToast(
        {
          message: direction === "next" ? "Moved last word down." : "Moved first word back.",
          iconName: "rotate-ccw",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          invalidateAiPreview();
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

  if (action === "quote-turn") {
    if (!ui.detail) return;
    const turnIdx = Number(el.dataset.turnIndex);
    const turn = ui.detail.turns.find((t) => t.index === turnIdx);
    if (!turn) return;
    if (ui.isPractice) {
      const nextIdx = ui.detail.highlights.length;
      ui.detail.highlights.push({
        index: nextIdx,
        first: turn.first_word,
        last: turn.last_word,
        checked: false,
        text: turn.text,
        speaker: turn.speaker,
        participant_code: turn.participant_code,
        time_range: `${Math.floor(turn.start_ms / 1000)}s`,
      });
      showToast({ message: "Practice quote saved only in this session.", iconName: "quote" });
      return;
    }
    try {
      invalidateAiPreview();
      ui.detail = await api.addHighlight(ui.detail.job_id, turn.first_word, turn.last_word, false);
      showToast({ message: "Quote added. Listen, then tick it to copy.", iconName: "bookmark" });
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
      invalidateAiPreview();
      ui.detail = await api.setHighlightChecked(jobId, hlIdx, !prevChecked);
      syncAiSelection();
      showToast(
        {
          message: !prevChecked ? "Quote marked checked." : "Quote unchecked.",
          iconName: "circle-check",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          invalidateAiPreview();
          ui.detail = await api.setHighlightChecked(jobId, hlIdx, prevChecked);
          syncAiSelection();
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
    const hlIdx = Number(el.dataset.highlightIndex);
    try {
      const q = await api.getCodedQuote(ui.detail.job_id, hlIdx);
      const res = await api.copyPrivately(q);
      if (res.ok) {
        ui.copyFailedText = null;
        showToast({ message: "Copied coded quote.", iconName: "copy" });
      } else {
        ui.copyFailedText = q;
        showToast({ message: "Copy failed. Quote stays visible above.", iconName: "triangle-alert", isError: true });
      }
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "dismiss-copy-fallback") {
    ui.copyFailedText = null;
    render();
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
    try {
      invalidateAiPreview();
      ui.detail = await api.assignSpeaker(jobId, turn.first_word, turn.last_word, speaker);
      showToast(
        {
          message: `Speaker changed to ${speaker ?? "Unlabelled"}.`,
          iconName: "circle-check",
          actionLabel: "Undo",
          actionId: "toast-undo",
        },
        async () => {
          invalidateAiPreview();
          ui.detail = await api.assignSpeaker(jobId, turn.first_word, turn.last_word, prevSpeaker);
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
      invalidateAiPreview();
      ui.detail = await api.setParticipantCode(ui.detail.job_id, label, input.value.trim());
      showToast({ message: `Saved code for ${label}.`, iconName: "circle-check" });
    } catch (e) {
      showError(String(e));
    }
    return;
  }

  if (action === "toggle-ai") {
    ui.menu = null;
    ui.aiOpen = !ui.aiOpen;
    if (ui.aiOpen) {
      ui.matchAsideOpen = false;
      ui.helpOpen = false;
      syncAiSelection();
    }
    render();
    return;
  }

  if (action === "remove-redaction") {
    const idx = Number(el.dataset.index);
    ui.redactions.splice(idx, 1);
    invalidateAiPreview();
    render();
    return;
  }

  if (action === "preview-ai") {
    await previewAi();
    return;
  }

  if (action === "copy-ai") {
    if (!ui.aiPreviewReady || !ui.aiPreviewText) {
      showError("Update the preview before copying.");
      return;
    }
    const res = await api.copyPrivately(ui.aiPreviewText);
    if (res.ok) {
      ui.aiCopyFailedText = null;
      showToast({ message: "Copied for AI chat. Paste manually.", iconName: "copy" });
    } else {
      ui.aiCopyFailedText = ui.aiPreviewText;
      render();
    }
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
  if (focusWord === null || focusWord === anchor) return;
  const clamped = clampSelectionToSameSpeaker(ui.detail, anchor, focusWord);
  if (clamped) {
    ui.selectedWordRange = clamped;
    const hitTurn = ui.detail.turns.find(
      (t) => clamped.first >= t.first_word && clamped.first <= t.last_word,
    );
    if (hitTurn) ui.selectedTurnIndex = hitTurn.index;
    render();
  }
});

root.addEventListener("dblclick", (ev) => {
  const wordEl = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".rev-word");
  if (!wordEl || !ui.detail || !ui.detail.has_audio || !(ui.fixWordsEnabled ?? true)) return;
  const turnIdx = Number(wordEl.dataset.turnIndex);
  const wordIdx = Number(wordEl.dataset.wordIndex);
  if (!Number.isNaN(turnIdx) && !Number.isNaN(wordIdx)) {
    openFixEditorForTurn(turnIdx, wordIdx);
  }
});

root.addEventListener("input", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (target?.id === "rev-fix-input") {
    ui.fixDraftText = (target as HTMLTextAreaElement).value;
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
  if (target.dataset.aiHighlight !== undefined) {
    const idx = Number(target.dataset.aiHighlight);
    if (target.checked) ui.selectedAiHighlights.add(idx);
    else ui.selectedAiHighlights.delete(idx);
    invalidateAiPreview();
    render();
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
    ui.detail = await api.applyWordMatch(ui.detail.job_id, cur.first, cur.last, cur.entry);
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

root.addEventListener("keydown", (ev) => {
  const target = ev.target as HTMLElement | null;

  if (ev.key === "Enter" && target?.dataset.labelTurn !== undefined && ui.detail) {
    ev.preventDefault();
    const input = target as HTMLInputElement;
    const label = input.value.trim();
    const turnIdx = Number(target.dataset.labelTurn);
    const turn = ui.detail.turns.find((t) => t.index === turnIdx);
    if (label && turn) {
      input.value = "";
      void (async () => {
        let hl = highlightForTurn(ui.detail!, turn);
        if (!hl) {
          const first = ui.selectedWordRange?.first ?? turn.first_word;
          const last = ui.selectedWordRange?.last ?? turn.last_word;
          ui.detail = await api.addHighlight(ui.detail!.job_id, first, last, false);
          hl = highlightForTurn(ui.detail, turn);
        }
        if (hl) {
          ui.detail = await api.moveQuoteLabel(ui.detail!.job_id, hl.index, null, label);
          await refreshSuggestionsForTurn(turnIdx);
          render();
        }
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
        void replayTurnWithPreRoll(ui.fixTurnIndex);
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

  if (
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

  if (ev.key === "Enter" && target?.id === "rev-ai-redaction-input") {
    ev.preventDefault();
    const input = target as HTMLInputElement;
    const val = input.value.trim();
    if (val && !ui.redactions.includes(val)) {
      ui.redactions.push(val);
      invalidateAiPreview();
      input.value = "";
      render();
    }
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
    if (ui.aiOpen) {
      ui.aiOpen = false;
      render();
      return;
    }
    if (ui.helpOpen) {
      ui.helpOpen = false;
      render();
      return;
    }
    if (ui.selectedTurnIndex !== null) {
      ui.selectedTurnIndex = null;
      ui.fixingBoundary = false;
      render();
      return;
    }
    if (ui.isListening) {
      stopPlaybackTicker();
      api.stopPlayback().catch(() => {});
      render();
      return;
    }
  }

  if (ui.view === "detail" && ui.detail && ui.detail.has_raw_transcript && !ui.menu && !ui.deleteDialogOpen && !ui.whoOpen) {
    const inInput = /^(INPUT|TEXTAREA)$/.test(target?.tagName ?? "");
    const activeTurnIdx = ui.selectedTurnIndex;
    const activeTurn = activeTurnIdx !== null ? ui.detail.turns.find((t) => t.index === activeTurnIdx) : undefined;
    const activeHl = activeTurn ? highlightForTurn(ui.detail, activeTurn) : null;
    const nextMoment = nextUnlockedKeyMoment(ui.detail, activeTurnIdx, false);
    const keyAction = resolveCheckQuoteKey(ev.key, {
      ctrlOrMeta: ev.ctrlKey || ev.metaKey,
      shiftKey: ev.shiftKey,
      inInput,
      isFixInput: target?.id === "rev-fix-input",
      fixWordsEnabled: ui.fixWordsEnabled ?? true,
      hasNextKeyMoment: Boolean(nextMoment),
      isLocked: Boolean(activeHl?.checked),
      hasAudio: ui.detail.has_audio,
    });
    if (keyAction.type === "undo" && undoAction) {
      ev.preventDefault();
      void undoAction().catch((e) => showError(String(e)));
      return;
    }
    if (keyAction.type === "next_key_moment" && nextMoment) {
      ev.preventDefault();
      ui.selectedTurnIndex = nextMoment.turn_index;
      ui.fixingBoundary = false;
      ui.selectedWordRange = null;
      void refreshSuggestionsForTurn(nextMoment.turn_index).then(() => {
        render();
        root
          .querySelector<HTMLElement>(`.rev-turn[data-turn-index="${nextMoment.turn_index}"]`)
          ?.scrollIntoView({ behavior: reducedMotionQuery.matches ? "auto" : "smooth", block: "center" });
      });
      return;
    }
    if (activeTurn && activeTurnIdx !== null) {
      if (keyAction.type === "replay") {
        ev.preventDefault();
        void replayTurnWithPreRoll(activeTurnIdx);
        return;
      }
      if (keyAction.type === "lock_or_play") {
        ev.preventDefault();
        void lockTurnOrReplay(activeTurnIdx);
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
        const baseFirst = activeHl?.first ?? ui.selectedWordRange?.first ?? activeTurn.first_word;
        const baseLast = activeHl?.last ?? ui.selectedWordRange?.last ?? activeTurn.last_word;
        const nextLast = Math.max(baseFirst, Math.min(activeTurn.last_word, baseLast + keyAction.delta));
        ui.selectedWordRange = { first: baseFirst, last: nextLast };
        ui.heardTurns?.delete(activeTurnIdx);
        render();
        return;
      }
      if (keyAction.type === "move_turn") {
        const nextIdx = activeTurnIdx + keyAction.delta;
        if (ui.detail.turns.some((t) => t.index === nextIdx)) {
          ev.preventDefault();
          ui.selectedTurnIndex = nextIdx;
          ui.fixingBoundary = false;
          ui.selectedWordRange = null;
          void refreshSuggestionsForTurn(nextIdx).then(() => {
            render();
            root
              .querySelector<HTMLElement>(`.rev-turn[data-turn-index="${nextIdx}"]`)
              ?.scrollIntoView({ behavior: reducedMotionQuery.matches ? "auto" : "smooth", block: "center" });
          });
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

async function init(): Promise<void> {
  snapshot = await api.getSnapshot();
  await api.onStateChanged((next) => {
    snapshot = next;
    if (ui.detail && !ui.isPractice) {
      const updated = next.jobs.find((j) => j.job_id === ui.detail!.job_id);
      if (!updated) {
        ui.detail = null;
        ui.selectedJobId = null;
        ui.view = "list";
        ui.aiOpen = false;
        stopPlaybackTicker();
      } else if (updated.has_raw_transcript && !ui.detail.has_raw_transcript) {
        selectJob(updated.job_id).catch(() => {});
        return;
      }
    }
    render();
  });
  await api.onSelectJob((jobId) => {
    selectJob(jobId).catch(() => {});
  });

  const params = new URLSearchParams(window.location.search);
  const initialJob = params.get("job");
  if (initialJob) {
    await selectJob(initialJob);
  } else {
    render();
  }
}

applyAppearance();
init().catch((e) => showError(String(e)));
