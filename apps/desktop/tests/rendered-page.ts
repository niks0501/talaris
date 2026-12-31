import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { chromium, type Page } from "playwright-core";
import { componentStyles } from "./stylesheet.ts";

export async function desktopPage(t: TestContext): Promise<Page> {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
  t.after(() => browser.close());
  return browser.newPage({ reducedMotion: "no-preference" });
}

export async function assertGlassLayers(page: Page, view: string) {
  const transcript = ":is(.question, .answer, .rev-text)";
  const violations = await page.locator(`.glass .glass, .glass ${transcript}, .glass${transcript}`)
    .evaluateAll(nodes => nodes.map(node => node.outerHTML.slice(0, 120)));
  assert.deepEqual(violations, [], `${view}: keep glass pieces separate and transcripts on the solid page`);
}

const css = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const stylesheet = `${css("tokens.css")}${componentStyles()}`;

// An app view drawn with the app's own styles, at the clearest glass and at rest.
export async function renderView(page: Page, html: string, bodyClass: "panel-body" | "review-body") {
  const root = bodyClass === "panel-body" ? "panel-shell" : "rev-shell";
  await page.setContent(`<!doctype html><style>${stylesheet}
    *, ::before, ::after { transition: none !important; animation: none !important }</style>
    <body class="${bodyClass} clearest"><div class="${root}">${html}</div></body>`);
}

export async function assertBarFits(page: Page, selector: string, expected: Record<string, RegExp | null>) {
  const bar = page.locator(selector);
  const controls = bar.getByRole("button", { name: /\S/ }).or(bar.getByRole("timer"));
  const readings = await controls.evaluateAll((nodes, selector) => {
    const bounds = document.querySelector(selector)!.getBoundingClientRect();
    const visible = (el: Element) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    // A wrapped line can extend beyond its line box without clipping. Only overflow boundaries cut it.
    function fits(r: DOMRect, parent: Element | null) {
      if (!r.width || !r.height || r.left < Math.max(0, bounds.left) || r.right > Math.min(innerWidth, bounds.right) ||
          r.top < Math.max(0, bounds.top) || r.bottom > Math.min(innerHeight, bounds.bottom)) return false;
      for (let el = parent; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        if (style.overflowX !== "visible" && (r.left < box.left || r.right > box.right)) return false;
        if (style.overflowY !== "visible" && (r.top < box.top || r.bottom > box.bottom)) return false;
      }
      return true;
    }
    return nodes.map(node => {
      const action = node.matches('[role="timer"]') ? "timer" : node.getAttribute("data-action");
      const words: string[] = [];
      const parts: { rect: DOMRect; parent: Element | null }[] = [];
      // The clock can paint past its flex column. Measure each line of actual text, not the column.
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode;
        if (!text.textContent!.trim() || !visible(text.parentElement!)) continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        words.push(text.textContent!.trim());
        for (const rect of range.getClientRects()) parts.push({ rect, parent: text.parentElement });
      }
      for (const icon of node.querySelectorAll("svg, i")) {
        if (visible(icon)) parts.push({ rect: icon.getBoundingClientRect(), parent: icon.parentElement });
      }
      const shown = visible(node) && parts.length > 0;
      if (action !== "timer") parts.push({ rect: node.getBoundingClientRect(), parent: node.parentElement });
      const rects = parts.map(({ rect: { left, right, top, bottom } }) => ({ left, right, top, bottom }));
      return { action, text: words.join(" "), rects, fits: shown && parts.every(p => fits(p.rect, p.parent)) };
    });
  }, selector);
  const view = `${selector} at ${page.viewportSize()!.width}px`;
  for (const [action, label] of Object.entries(expected)) {
    const control = readings.find(item => item.action === action);
    assert.ok(control, `${view}: missing or unnamed ${action}`);
    if (label) assert.match(control.text, label, `${view}: ${action} must keep its words`);
  }
  for (const [i, control] of readings.entries()) {
    assert.ok(control.fits, `${view}: clipped or hidden ${JSON.stringify(control)}`);
    for (const other of readings.slice(0, i)) {
      const overlap = control.rects.some(a => other.rects.some(b =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
      assert.ok(!overlap, `${view}: ${control.action} overlaps ${other.action}`);
    }
  }
}

export async function assertViewContrast(page: Page, html: string, bodyClass: "panel-body" | "review-body", view: string) {
  await renderView(page, html, bodyClass);
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    assert.deepEqual(await lowContrast(page, theme), [], `${view}, ${theme}: icons need 3:1 and words 4.5:1 on their backing`);
  }
}

export type LowContrast = { mark: string; on: string; ratio: number; html: string };

// DESIGN.md: icons need 3:1 and words 4.5:1 on the clearest glass over the worst background. Whatever
// lies behind a glass piece is therefore assumed to be black in light and white in dark.
export function lowContrast(page: Page, theme: "light" | "dark", scope = "body"): Promise<LowContrast[]> {
  return page.evaluate(([theme, scope]) => {
    type Rgba = [number, number, number, number];
    const rgba = (value: string): Rgba => {
      const parts = value.match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number) ?? [0, 0, 0, 0];
      const scale = value.startsWith("color(srgb") ? 255 : 1;
      return [parts[0] * scale, parts[1] * scale, parts[2] * scale, parts[3] ?? 1];
    };
    const over = (top: Rgba, under: Rgba): Rgba => [
      ...([0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3])) as [number, number, number]), 1,
    ];
    const luminance = (colour: Rgba) => {
      const [r, g, b] = colour.slice(0, 3).map(v => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const worst: Rgba = theme === "light" ? [0, 0, 0, 1] : [255, 255, 255, 1];
    const backing = (element: Element) => {
      const chain: Element[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) chain.unshift(node);
      let ground = worst;
      for (const node of chain) {
        if (node.matches(".glass")) ground = worst;
        ground = over(rgba(getComputedStyle(node).backgroundColor), ground);
      }
      return ground;
    };
    const describe = (element: Element) =>
      [element.tagName.toLowerCase(), ...element.classList].join(".");
    const probe = document.createElement("span");
    probe.style.color = "var(--text-secondary)";
    document.querySelector(scope)!.append(probe);
    const secondary = getComputedStyle(probe).color;
    probe.remove();
    const low: LowContrast[] = [];
    const check = (element: Element, mark: string, colour: string, ground: Rgba, needed = 3) => {
      const ink = rgba(colour);
      for (let node: Element | null = element; node; node = node.parentElement) {
        ink[3] *= Number(getComputedStyle(node).opacity);
      }
      const [dim, bright] = [luminance(over(ink, ground)), luminance(ground)].sort((a, b) => a - b);
      const ratio = (bright + 0.05) / (dim + 0.05);
      // DESIGN.md, Elevation: secondary words on glass sit on a plate, whatever the ratio.
      let bare = false;
      if (needed === 4.5 && colour === secondary) {
        let node: Element | null = element;
        while (node && !node.matches(".glass") && rgba(getComputedStyle(node).backgroundColor)[3] === 0) node = node.parentElement;
        // Review's side sheets are thick glass, which holds them.
        bare = node?.matches(".glass:not(.thick), .glass.menu") ?? false;
      }
      if (ratio >= needed && !bare) return;
      const parent = element.parentElement!;
      low.push({
        mark: `${mark} ${colour}`,
        on: `${describe(parent)} in ${describe(parent.closest(".glass, .plate, .page, .banner") ?? document.body)}`,
        ratio: Math.round(ratio * 100) / 100,
        html: parent.outerHTML.replace(/<svg.*?<\/svg>/g, "<svg/>").slice(0, 100),
      });
    };
    for (const element of document.querySelector(scope)!.querySelectorAll("*")) {
      // A disabled control is exempt from the ratio, and a logo is not an icon.
      if (element.closest(":disabled") || !element.getClientRects().length) continue;
      if (getComputedStyle(element).visibility === "hidden") continue;
      const words = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
        .map(node => node.textContent!.trim()).join(" ").trim();
      // A box one pixel wide holds words for a screen reader only.
      if (words && !element.matches("option, textarea") && element.getBoundingClientRect().width > 1) {
        check(element, `"${words.slice(0, 50)}"`, getComputedStyle(element).color, backing(element), 4.5);
      }
      if (element.matches("input:not([type=checkbox], [type=radio]), textarea")) {
        const field = element as HTMLInputElement;
        if (field.value) check(element, "value", getComputedStyle(element).color, backing(element), 4.5);
        else if (field.placeholder) check(element, "placeholder", getComputedStyle(element, "::placeholder").color, backing(element), 4.5);
      }
      if (element.matches("svg.icon")) {
        const style = getComputedStyle(element);
        check(element, "svg", style.stroke, backing(element));
      }
      const before = getComputedStyle(element, "::before");
      if (before.content !== "none" && (before.maskImage.startsWith("url(") || element.matches(".badge"))) {
        check(element, "::before", before.backgroundColor, backing(element));
      }
    }
    return low;
  }, [theme, scope] as const);
}

// DESIGN.md, Colors: warn always comes with a triangle and words. A banner draws its
// triangle from the stylesheet, so only the rendered pseudo-element shows that it is there.
export async function assertWarningBanners(page: Page, view: string) {
  const banners = await page.locator(".banner-warn").evaluateAll(nodes => nodes.map(node => {
    const mark = getComputedStyle(node, "::before");
    return {
      triangle: mark.content !== "none" && parseFloat(mark.width) > 0 && parseFloat(mark.height) > 0 &&
        mark.maskImage === getComputedStyle(document.documentElement).getPropertyValue("--mask-alert").trim(),
      words: node.textContent!.trim().length > 0,
      mask: mark.maskImage.slice(0, 60),
    };
  }));
  assert.ok(banners.length > 0, `${view}: no warning banner to check`);
  for (const banner of banners) assert.ok(banner.triangle && banner.words, `${view}: pair warn with a triangle and words, got ${JSON.stringify(banner)}`);
}
