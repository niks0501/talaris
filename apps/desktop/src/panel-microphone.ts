import { api } from "./api";
import { bestEffort } from "./best-effort.ts";
import { micBarScale } from "./panel-settings";
import { refreshInputDevices, render, saveSettingsNow } from "./panel-screen";
import { state, ui } from "./panel-state";
import { plain, plainError } from "./plain.ts";
import type { Plain } from "./types";
import { TIP_IDS, withTipSeen } from "./practice";

const LISTENING = plain("Listening. Say a few words");
const NO_SOUND = plain("No sound yet. Try another microphone or check it is not muted.");

/** Rises on every start and end, so an answer for an older test is dropped. */
let run = 0;
let silentAfter: number | undefined;
let readEvery: number | undefined;
let reading = false;

function halt(): void {
  run += 1;
  window.clearTimeout(silentAfter);
  window.clearInterval(readEvery);
}

/** Leaves the words of a result on screen and takes the bar away. */
function showStopped(): void {
  halt();
  ui.micTestRunning = false;
  if (ui.micTestState === "listening") {
    ui.micTestState = "idle";
    ui.micTestMessage = null;
  } else if (ui.micTestState === "silent") {
    ui.micTestMessage = NO_SOUND;
  }
}

export function stopMicrophoneTest(): void {
  if (!ui.micTestRunning) return;
  showStopped();
  void bestEffort(api.stopMicTest(), "A closing panel ends the test itself.");
}

function fail(error: Plain): void {
  stopMicrophoneTest();
  ui.micTested = false;
  ui.micTestState = "failed";
  ui.micTestMessage = error;
  render();
}

async function readLevel(id: number): Promise<void> {
  if (reading) return;
  reading = true;
  try {
    const now = await api.readMicTest();
    if (id !== run) return;
    if (!now) {
      showStopped();
      render();
    } else if (now.failure) {
      fail(now.failure);
    } else {
      ui.micTestPeak = now.level;
      const bar = document.querySelector<HTMLElement>(".mic-meter > i");
      if (bar) bar.style.transform = micBarScale(now.level);
      if (now.heard && ui.micTestState !== "heard") {
        ui.micTested = true;
        ui.micTestState = "heard";
        ui.micTestMessage = plain("Talaris hears you");
        render();
      }
    }
  } catch (e) {
    if (id === run) fail(plainError(e));
  } finally {
    reading = false;
  }
}

/** Starts a test, or carries a running one over to the chosen microphone. */
export async function runMicrophoneTest(): Promise<void> {
  if (!state.snapshot) return;
  if (!(state.snapshot.settings.tips_seen ?? []).includes(TIP_IDS.setupMic)) {
    const next = withTipSeen(state.snapshot.settings, TIP_IDS.setupMic);
    state.snapshot.settings = next;
    void bestEffort(api.saveSettings(next), "A missed hint preference only repeats the hint.");
  }
  halt();
  const id = run;
  ui.micTestRunning = true;
  ui.micTestState = "listening";
  ui.micTestPeak = 0;
  ui.micTestMessage = LISTENING;
  render();
  try {
    await refreshInputDevices();
    if (id !== run) return;
    await api.startMicTest(state.snapshot.settings.input_device ?? null);
  } catch (e) {
    if (id === run) fail(plainError(e));
    return;
  }
  if (id !== run) return;
  silentAfter = window.setTimeout(() => {
    if (ui.micTestState !== "listening") return;
    ui.micTested = false;
    ui.micTestState = "silent";
    ui.micTestMessage = plain("No sound yet. Still listening.");
    render();
  }, 4000);
  readEvery = window.setInterval(() => void readLevel(id), 100);
}

export async function toggleMicrophoneTest(): Promise<void> {
  if (!ui.micTestRunning) return runMicrophoneTest();
  stopMicrophoneTest();
  render();
}

export async function chooseMicrophone(input_device: string | null): Promise<void> {
  const carried = ui.micTestRunning;
  // WHY: The old microphone must not answer for the new one while the choice is saved.
  if (carried) halt();
  ui.micTestState = carried ? "listening" : "idle";
  ui.micTestMessage = carried ? LISTENING : null;
  await saveSettingsNow({ input_device });
  if (carried && ui.micTestRunning) await runMicrophoneTest();
}
