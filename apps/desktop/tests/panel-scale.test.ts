import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { makeSnapshot } from "./panel-fixtures.ts";

// Intent: Windows WebView2 applies Text Size as page zoom (`devicePixelRatio`), shrinking the
// CSS viewport while keeping the physical client rect fixed. `set_glass_pieces` must report
// `pixelScale` matching `devicePixelRatio` so native clipping and glass shaders cover the full
// painted UI, and the first-open Welcome sheet must fit without hiding actions below the fold.
for (const scenario of [
  { label: "110% text size on 96 DPI", width: 338, height: 564, scale: 1.1 },
  { label: "125% text size on 96 DPI", width: 298, height: 496, scale: 1.25 },
]) {
  test(`panel reports devicePixelRatio (${scenario.label}) for native clipping`, async (t) => {
    const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
    t.after(() => server.close());
    await server.listen();

    const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: scenario.width, height: scenario.height },
      deviceScaleFactor: scenario.scale,
      reducedMotion: "no-preference",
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
      const calls: { pieces: { x: number; y: number; width: number; height: number }[]; pixelScale?: number }[] = [];
      const invoke = async (command: string, args: { pieces: typeof calls[number]["pieces"]; pixelScale?: number }) => {
        if (command === "get_snapshot") return snap;
        if (command === "set_glass_pieces") calls.push({ pieces: args.pieces, pixelScale: args.pixelScale });
        return command.startsWith("list_") ? [] : null;
      };
      Object.assign(window, {
        __TALARIS_DESKTOP_GLASS__: true,
        __SCALE_CALLS__: calls,
        __TAURI_INTERNALS__: {
          invoke,
          transformCallback: () => 0,
          metadata: { currentWindow: { label: "panel" }, currentWebview: { label: "panel" } },
        },
      });
    }, snapshot);

    await page.goto(server.resolvedUrls!.local[0]);
    await page.waitForFunction(() => {
      const w = window as Window & { __SCALE_CALLS__?: unknown[] };
      return Array.isArray(w.__SCALE_CALLS__) && w.__SCALE_CALLS__.length > 0;
    });

    const result = await page.evaluate(() => {
      const w = window as Window & {
        __SCALE_CALLS__?: { pieces: { id: string; x: number; y: number; width: number; height: number }[]; pixelScale?: number }[];
      };
      const calls = w.__SCALE_CALLS__ ?? [];
      const last = calls[calls.length - 1];
      const sheet = document.querySelector(".sheet-inner");
      const skip = document.querySelector('[data-action="skip-first-run"]');
      const skipRect = skip?.getBoundingClientRect() ?? null;
      const sheetRect = sheet?.getBoundingClientRect() ?? null;
      return {
        dpr: window.devicePixelRatio,
        pixelScale: last.pixelScale,
        pieces: last.pieces,
        scrollHeight: sheet ? sheet.scrollHeight : 0,
        clientHeight: sheet ? sheet.clientHeight : 0,
        skipVisible: Boolean(skipRect && sheetRect && skipRect.bottom <= sheetRect.bottom + 1),
      };
    });

    assert.ok(
      Math.abs(result.dpr - scenario.scale) < 1e-5,
      `expected devicePixelRatio ~${scenario.scale}, got ${result.dpr}`,
    );
    assert.equal(result.pixelScale, result.dpr, "set_glass_pieces must send window.devicePixelRatio");

    const dockReview = result.pieces.find((p) => p.id === "dock-review");
    assert.ok(dockReview, "dock-review piece must be reported");
    const physRight = (dockReview.x + dockReview.width) * result.pixelScale!;
    const physBottom = (dockReview.y + dockReview.height) * result.pixelScale!;
    const expectedPhysWidth = scenario.width * scenario.scale;
    const expectedPhysHeight = scenario.height * scenario.scale;
    assert.ok(
      physRight > expectedPhysWidth - 40 && physRight <= expectedPhysWidth + 1,
      `dock-review physical right ${physRight} should sit near the ${expectedPhysWidth}px edge`,
    );
    assert.ok(
      physBottom > expectedPhysHeight - 40 && physBottom <= expectedPhysHeight + 1,
      `dock-review physical bottom ${physBottom} should sit near the ${expectedPhysHeight}px edge`,
    );

    if (scenario.scale === 1.1) {
      assert.ok(
        result.scrollHeight <= result.clientHeight,
        `Welcome .sheet-inner overflows (${result.scrollHeight} > ${result.clientHeight}) at 110% text size`,
      );
      assert.ok(result.skipVisible, "Skip for now must be visible without hidden scrolling at 110% text size");
    }
  });
}
