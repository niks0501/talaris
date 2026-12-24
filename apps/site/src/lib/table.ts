// The theme demonstration: made-up quotes moved between themes, by press or by drag.
export const themes = ["Time", "Cost", "Place to focus"];
export const people = ["P01", "P02", "P03"];
export type Quote = [person: string, theme: number, text: string];

export const quotes = (): Quote[] => [
  ["P01", 0, "The first jeep leaves at five, so um, I study on the way."],
  ["P01", 1, "Load is, um, my biggest expense after food."],
  ["P02", 0, "Kung gabi na, um, saka lang ako may oras."],
  ["P02", 2, "At the sari-sari store there is light, and uh, nobody minds."],
  ["P03", 1, "I print at school because it is, um, cheaper."],
];

export const IDLE = "Press a quote to move it, or drag it.";

export interface Table {
  quotes: Quote[];
  /** Index of the quote picked up, or -1. */
  picked: number;
  trimmed: boolean;
  /** Without scripts the quotes are words, not buttons to press. */
  live: boolean;
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function words(text: string, trimmed: boolean): string {
  return `“${escape(text).replace(/,? (um|uh),/g, (m) => (trimmed ? "" : `<span class="um">${m}</span>`))}”`;
}

export function themesHtml({ quotes, picked, trimmed, live }: Table): string {
  return themes
    .map((theme, row) => {
      const count = people.filter((p) => quotes.some((q) => q[0] === p && q[1] === row)).length;
      const cells = people
        .map((person, column) => {
          const here = quotes.map((q, i) => [q, i] as const).filter(([q]) => q[0] === person && q[1] === row);
          const can = picked >= 0 && quotes[picked][0] === person && quotes[picked][1] !== row;
          const held = here
            .map(
              ([q, i]) => {
              const said = `${words(q[2], trimmed)}<b class="c${column}">${person}</b>`;
              return live ? `<button type="button" class="q" data-q="${i}" draggable="true" aria-pressed="${picked === i}">${said}</button>` : `<div class="q">${said}</div>`;
            })
            .join("");
          const put = can ? `<button type="button" class="btn put" data-put="${row}">Put it in ${theme}</button>` : "";
          return `<div class="cell${here.length ? " has" : ""}${can ? " can" : ""}" data-r="${row}" data-p="${person}">${held}${put}</div>`;
        })
        .join("");
      return `<div class="theme"><h3>${theme}<small>${count} of ${people.length} people</small></h3>${cells}</div>`;
    })
    .join("");
}
