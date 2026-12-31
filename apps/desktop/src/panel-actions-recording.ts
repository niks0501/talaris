import { api, formatClock } from "./api";
import { refreshInputDevices, render, setSnapshot, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { importedMessage, parseStoppedPart } from "./panel-view";

export async function onStartRecord(state: PanelState, el: HTMLElement, action: string): Promise<void> {
  const { ui } = state;
  if (ui.recordTransitionInFlight || Date.now() < state.stopCooldownUntil) return;
  const partName = action === "record-part-2" ? el.dataset.partName : undefined;
  ui.recordTransitionInFlight = true;
  ui.problemMessage = null;
  ui.stoppedPart = null;
  ui.savedDismissed = true;
  ui.firstRunDismissed = true;
  render();
  try {
    const next = await api.startRecording(partName);
    setSnapshot(next);
  } catch (e) {
    ui.problemMessage = String(e);
    render();
  } finally {
    ui.recordTransitionInFlight = false;
    render();
  }
  return;
}

export async function onStopRecord(state: PanelState): Promise<void> {
  const { ui } = state;
  if (ui.recordTransitionInFlight || Date.now() < state.stopCooldownUntil) return;
  ui.recordTransitionInFlight = true;
  try {
    const next = await api.stopRecording();
    ui.savedDismissed = false;
    ui.stoppedPart = null;
    setSnapshot(next);
  } catch (e) {
    const msg = String(e);
    const stopped = parseStoppedPart(msg);
    if (stopped) {
      ui.stoppedPart = stopped;
    } else {
      ui.problemMessage = msg;
    }
    render();
  } finally {
    state.stopCooldownUntil = Date.now() + 700;
    ui.recordTransitionInFlight = false;
    render();
  }
  return;
}

export async function onChangeMic(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.stoppedPart = null;
  ui.problemMessage = null;
  ui.tab = "set";
  ui.sub = [];
  void refreshInputDevices();
  render();
  return;
}

export async function onMarkMoment(state: PanelState): Promise<void> {
  const { ui } = state;
  try {
    const next = await api.markMoment();
    setSnapshot(next);
    showToast({ message: `Moment marked at ${formatClock(next.recording.duration_ms)}`, iconName: "bookmark" });
  } catch (e) {
    ui.problemMessage = String(e);
    render();
  }
  return;
}

export async function onDismissProblem(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.problemMessage = null;
  render();
  return;
}

export async function onDismissRecovery(): Promise<void> {
  await api.dismissRecovery();
  setSnapshot(await api.getSnapshot());
  return;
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
      ui.problemMessage = String(e);
      render();
    }
  }
  return;
}
