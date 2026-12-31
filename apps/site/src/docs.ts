import { getCollection } from "astro:content";
import { icon, type IconName } from "../../desktop/src/icons";
import { claimById } from "./claims";
import { settings } from "./settings";

export const docsInOrder = async () => (await getCollection("docs")).sort((a, b) => a.data.order - b.data.order);

export type Live = "path" | "rule" | "record" | "table" | "keys" | "find";

const note = (glyph: IconName, warn: boolean) => `<div class="call${warn ? " warn" : ""}">${icon(glyph)}`;
const soonBadge = () => `<p class="st warn">${icon("circle-dashed")}Not yet available</p>`;

function renderClaimStatus(id: string): string {
  const claim = claimById(id);
  if (!claim) throw new Error(`Unknown claim status marker: ${id}`);
  return claim.state === "not-yet" ? soonBadge() : "";
}

/**
 * A docs page's Markdown, with the site's own pieces put in. Bold marks a word the app shows,
 * which a test looks for in the app's source. Every second part is a live part's name.
 */
export const docParts = (html: string): string[] =>
  html
    .replace(/<strong>/g, '<b class="app">')
    .replace(/<\/strong>/g, "</b>")
    .replace(/<blockquote>\s*<p>(\[!warn\]\s*)?([\s\S]*?)<\/p>\s*<\/blockquote>/g, (_, warn, words) =>
      `${note(warn ? "triangle-alert" : "circle-help", Boolean(warn))}<p>${words}</p></div>`)
    .replace(/<!--claim-status:([a-z0-9-]+)-->/g, (_, id: string) => renderClaimStatus(id))
    .replace("<!--store-->", () => settings.storeUrl
      ? `<p>In the Philippines, install Talaris for free from the <a href="${settings.storeUrl}">Microsoft Store</a>. Look for Selwyn Digital as the publisher.</p>`
      : soonBadge())
    .split(/<!--live:(\w+)-->/);
