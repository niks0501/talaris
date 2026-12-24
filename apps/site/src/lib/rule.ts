// The check demonstration: the lock stays closed until the line has been played.
import { icon, type IconName } from "../../../desktop/src/icons";
import { L0, L1, LINE, bars, clamp, voice, wordAt } from "./voice";

export type Step = "unheard" | "choose" | "again" | "open" | "locked";
export interface Rule {
  step: Step;
  pick: "" | "fine" | "five";
  /** Index of the word being spoken, or -1. */
  now: number;
}

export const fresh: Rule = { step: "unheard", pick: "", now: -1 };

export function wordsHtml({ step, pick, now }: Rule): string {
  const last = pick || "fine";
  const words = ["It", "closes", "at", `${last}.`].map((word, i) => {
    const mark = i !== 3 ? "" : step === "unheard" || step === "choose" ? "odd" : pick === "five" ? "fixed" : "";
    return `<span class="${[i === now ? "now" : "", mark].join(" ").trim()}">${word}</span>`;
  });
  return `<span class="${step === "locked" ? "locked" : ""}">“${words.join(" ")}”</span>`;
}

export function hintHtml({ step }: Rule): string {
  return {
    unheard: `${icon("lock")}Hear it first. One word does not match the sound.`,
    choose: `${icon("audio-lines")}Which word did you hear?`,
    again: `${icon("rotate-ccw")}The words changed. Hear the line again before you lock.`,
    open: `${icon("check")}You played it. Now you may lock it.`,
    locked: `<span class="ok">${icon("circle-check")}</span>Locked by ear. P00 said it, and you can prove it.`,
  }[step];
}

export function buttonsHtml({ step, now }: Rule): string {
  const button = (name: string, glyph: IconName, text: string, off = false) =>
    `<button type="button" class="btn" data-x="${name}"${off ? " disabled" : ""}>${icon(glyph)}${text}</button>`;
  if (step === "locked") return button("over", "rotate-ccw", "Start over");
  return (
    button("hear", now >= 0 ? "audio-lines" : "play", step === "unheard" ? "Hear" : "Hear again") +
    (step === "choose" ? button("fine", "quote", "fine") + button("five", "quote", "five") : "") +
    button("lock", "lock", "Lock", step !== "open")
  );
}

const first = Math.floor(L0 / voice.step);
const count = Math.ceil(L1 / voice.step) - first;
export const waveViewBox = `0 0 ${count * 10} 52`;
export const wavePath = bars(first, count, 10, 26, 22);

/** The word of the line spoken at `ms`, or -1. */
export const lineWord = (ms: number) => clamp(wordAt(ms) - LINE, -1, 3);
/** How much of the line is still to come at `ms`, in percent. */
export const remaining = (ms: number) => clamp(100 - ((ms - L0) / (L1 - L0)) * 100, 0, 100);
