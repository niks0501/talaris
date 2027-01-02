import { plain, plainError } from "./plain.ts";
import type { PanelAction } from "./panel-actions";
import { api, formatClock } from "./api";
import { refreshInputDevices, render, setSnapshot, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { importedMessage, parseStoppedPart } from "./panel-view";

export async function onStartRecord(state: PanelState, el: HTMLElement, action: PanelAction): Promise<void> {
  const { ui } = state;
  if (ui.recordTransitionInFlight || Date.now() < state.stopCooldownUntil) return;
  const partName = action === "record-part-2" ? el.dataset.partName : undefined;
  ui.recordTransitionInFlight = true;
  ui.problemMessage = null;
  ui.stoppedPart = null;
  ui.savedDismissed = true;
  ui.savedNotice = null;
  ui.savedNameDraft = "";
  ui.focusSavedName = false;
  ui.firstRunDismissed = true;
  render();
  try {
    const next = await api.startRecording(partName);
    setSnapshot(next);
  } catch (e) {
    ui.problemMessage = { heading: plain("Recording did not start"), message: plainError(e) };
    render();
  } finally {
    ui.recordTransitionInFlight = false;
    render();
  }
}

export async function onStopRecord(state: PanelState): Promise<void> {
  const { ui } = state;
  if (ui.recordTransitionInFlight || Date.now() < state.stopCooldownUntil) return;
  ui.recordTransitionInFlight = true;
  try {
    const next = await api.stopRecording();
    ui.savedDismissed = false;
    ui.savedNotice = null;
    ui.savedNameDraft = "";
    ui.focusSavedName = Boolean(next.recording.saved_job_id);
    ui.stoppedPart = null;
    setSnapshot(next);
  } catch (e) {
    const message = plainError(e);
    const stopped = parseStoppedPart(message.plain);
    if (stopped) {
      ui.stoppedPart = stopped;
    } else {
      ui.problemMessage = { heading: plain("Recording did not stop"), message };
    }
    render();
  } finally {
    state.stopCooldownUntil = Date.now() + 700;
    ui.recordTransitionInFlight = false;
    render();
  }
}

export function onChangeMic(state: PanelState): void {
  const { ui } = state;
  ui.stoppedPart = null;
  ui.problemMessage = null;
  ui.tab = "set";
  ui.sub = [];
  void refreshInputDevices();
  render();
}

export async function onMarkMoment(state: PanelState): Promise<void> {
  const { ui } = state;
  try {
    const next = await api.markMoment();
    setSnapshot(next);
    showToast({ message: `Moment marked at ${formatClock(next.recording.duration_ms)}`, iconName: "bookmark" });
  } catch (e) {
    ui.problemMessage = { heading: plain("The moment was not marked"), message: plainError(e) };
    render();
  }
}

export function onDismissProblem(state: PanelState): void {
  const { ui } = state;
  ui.problemMessage = null;
  render();
}

export async function onDismissRecovery(): Promise<void> {
  await api.dismissRecovery();
  setSnapshot(await api.getSnapshot());
}

export async function onRecoverJob(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!state.snapshot) return;
  const jobId = el.dataset.jobId;
  await api.dismissRecovery();
  if (jobId) {
    try {
      setSnapshot(await api.enqueueTranscription(jobId));
      showToast({ message: importedMessage(state.snapshot!, "Recovered"), iconName: "circle-check" });
    } catch (e) {
      ui.problemMessage = { heading: plain("The recording was not recovered"), message: plainError(e) };
      render();
    }
  }
}
