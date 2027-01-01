// WHY: A caught value may carry a path or a code, so it goes to `plainError` and nowhere else.
import type { Heading } from "./details.ts";
import type { Plain } from "./types.ts";

export type { Plain };

/** States Ask AI acts on, sent as bare codes beside its plain words. */
export type AskCode = "no_app" | "offline" | "busy" | "changed";

/** Refuses a string built at run time, which could carry system text. */
export type Literal<T extends string> = string extends T ? never : T;

/** What the person was doing, and why it did not happen. */
export type Failure = { heading: Plain & { plain: Heading }; message: Plain };

export function plain<T extends string>(words: Literal<T>): Plain & { plain: T } {
  return { plain: words };
}

export const GENERAL: Plain = {
  ...plain("Talaris could not finish that. Try again. If it keeps happening, restart Talaris."),
  detail: { cause: "unknown cause" },
};

function isPlain(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && "plain" in value && typeof value.plain === "string";
}

const ASK_CODES: readonly AskCode[] = ["no_app", "offline", "busy", "changed"];

/** A refusal from Talaris keeps its words; anything else gets the general ones. */
export function plainError(error: unknown): Plain & { code?: AskCode } {
  if (isPlain(error)) return error;
  const code = ASK_CODES.find((known) => known === error);
  return code ? { ...GENERAL, code } : GENERAL;
}
