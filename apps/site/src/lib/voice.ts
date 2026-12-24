// The sample clip and what was measured from it. voice/make-voice.py writes data/voice.json.
import data from "../data/voice.json";

export interface Voice {
  /** Milliseconds each bar stands for. */
  step: number;
  /** One letter a bar, a (silent) to z (loudest); capitals are the interviewer. */
  enc: string;
  /** Word as written, speaker (0 interviewer, 1 participant), start in milliseconds. */
  words: [string, number, number][];
  /** Where the participant's second answer begins. */
  key: number;
  end: number;
}

export const voice = data as unknown as Voice;

/** Pixels the tape moves for each millisecond. */
export const PX = 0.16;
export const clamp = (x: number, low: number, high: number) => Math.min(high, Math.max(low, x));

export const level = (ms: number) => {
  const letter = voice.enc[clamp(Math.floor(ms / voice.step), 0, voice.enc.length - 1)];
  return (letter.toLowerCase().charCodeAt(0) - 97) / 25;
};

export const wordAt = (ms: number) => {
  let i = 0;
  while (i < voice.words.length - 1 && voice.words[i + 1][2] <= ms) i++;
  return i;
};

/** The word that reads well and is wrong: the text says it, the voice does not. */
export const FINE = voice.words.findIndex((w) => w[0] === "fine.");
/** The sentence that ends on it. */
export const LINE = FINE - 3;
export const L0 = voice.words[LINE][2] - 60;
export const L1 = voice.words[FINE + 1][2] - 300;
/** Where the tape comes to rest. */
export const REST = voice.words[FINE][2] + 40;

/** A small drawing of the clip from bar `from`, for players and lists. */
export function bars(from: number, count: number, pitch: number, middle: number, height: number, quiet?: [number, number]): string {
  let d = "";
  for (let i = 0; i < count; i++) {
    const silent = quiet && i > quiet[0] && i < quiet[1];
    const h = silent ? 0.4 : Math.max(0.6, level(((from + i) % voice.enc.length) * voice.step) * height);
    d += `M${i * pitch + pitch / 2} ${(middle - h).toFixed(1)}V${(middle + h).toFixed(1)}`;
  }
  return d;
}
