import { api } from "./api";
import { TIP_IDS, withTipSeen } from "./practice";
import {
  dropPassage,
  goNext,
  goToTurn,
  playPassage,
  refreshSuggestionsForTurn,
  startPlaybackTicker,
  stopPlaybackTicker,
  tabOn,
} from "./review-listening";
import { render, showError, showToast } from "./review-screen";
import { playPositions, type ReviewState } from "./review-state";
import { open } from "@tauri-apps/plugin-dialog";

export async function onNextPassage(): Promise<void> {
  await tabOn();
  return;
}

export async function onCheckSpots(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.checkingSpots = true;
  await goNext(null);
  return;
}

export async function onPlayPassage(): Promise<void> {
  await playPassage();
  return;
}

export async function onFindAudio(state: ReviewState): Promise<void> {
  const { ui } = state;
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

export async function onSelectTurn(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  const idx = Number(el.dataset.turnIndex);
  ui.menu = null;
  ui.hint = undefined;
  ui.hidingTurn = null;
  state.landed = false;
  state.tabReleased = false;
  if (ui.playingTurn != null && ui.playingTurn !== idx) {
    dropPassage();
    if (!ui.isPractice) void api.stopPlayback().catch(() => {});
  }
  if (!(state.snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewQuote)) {
    const next = withTipSeen(state.snapshot.settings, TIP_IDS.reviewQuote);
    state.snapshot.settings = next;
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

export async function onToggleFix(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.fixingBoundary = !ui.fixingBoundary;
  render();
  return;
}

export async function onPlayTurn(state: ReviewState, el: HTMLElement, action: string): Promise<void> {
  const { ui } = state;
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

export async function onReplayMark(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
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

export async function onReplayBoundary(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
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

export async function onPlayerToggle(state: ReviewState): Promise<void> {
  const { ui } = state;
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
