// The sample voice in the browser. The clip is fetched on the first press, never with the page.
import { href } from "../settings";
import { level } from "./voice";

interface Playing {
  node?: AudioBufferSourceNode;
  timer?: number;
  frame?: number;
  done: (finished: boolean) => void;
}

let context: AudioContext | undefined;
let clip: Promise<AudioBuffer> | undefined;
let live: Playing | null = null;
let fade: number | undefined;

export function edge(state: "" | "hear" | "record" | "lock", hold = 0): void {
  document.body.dataset.edge = state;
  window.clearTimeout(fade);
  if (hold) fade = window.setTimeout(() => (document.body.dataset.edge = ""), hold);
}

export const lit = (x: number) => document.body.style.setProperty("--lit", x.toFixed(2));

/** Call inside a press: a browser only lets sound start from one. */
export function unlock(): void {
  try {
    context ??= new AudioContext();
    void context.resume();
  } catch {
    // Without sound the words still light in time.
  }
}

async function load(audio: AudioContext): Promise<AudioBuffer> {
  let failure: unknown;
  for (const name of ["sample.webm", "sample.m4a"]) {
    try {
      const response = await fetch(href(name));
      if (!response.ok) throw new Error(`${name}: ${response.status}`);
      return await audio.decodeAudioData(await response.arrayBuffer());
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

export function hush(): void {
  if (!live) return;
  const was = live;
  live = null;
  clearInterval(was.timer);
  cancelAnimationFrame(was.frame ?? 0);
  try {
    was.node?.stop();
  } catch {
    // It had not started.
  }
  edge("");
  was.done(false);
}

export const playing = () => live !== null;

export interface Played {
  /** False when something else stopped it. */
  finished: boolean;
  /** False when the browser could not make the sound. */
  heard: boolean;
}

/** Plays `from`–`to` and reports the time on every frame, then once more with `end` set. */
export async function play(from: number, to: number, on: (ms: number, end: boolean) => void): Promise<Played> {
  hush();
  let done!: (finished: boolean) => void;
  const ended = new Promise<boolean>((resolve) => (done = resolve));
  const me: Playing = { done };
  live = me;
  let heard = false;
  unlock();
  try {
    const audio = context!;
    clip ??= load(audio);
    const buffer = await clip;
    if (live !== me) return { finished: false, heard };
    me.node = audio.createBufferSource();
    me.node.buffer = buffer;
    me.node.connect(audio.destination);
    me.node.start(0, from / 1000, (to - from) / 1000);
    heard = true;
  } catch {
    clip = undefined;
    if (live !== me) return { finished: false, heard };
  }
  const started = performance.now();
  edge("hear");
  me.timer = window.setInterval(() => lit(0.35 + 0.65 * level(from + performance.now() - started)), 100);
  const tick = () => {
    if (live !== me) return;
    const at = from + performance.now() - started;
    if (at >= to) {
      on(to, true);
      live = null;
      clearInterval(me.timer);
      edge("");
      done(true);
      return;
    }
    on(at, false);
    me.frame = requestAnimationFrame(tick);
  };
  tick();
  return { finished: await ended, heard };
}

export const NO_SOUND = "Your browser could not play the sound.";
