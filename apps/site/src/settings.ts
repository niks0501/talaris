/** The facts that change between releases and hosts. */
export const settings = {
  /** The public address, without a slash at the end. */
  siteUrl: "https://talaris-app.vercel.app",
  /** The path the site is served under, with a slash at both ends. */
  base: "/",
  /** The headline saved with the approved plan: "find", "defend", "heard" or "lock". */
  headline: "find" as Headline,
  /** A null listing closes both the Get page and the install guide to downloads. */
  storeUrl: import.meta.env?.DEV && process.env.TALARIS_NO_STORE === "1" ? null : "https://apps.microsoft.com/detail/9PNQV7478SPV",
};

export type Headline = "find" | "defend" | "heard" | "lock";

export const headlines: Record<Headline, [string, string]> = {
  find: ["Find the part you", "need."],
  defend: ["Quotes you can", "defend."],
  heard: ["Every word,", "heard."],
  lock: ["Hear it. Lock it.", "Defend it."],
};

/** An address inside the site, under `base`. */
export const href = (path: string): string => settings.base + path.replace(/^\//, "");

export const repository = "https://github.com/niks0501/talaris";
