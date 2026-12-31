import { api } from "./api";
import { passageInHand } from "./check-quotes";
import { clearToast, render, showError, showToast } from "./review-screen";
import { root, type ReviewState } from "./review-state";

export async function onOpenWho(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  ui.whoOpen = true;
  render();
  return;
}

export async function onCloseWho(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.whoOpen = false;
  render();
  return;
}

export async function onSwapVoices(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  try {
    ui.detail = await api.swapVoices(ui.detail.job_id);
    showToast({ message: "Swapped the voices.", iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onPlayVoiceSample(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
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

export async function onSaveWho(state: ReviewState): Promise<void> {
  const { ui } = state;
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

export async function onAssignSpeaker(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const turnIdx = Number(el.dataset.turnIndex);
  const speaker = el.dataset.speaker || null;
  const turn = ui.detail.turns.find((t) => t.index === turnIdx);
  if (!turn) return;
  const prevSpeaker = turn.speaker;
  const jobId = ui.detail.job_id;
  ui.menu = null;
  // A new speaker can join turns together, which renumbers them, so the
  // words in hand are found again.
  const held = passageInHand(ui.detail, turnIdx, ui.selectedWordRange)!;
  const assign = async (name: string | null) => {
    ui.detail = await api.assignSpeaker(jobId, turn.first_word, turn.last_word, name);
    const now = ui.detail.turns.find((t) => held.first >= t.first_word && held.first <= t.last_word);
    ui.selectedTurnIndex = now?.index ?? null;
    ui.selectedWordRange = { first: held.first, last: held.last };
    ui.askingWhoForTurn = null;
  };
  try {
    await assign(speaker);
    showToast(
      {
        message: `Speaker changed to ${speaker ?? "Unlabelled"}.`,
        iconName: "circle-check",
        actionLabel: "Undo",
        actionId: "toast-undo",
      },
      async () => {
        await assign(prevSpeaker);
        clearToast();
        render();
      },
    );
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onSaveSpeakerCode(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!ui.detail) return;
  const label = el.dataset.speaker;
  const input = document.getElementById("rev-speaker-code-input") as HTMLInputElement | null;
  if (!label || !input) return;
  ui.menu = null;
  try {
    ui.detail = await api.setParticipantCode(ui.detail.job_id, label, input.value.trim());
    showToast({ message: `Saved code for ${label}.`, iconName: "circle-check" });
  } catch (e) {
    showError(String(e));
  }
  return;
}
