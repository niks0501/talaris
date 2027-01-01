import { plainError } from "./plain.ts";
import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import { TIP_IDS, withTipSeen } from "./practice";
import {
  dropPassage,
  goNext,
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
}

export async function onCheckSpots(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.checkingSpots = true;
  await goNext(null);
}

export async function onPlayPassage(): Promise<void> {
  await playPassage();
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
    showError("The sound file was not linked", plainError(e));
  }
}

export async function onSelectTurn(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  const idx = Number(el.dataset.turnIndex);
  ui.menu = null;
  delete ui.hint;
  ui.hidingTurn = null;
  state.landed = false;
  state.tabReleased = false;
  if (ui.playingTurn != null && ui.playingTurn !== idx) {
    dropPassage();
    if (!ui.isPractice) void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
  }
  if (!(state.snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewQuote)) {
    const next = withTipSeen(state.snapshot.settings, TIP_IDS.reviewQuote);
    state.snapshot.settings = next;
    void bestEffort(api.saveSettings(next), "A missed hint preference only repeats the hint.");
  }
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
      void api.setLastWord(ui.detail.job_id, turn.first_word).catch((e) => showError("Your place was not saved", plainError(e)));
    }
  }
  render();
}

export function onToggleFix(state: ReviewState): void {
  const { ui } = state;
  ui.fixingBoundary = !ui.fixingBoundary;
  render();
}

export async function onPlayStart(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!ui.detail || !ui.detail.has_audio) return;
  const startMs = 0;
  if (ui.isPractice) {
    startPlaybackTicker(startMs, 8_000);
    return;
  }
  try {
    await api.playFrom(ui.detail.job_id, startMs);
    startPlaybackTicker(startMs);
  } catch (e) {
    showError("The recording did not play", plainError(e));
  }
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
    showError("The recording did not play", plainError(e));
  }
}

export async function onPlayerToggle(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!ui.detail || !ui.detail.has_audio) return;
  if (ui.isListening) {
    if (!ui.isPractice) playPositions.set(ui.detail.job_id, ui.activePlayMs);
    stopPlaybackTicker();
    if (!ui.isPractice) await bestEffort(api.stopPlayback(), "Playback may already have stopped.");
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
      showError("The recording did not play", plainError(e));
    }
  }
}
