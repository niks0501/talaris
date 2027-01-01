import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createServer } from "vite";
import manifest from "../package.json" with { type: "json" };
import { TIP_IDS } from "../src/practice.ts";
import { makeSnapshot } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

/** What the core sends for a run manifest that is not there, and for a file another app holds. */
const MISSING = {
  plain: "One of its files is missing or cannot be read. Try again. If it keeps happening, restart Talaris.",
  detail: { cause: "file missing", windows: 3 },
};
const FIXABLE = { plain: "Another app is using the file. Close it there, then try again." };

async function refusedWindow(t: TestContext, label: "main" | "review", command: string, refusal: unknown) {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  await page.setViewportSize(label === "main" ? { width: 372, height: 620 } : { width: 1100, height: 740 });
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  snapshot.settings.mic_setup_done = true;
  snapshot.settings.listening_setup_done = true;
  snapshot.settings.my_words_setup_done = true;
  snapshot.settings.speech_files_setup_done = true;
  await page.addInitScript(({ snapshot, label, command, refusal }) => {
    let callbacks = 0;
    Object.assign(window, { __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback: () => ++callbacks,
      async invoke(name: string, args?: { text?: string }) {
        if (name === command) throw refusal;
        switch (name) {
          case "get_snapshot": return structuredClone(snapshot);
          case "copy_privately":
            Object.assign(window, { copied: args!.text });
            return { ok: true, message: { plain: "Copied." }, text: args!.text };
          case "list_models": case "list_input_devices": case "suggest_labels": return [];
          default: return null;
        }
      },
    } });
  }, { snapshot, label, command, refusal });
  const file = label === "main" ? "index.html" : `review.html?job=${snapshot.jobs[0].job_id}`;
  await page.goto(`${server.resolvedUrls!.local[0]}${file}`);
  if (label === "main") await page.locator('[data-action="start-record"]').first().click();
  const notice = page.locator(label === "review" ? ".banner-danger" : ".notice[role=alert]").first();
  await notice.waitFor();
  return { page, notice };
}

// Intent: a failure with no fix copies one line for a public support report, which never
// shows on screen; a failure the person can fix offers no such button.
for (const [label, command, doing] of [["review", "get_job_detail", "open interview"], ["main", "start_recording", "start recording"]] as const) {
  const view = label === "review" ? "Review" : "the tray panel";

  test(`${view} copies the details of a failure with no fix`, async (t) => {
    const { page, notice } = await refusedWindow(t, label, command, MISSING);
    const pictures = process.env.PLAIN_ERROR_PICTURES;
    if (pictures) await page.screenshot({ path: join(pictures, `${label}-details.png`) });
    assert.doesNotMatch(await page.locator("body").innerText(), /Windows 3|Talaris \d/);
    await notice.getByRole("button", { name: "Copy details" }).click();
    await page.getByText("Details copied").waitFor();
    const copied = await page.evaluate(() => (window as unknown as { copied: string }).copied);
    assert.equal(copied, `Talaris ${manifest.version}, ${doing}, file missing, Windows 3`);
    if (label === "main") assert.equal(await notice.getByRole("button").count(), 2);
  });

  test(`${view} offers no details for a failure the person can fix`, async (t) => {
    const { page } = await refusedWindow(t, label, command, FIXABLE);
    assert.equal(await page.getByRole("button", { name: "Copy details" }).count(), 0);
  });
}
