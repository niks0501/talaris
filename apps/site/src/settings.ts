/** The facts that change between releases and hosts. */
export const settings = {
  /** The public address, without a slash at the end. */
  siteUrl: "https://talaris-app.vercel.app",
  /** The path the site is served under, with a slash at both ends. */
  base: "/",
  /** The headline saved with the approved plan: "defend", "heard" or "lock". */
  headline: "defend" as Headline,
  /**
   * The Microsoft Store listing. Null until there is a public download; filling it in, which the
   * release work does, is the one switch that offers Talaris on the Get page.
   */
  storeUrl: null as string | null,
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
