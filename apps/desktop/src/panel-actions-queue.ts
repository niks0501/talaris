import { api } from "./api";
import { render, setSnapshot, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";

export async function onOpenJob(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const jobId = el.dataset.jobId;
  if (!jobId) return;
  ui.selectedJobId = jobId;
  ui.selectedDetail = null;
  ui.copyFailedMessage = null;
  ui.tab = "list";
  ui.sub = ["item"];
  render();
  return;
}

export async function onEnqueueJob(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const jobId = el.dataset.jobId;
  if (!jobId) return;
  try {
    setSnapshot(await api.enqueueTranscription(jobId));
  } catch (e) {
    ui.problemMessage = String(e);
    render();
  }
  return;
}

export async function onQueuePause(): Promise<void> {
  setSnapshot(await api.pauseQueue());
  return;
}

export async function onQueueResume(state: PanelState): Promise<void> {
  const { ui } = state;
  try {
    setSnapshot(await api.resumeQueue());
  } catch (e) {
    ui.problemMessage = String(e);
    render();
  }
  return;
}

export async function onQueueCancel(): Promise<void> {
  setSnapshot(await api.cancelQueue());
  showToast({ message: "Stopped. The audio is kept", iconName: "circle-check" });
  return;
}
