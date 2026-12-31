import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { makeSnapshot } from "./panel-fixtures.ts";

// Intent: Windows WebView2 applies Text Size as page zoom on the fixed 372x620 tray panel.
// At 100%, 110%, 125% and 150% Text Size, the first-run welcome sheet must show all content
// and the Test, Try a practice interview, and Skip for now actions without clipping or scrolling.
const scales = [
  { label: "100%", width: 372, height: 620, scale: 1 },
  { label: "110%", width: 338, height: 564, scale: 1.1 },
  { label: "125%", width: 298, height: 496, scale: 1.25 },
  { label: "150%", width: 248, height: 414, scale: 1.5 },
];

for (const scenario of scales) {
  test(`first-run welcome sheet fits all content and actions at ${scenario.label} text size`, async (t) => {
    const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
    t.after(() => server.close());
    await server.listen();

    const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
    t.after(() => browser.close());

    const context = await browser.newContext({
      viewport: { width: scenario.width, height: scenario.height },
      deviceScaleFactor: scenario.scale,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();

    const snapshot = makeSnapshot({
      jobs: [],
      fast_file_added: false,
      accurate_file_added: false,
      selected_speech_ready: false,
    });
    snapshot.settings.mic_setup_done = false;

    await page.addInitScript((snap) => {
      const invoke = async (command: string) => {
        if (command === "get_snapshot") return snap;
        return command.startsWith("list_") ? [] : null;
      };
      Object.assign(window, {
        __TALARIS_DESKTOP_GLASS__: true,
        __TAURI_INTERNALS__: {
          invoke,
          transformCallback: () => 0,
          metadata: { currentWindow: { label: "panel" }, currentWebview: { label: "panel" } },
        },
      });
    }, snapshot);

    await page.goto(server.resolvedUrls!.local[0]);
    await page.locator('[data-action="first-run-mic"]').waitFor({ state: "visible" });
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));

    const result = await page.evaluate(() => {
      const sheet = document.querySelector(".sheet-inner");
      const dock = document.querySelector(".dock");
      if (!sheet) return { ok: false, reason: "missing .sheet-inner" } as const;
      const sheetRect = sheet.getBoundingClientRect();
      const dockRect = dock?.getBoundingClientRect() ?? null;

      const box = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          text: (el.textContent ?? "").trim(),
        };
      };

      const targets = [
        { name: "welcome hero", rect: box(".welcome-hero") },
        { name: "setup rows", rect: box(".plate-stack") },
        { name: "mic tip", rect: box(".tip-pill") },
        { name: "Test button", rect: box('[data-action="first-run-mic"]') },
        { name: "Open practice button", rect: box('[data-action="open-practice"]') },
        { name: "Skip button", rect: box('[data-action="skip-first-run"]') },
      ];

      return {
        ok: true,
        scrollHeight: sheet.scrollHeight,
        clientHeight: sheet.clientHeight,
        scrollWidth: sheet.scrollWidth,
        clientWidth: sheet.clientWidth,
        sheetRect: { left: sheetRect.left, top: sheetRect.top, right: sheetRect.right, bottom: sheetRect.bottom },
        dockTop: dockRect?.top ?? window.innerHeight,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        targets,
      } as const;
    });

    assert.ok(result.ok, result.ok ? "" : result.reason);
    assert.ok(
      result.scrollHeight <= result.clientHeight,
      `welcome sheet overflows vertically at ${scenario.label} (${result.scrollHeight} > ${result.clientHeight})`,
    );
    assert.ok(
      result.scrollWidth <= result.clientWidth,
      `welcome sheet overflows horizontally at ${scenario.label} (${result.scrollWidth} > ${result.clientWidth})`,
    );

    const { sheetRect, dockTop, viewport } = result;
    for (const target of result.targets) {
      assert.ok(target.rect, `missing ${target.name} at ${scenario.label}`);
      assert.ok(target.rect.width > 0 && target.rect.height > 0, `${target.name} must be visible at ${scenario.label}`);
      assert.ok(
        target.rect.top >= sheetRect.top - 1 &&
          target.rect.bottom <= sheetRect.bottom + 1 &&
          target.rect.left >= sheetRect.left - 1 &&
          target.rect.right <= sheetRect.right + 1,
        `${target.name} is clipped outside the sheet at ${scenario.label}`,
      );
      assert.ok(
        target.rect.bottom <= dockTop + 1 &&
          target.rect.bottom <= viewport.height + 1 &&
          target.rect.right <= viewport.width + 1,
        `${target.name} extends past the dock or viewport at ${scenario.label}`,
      );
    }

    const testRect = result.targets.find((item) => item.name === "Test button")!.rect!;
    const practiceRect = result.targets.find((item) => item.name === "Open practice button")!.rect!;
    const skipRect = result.targets.find((item) => item.name === "Skip button")!.rect!;
    const overlaps = (a: typeof testRect, b: typeof testRect) =>
      a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    assert.ok(!overlaps(testRect, practiceRect), `Test and Open practice overlap at ${scenario.label}`);
    assert.ok(!overlaps(testRect, skipRect), `Test and Skip overlap at ${scenario.label}`);
    assert.ok(!overlaps(practiceRect, skipRect), `Open practice and Skip overlap at ${scenario.label}`);
  });
}
