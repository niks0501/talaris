import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { chromium, type Page } from "playwright-core";
import { createServer } from "vite";
import { makeSnapshot } from "./panel-fixtures.ts";

interface Mic { level: number; heard: boolean; open: boolean; calls: string[] }
type MicWindow = Window & { __mic: Mic };

// Intent: the microphone test stays open until the person stops it or leaves, and its bar follows
// the live level. The stand-in backend answers like the app's.
async function openPanel(t: TestContext, setup: boolean, viewport = { width: 372, height: 620 }): Promise<Page> {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });

  const snapshot = makeSnapshot({ jobs: [] });
  snapshot.settings.mic_setup_done = !setup;
  snapshot.settings.my_words_setup_done = !setup;
  snapshot.settings.speech_files_setup_done = true;
  await page.clock.install();
  await page.addInitScript((snap) => {
    const mic: Mic = { level: 0, heard: false, open: false, calls: [] };
    const invoke = async (command: string, args: { settings?: typeof snap.settings; deviceName?: string | null }) => {
      if (command === "get_snapshot") return snap;
      if (command === "save_settings") {
        snap.settings = args.settings!;
        return snap;
      }
      if (command === "list_input_devices") return [{ name: "Laptop Mic", is_default: true }, { name: "USB Headset", is_default: false }];
      if (command === "start_mic_test") {
        mic.calls.push(`start ${args.deviceName ?? "default"}`);
        Object.assign(mic, { open: true, heard: false });
      }
      if (command === "stop_mic_test") {
        mic.calls.push("stop");
        mic.open = false;
      }
      if (command === "read_mic_test") {
        mic.heard ||= mic.level >= 0.03;
        return mic.open ? { level: mic.level, heard: mic.heard, failure: null } : null;
      }
      return command.startsWith("list_") ? [] : null;
    };
    Object.assign(window, {
      __mic: mic,
      __TAURI_INTERNALS__: {
        invoke,
        transformCallback: () => 0,
        metadata: { currentWindow: { label: "panel" }, currentWebview: { label: "panel" } },
      },
    });
  }, snapshot);
  await page.goto(server.resolvedUrls!.local[0]);
  await page.locator(".dock").waitFor();
  return page;
}

const say = (page: Page, level: number) => page.evaluate((v) => { (window as unknown as MicWindow).__mic.level = v; }, level);
const calls = (page: Page) => page.evaluate(() => (window as unknown as MicWindow).__mic.calls.splice(0));
const bar = (page: Page) => page.locator(".mic-meter > i").evaluate((el) => (el as HTMLElement).style.transform);

async function barReads(page: Page, level: number, share: number) {
  await say(page, level);
  await page.clock.runFor(250);
  assert.equal(await bar(page), `scaleX(${share})`, `level ${level}`);
}

test("the bar follows the voice until the person stops or leaves", async (t) => {
  const page = await openPanel(t, false);
  const words = page.locator('.row:has([data-action="test-mic"]) .row-sub');
  const button = page.locator('[data-action="test-mic"]');
  await page.click('[data-action="tab"][data-tab="set"]');
  await button.click();
  assert.equal(await button.textContent(), "Stop");
  await barReads(page, 0.002, 0);

  await page.clock.runFor(4100);
  assert.equal(await words.textContent(), "No sound yet. Still listening.");
  assert.equal(await page.locator('[data-action="set-input-device"]').count(), 2);
  await barReads(page, 0.03, 0.39);
  assert.equal(await words.textContent(), "Talaris hears you");
  await page.clock.runFor(10_000);
  await barReads(page, 1, 1);
  await barReads(page, 0.001, 0);
  assert.deepEqual(await calls(page), ["start default"]);

  await page.click('[data-action="menu-mic"]');
  await page.click('[role="menuitem"][data-device="USB Headset"]');
  await page.clock.runFor(250);
  assert.deepEqual(await calls(page), ["start USB Headset"]);
  assert.equal(await button.textContent(), "Stop");

  await button.click();
  assert.deepEqual(await calls(page), ["stop"]);
  assert.equal(await page.locator(".mic-meter").count(), 0);

  for (const leave of ['[data-action="tab"][data-tab="rec"]', '[data-action="go-listening"]']) {
    await page.click('[data-action="tab"][data-tab="set"]');
    await button.click();
    await page.click(leave);
    assert.deepEqual((await calls(page)).slice(1), ["stop"], leave);
  }

  // Intent: Stop before a voice or four seconds returns to the first state.
  await page.click('[data-action="tab"][data-tab="set"]');
  await say(page, 0);
  await button.click();
  await button.click();
  assert.equal(await words.textContent(), "USB Headset");
  await calls(page);

  // Intent: the host ends a test on a minimize or a recording started elsewhere.
  await button.click();
  await page.clock.runFor(250);
  await page.evaluate(() => { (window as unknown as MicWindow).__mic.open = false; });
  await page.clock.runFor(250);
  assert.equal(await button.textContent(), "Test");
});

test("first open keeps the bar and Stop in view, and every way on ends the test", async (t) => {
  const page = await openPanel(t, true);
  const main = page.locator('[data-action="first-run-mic"]');
  for (const leave of ["open-practice", "skip-first-run", "finish-first-run"]) {
    await page.reload();
    await say(page, leave === "skip-first-run" ? 0 : 0.5);
    await main.click();
    await page.clock.runFor(leave === "skip-first-run" ? 4200 : 250);
    await page.locator(".mic-level .mic-meter, .welcome-setup .mic-meter").first().waitFor();
    await calls(page);
    await page.click(`[data-action="${leave}"]`);
    assert.deepEqual(await calls(page), ["stop"], leave);
  }

  for (const [width, height] of [[372, 620], [338, 564], [298, 496], [248, 414]]) {
    await page.setViewportSize({ width, height });
    for (const level of [0, 0.5]) {
      await page.reload();
      await say(page, level);
      await main.click();
      await page.clock.runFor(4200);
      for (const part of [".mic-meter", '[data-action="first-run-mic"]']) {
        const box = (await page.locator(part).boundingBox())!;
        const sheet = (await page.locator(".sheet-inner").boundingBox())!;
        assert.ok(box.y >= sheet.y - 1 && box.y + box.height <= sheet.y + sheet.height + 1, `${part} out of view at ${width}px, level ${level}`);
      }
    }
  }
});
