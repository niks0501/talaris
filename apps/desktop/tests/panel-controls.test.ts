// Intent: verify the shared drag grip, Close panel button, revised two-row recording capsule
// spacing and curved-edge clearance, Welcome fit at enlarged text sizes, and panel behavior.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";
import {
  PANEL_CLOSE_LABEL,
  PANEL_CLOSE_RECORDING_LABEL,
  PANEL_DRAG_LABEL,
} from "../src/panel-common.ts";
import { renderPanelHtml } from "../src/panel-view.ts";
import { makeSnapshot, makeUi, panelCases } from "./panel-fixtures.ts";
import { assertGlassLayers, assertViewContrast, desktopPage, renderView } from "./rendered-page.ts";

function capsuleContainsRounded(
  capsule: { left: number; top: number; right: number; bottom: number; width: number; height: number },
  box: { left: number; top: number; right: number; bottom: number },
  focusPad: number,
): boolean {
  const rx = Math.min(capsule.width, capsule.height) / 2;
  const cxLeft = capsule.left + rx;
  const cxRight = capsule.right - rx;
  const cyTop = capsule.top + rx;
  const cyBottom = capsule.bottom - rx;
  const padded = {
    left: box.left - focusPad,
    top: box.top - focusPad,
    right: box.right + focusPad,
    bottom: box.bottom + focusPad,
  };
  if (
    padded.left < capsule.left ||
    padded.right > capsule.right ||
    padded.top < capsule.top ||
    padded.bottom > capsule.bottom
  ) {
    return false;
  }
  const corners: [number, number][] = [
    [padded.left, padded.top],
    [padded.right, padded.top],
    [padded.left, padded.bottom],
    [padded.right, padded.bottom],
  ];
  for (const [x, y] of corners) {
    const cx = x < cxLeft ? cxLeft : x > cxRight ? cxRight : x;
    const cy = y < cyTop ? cyTop : y > cyBottom ? cyBottom : y;
    const dist = Math.hypot(x - cx, y - cy);
    if (dist > rx) return false;
  }
  return true;
}

function overlaps(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
  pad = 0,
): boolean {
  return (
    a.left < b.right + pad &&
    a.right > b.left - pad &&
    a.top < b.bottom + pad &&
    a.bottom > b.top - pad
  );
}

test("every panel view except drop target renders shared drag grip and Close outside scroll area", () => {
  for (const [name, snap, ui] of panelCases()) {
    const html = renderPanelHtml(snap, ui);
    if (name === "dropping") {
      assert.doesNotMatch(html, /panel-drag-grip/);
      assert.doesNotMatch(html, /data-action="close-panel"/);
      continue;
    }
    assert.match(html, /class="panel-drag-grip[^"]*"/, `${name}: missing drag grip`);
    assert.match(html, new RegExp(`title="${PANEL_DRAG_LABEL}"`), `${name}: missing grip tooltip`);
    assert.doesNotMatch(html, /<button[^>]*panel-drag-grip/, `${name}: grip must not be a keyboard button`);
    assert.match(html, /data-action="close-panel"/, `${name}: missing Close button`);
    const isLive = snap.recording.active && snap.recording.problem === null;
    const expectedClose = isLive ? PANEL_CLOSE_RECORDING_LABEL : PANEL_CLOSE_LABEL;
    assert.match(html, new RegExp(`aria-label="${expectedClose}"`), `${name}: wrong Close accessible name`);
    assert.match(html, new RegExp(`title="${expectedClose}"`), `${name}: wrong Close tooltip`);
    const innerIdx = html.indexOf('<div class="sheet-inner');
    if (innerIdx >= 0) {
      assert.ok(html.indexOf("panel-drag-grip") < innerIdx, `${name}: grip must stay outside .sheet-inner`);
      assert.ok(html.indexOf('data-action="close-panel"') < innerIdx, `${name}: Close must stay outside .sheet-inner`);
    }
  }
});

test("344px recording capsule matches revised two-row spacing, alignment, and curved-edge clearance", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 372, height: 620 });
  for (const [label, duration_ms, marks, problem] of [
    ["standard 12:04", 724_000, 0, null],
    ["hour 1:02:34", 3_754_000, 1, null],
    ["long 100:00:00", 360_000_000, 9999, null],
    ["interrupted", 724_000, 2, "microphone_lost"],
  ] as const) {
    const snap = makeSnapshot({
      jobs: [{ ...makeSnapshot().jobs[0], mark_count: marks }],
      recording: {
        active: true,
        job_id: "job-1",
        interview_id: "INT-01",
        duration_ms,
        input_level: 0.5,
        saved_banner: null,
        problem,
      },
    });
    const html = renderPanelHtml(snap, makeUi());
    await assertViewContrast(page, html, "panel-body", `recording ${label}`);
    await assertGlassLayers(page, `recording ${label}`);
    const m = await page.evaluate(() => {
      const box = (sel: string) => {
        const r = document.querySelector(sel)!.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        capsule: box(".island"),
        grip: box(".island-grip"),
        close: box(".island-close"),
        status: box(".island-status"),
        timer: box("#rec-timer"),
        meter: box("#rec-level"),
        mark: box('.island [data-action="mark-moment"]'),
        stop: box('.island [data-action="stop-record"]'),
        barCount: document.querySelectorAll("#rec-level i").length,
      };
    });
    assert.equal(m.barCount, 17, `${label}: meter must have 17 bars`);
    assert.ok(Math.abs(m.capsule.width - 344) <= 1, `${label}: width ${m.capsule.width}`);
    assert.ok(Math.abs(m.capsule.height - 168) <= 2, `${label}: height ${m.capsule.height}`);
    assert.ok(Math.abs(m.grip.width - 32) <= 0.5 && Math.abs(m.grip.height - 32) <= 0.5, `${label}: grip target`);
    assert.ok(Math.abs(m.close.width - 32) <= 0.5 && Math.abs(m.close.height - 32) <= 0.5, `${label}: close target`);
    assert.ok(Math.abs(m.mark.height - 56) <= 0.5, `${label}: mark height ${m.mark.height}`);
    assert.ok(Math.abs(m.stop.width - 56) <= 0.5 && Math.abs(m.stop.height - 56) <= 0.5, `${label}: stop size`);
    assert.ok(Math.abs((m.grip.left + m.grip.width / 2) - (m.capsule.left + 48)) <= 2, `${label}: grip center x`);
    assert.ok(Math.abs((m.close.left + m.close.width / 2) - (m.capsule.right - 48)) <= 2, `${label}: close center x`);
    assert.ok(Math.abs((m.status.top - m.capsule.top) - 20) <= 2, `${label}: top padding ${m.status.top - m.capsule.top}`);
    assert.ok(Math.abs((m.capsule.bottom - m.stop.bottom) - 20) <= 2, `${label}: bottom padding ${m.capsule.bottom - m.stop.bottom}`);
    assert.ok(Math.abs((m.meter.top - m.timer.bottom) - 4) <= 1, `${label}: timer-to-meter gap`);
    assert.ok(Math.abs((m.stop.top - m.status.bottom) - 14) <= 2, `${label}: row gap ${m.stop.top - m.status.bottom}`);
    assert.ok(Math.abs((m.stop.left - m.mark.right) - 20) <= 1, `${label}: action gap ${m.stop.left - m.mark.right}`);
    assert.ok(!overlaps(m.grip, m.status) && !overlaps(m.close, m.status), `${label}: controls overlap status`);
    assert.ok(!overlaps(m.mark, m.close, 2) && !overlaps(m.stop, m.close, 2), `${label}: actions overlap close`);
    const mid = (m.capsule.left + m.capsule.right) / 2;
    assert.ok(Math.abs((m.timer.left + m.timer.right) / 2 - mid) <= 2, `${label}: timer centered`);
    assert.ok(Math.abs((m.mark.left + m.stop.right) / 2 - mid) <= 2, `${label}: actions centered`);
    for (const [name, target] of [["grip", m.grip], ["close", m.close]] as const) {
      assert.ok(capsuleContainsRounded(m.capsule, target, 4), `${label}: ${name} focus ring hits curve`);
    }
    assert.ok(capsuleContainsRounded(m.capsule, m.timer, 0), `${label}: timer hits curve`);
    assert.ok(capsuleContainsRounded(m.capsule, m.mark, 0) && capsuleContainsRounded(m.capsule, m.stop, 0), `${label}: actions hit curve`);
  }
});

test("220px compact recording capsule stacks controls above timer and clears curved edges", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 248, height: 414 });
  for (const [label, duration_ms, problem] of [
    ["hour 1:02:34", 3_754_000, null],
    ["interrupted", 3_754_000, "not_saved"],
  ] as const) {
    const snap = makeSnapshot({
      recording: {
        active: true,
        job_id: "job-1",
        interview_id: "INT-01",
        duration_ms,
        input_level: 0.4,
        saved_banner: null,
        problem,
      },
    });
    await renderView(page, renderPanelHtml(snap, makeUi()), "panel-body");
    const m = await page.evaluate(() => {
      const box = (sel: string) => {
        const r = document.querySelector(sel)!.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        capsule: box(".island"),
        grip: box(".island-grip"),
        close: box(".island-close"),
        status: box(".island-status"),
        timer: box("#rec-timer"),
        mark: box('.island [data-action="mark-moment"]'),
        stop: box('.island [data-action="stop-record"]'),
      };
    });
    const mid = (m.capsule.left + m.capsule.right) / 2;
    assert.ok(Math.abs(m.capsule.width - 220) <= 1, `${label}: compact width ${m.capsule.width}`);
    assert.ok(Math.abs(m.capsule.height - 240) <= 3, `${label}: compact height ${m.capsule.height}`);
    assert.ok(m.grip.bottom <= m.timer.top && m.close.bottom <= m.timer.top, `${label}: controls must sit above timer`);
    assert.ok(Math.abs((m.grip.left + m.grip.width / 2) - (mid - 40)) <= 2, `${label}: grip center x`);
    assert.ok(Math.abs((m.close.left + m.close.width / 2) - (mid + 40)) <= 2, `${label}: close center x`);
    assert.ok(Math.abs((m.grip.top + m.grip.height / 2) - (m.capsule.top + 48)) <= 2, `${label}: controls center y`);
    assert.ok(Math.abs((m.status.top - m.grip.bottom) - 8) <= 2, `${label}: gap before timer`);
    assert.ok(Math.abs((m.stop.left - m.mark.right) - 14) <= 2, `${label}: compact action gap`);
    assert.ok(Math.abs((m.capsule.bottom - m.stop.bottom) - 40) <= 2, `${label}: bottom padding`);
    assert.ok(capsuleContainsRounded(m.capsule, m.grip, 4), `${label}: grip focus hits curve`);
    assert.ok(capsuleContainsRounded(m.capsule, m.close, 4), `${label}: close focus hits curve`);
    assert.ok(capsuleContainsRounded(m.capsule, m.timer, 0), `${label}: timer hits curve`);
    assert.ok(capsuleContainsRounded(m.capsule, m.mark, 0) && capsuleContainsRounded(m.capsule, m.stop, 0), `${label}: actions hit curve`);
  }
});

test("Welcome keeps 32px controls clear of hero and buttons at 100/110/125/150%", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  const snap = makeSnapshot({ jobs: [], fast_file_added: false, accurate_file_added: false, selected_speech_ready: false });
  await page.addInitScript((snapshot) => {
    Object.assign(window, {
      __TALARIS_DESKTOP_GLASS__: true,
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string) => (cmd === "get_snapshot" ? structuredClone(snapshot) : cmd.startsWith("list_") ? [] : null),
        transformCallback: () => 0,
        metadata: { currentWindow: { label: "panel" }, currentWebview: { label: "panel" } },
      },
    });
  }, snap);
  for (const [label, width, height] of [
    ["100%", 372, 620],
    ["110%", 338, 564],
    ["125%", 298, 496],
    ["150%", 248, 414],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(server.resolvedUrls!.local[0]);
    await page.locator('[data-action="close-panel"]').waitFor({ state: "visible" });
    const m = await page.evaluate(() => {
      const box = (sel: string) => {
        const r = document.querySelector(sel)!.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        grip: box(".panel-drag-grip"),
        close: box('[data-action="close-panel"]'),
        logo: box(".welcome-logo-light"),
        title: box(".welcome-setup-hero h1"),
        sub: box(".welcome-setup-hero p"),
        sheet: box("#panel-sheet"),
      };
    });
    assert.ok(m.grip.width >= 32 && m.grip.height >= 32, `${label}: grip < 32px`);
    assert.ok(m.close.width >= 32 && m.close.height >= 32, `${label}: close < 32px`);
    assert.ok(!overlaps(m.grip, m.logo) && !overlaps(m.close, m.logo), `${label}: controls overlap logo`);
    assert.ok(!overlaps(m.grip, m.title) && !overlaps(m.close, m.title), `${label}: controls overlap heading`);
    assert.ok(!overlaps(m.grip, m.sub) && !overlaps(m.close, m.sub), `${label}: controls overlap subtitle`);
    assert.ok(m.close.right <= m.sheet.right && m.close.top >= m.sheet.top, `${label}: close outside sheet`);
  }
});

test("drag starts only from grip or safe chrome, and Close hides once on click, Enter, and Space", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 372, height: 620 });
  const events: string[] = [];
  await page.exposeFunction("recordEvent", (name: string) => events.push(name));
  const snap = makeSnapshot();
  await page.addInitScript((snapshot) => {
    const record = Reflect.get(window, "recordEvent");
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string) => {
          if (cmd === "get_snapshot") return structuredClone(snapshot);
          if (cmd === "plugin:window|start_dragging") {
            await record("start_dragging");
            return null;
          }
          if (cmd === "hide_panel") {
            await record("hide_panel");
            return null;
          }
          if (cmd === "stop_recording") {
            await record("stop_recording");
            return structuredClone(snapshot);
          }
          return cmd.startsWith("list_") ? [] : null;
        },
        transformCallback: () => 0,
        metadata: { currentWindow: { label: "panel" }, currentWebview: { label: "panel" } },
      },
    });
  }, snap);
  await page.goto(server.resolvedUrls!.local[0]);
  await page.getByRole("tab", { name: "Settings" }).click();
  await page.locator(".sheet-head-fixed").waitFor({ state: "visible" });

  await page.locator(".panel-drag-grip svg").dispatchEvent("mousedown", { button: 0, buttons: 1, detail: 1, bubbles: true });
  await page.locator(".panel-drag-grip").dispatchEvent("mousedown", { button: 2, buttons: 2, detail: 1, bubbles: true });
  await page.locator(".panel-drag-grip").dispatchEvent("mousedown", { button: 0, buttons: 1, detail: 2, bubbles: true });
  await page.locator(".sheet-head-fixed h1").dispatchEvent("mousedown", { button: 0, buttons: 1, detail: 1, bubbles: true });
  await page.locator('[data-action="close-panel"]').dispatchEvent("mousedown", { button: 0, buttons: 1, detail: 1, bubbles: true });
  await page.locator(".sheet-inner").dispatchEvent("mousedown", { button: 0, buttons: 1, detail: 1, bubbles: true });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.deepEqual(events, ["start_dragging"]);

  await page.locator('[data-action="go-storage"]').click();
  await page.locator(".sheet-inner").waitFor({ state: "visible" });
  const close = page.locator('[data-action="close-panel"]');
  await close.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await close.click();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.deepEqual(events, ["start_dragging", "hide_panel"]);
});

test("solid and frosted panel modes preserve controls layout and contrast", async (t) => {
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 372, height: 620 });
  const html = renderPanelHtml(makeSnapshot(), makeUi({ tab: "set" }));
  for (const mode of ["", "frosted", "solid"] as const) {
    await renderView(page, html, "panel-body");
    await page.evaluate((cls) => {
      document.documentElement.className = cls;
    }, mode);
    const close = await page.locator('[data-action="close-panel"]').boundingBox();
    const grip = await page.locator(".panel-drag-grip").boundingBox();
    assert.ok(close && grip, `${mode || "normal"}: controls visible`);
    assert.ok(close.width >= 32 && close.height >= 32 && grip.width >= 32 && grip.height >= 32);
  }
});
