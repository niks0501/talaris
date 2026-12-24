/** The facts that change between releases and hosts. */
export const settings = {
  /** The path the site is served under, with a slash at both ends. */
  base: "/",
  /** The headline saved with the approved plan: "defend", "heard" or "lock". */
  headline: "defend" as Headline,
  /** False until there is a public download; the release work turns it on. */
  released: false,
};

export type Headline = "defend" | "heard" | "lock";

export const headlines: Record<Headline, [string, string]> = {
  defend: ["Quotes you can", "defend."],
  heard: ["Every word,", "heard."],
  lock: ["Hear it. Lock it.", "Defend it."],
};

/** An address inside the site, under `base`. */
export const href = (path: string): string => settings.base + path.replace(/^\//, "");

export const repository = "https://github.com/niks0501/talaris";
