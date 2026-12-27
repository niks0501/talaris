import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { chromium, type Page } from "playwright-core";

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
