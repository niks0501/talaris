import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createServer } from "vite";
import { TIP_IDS } from "../src/practice.ts";
import { makeSnapshot } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

// Intent: the user asked that no window shows a path, a code or system error text.
const RAW = "C:\\Talaris\\jobs\\job-1\\run_manifest.json: Access is denied. (os error 5)";
const SCRIPT = "Cannot read properties of undefined (reading 'turns')";
const GENERAL = "Talaris could not finish that. Try again. If it keeps happening, restart Talaris.";
const PLAIN = "Another app is using the file. Close it there, then try again.";
const REFUSALS = [
  { name: "raw-path", refusal: RAW, script: false, shown: GENERAL },
  { name: "script-error", refusal: SCRIPT, script: true, shown: GENERAL },
  { name: "plain-words", refusal: { plain: PLAIN }, script: false, shown: PLAIN },
] as const;

async function refusedWindow(t: TestContext, label: "main" | "review", command: string, refusal: unknown, script: boolean) {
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
  await page.addInitScript(({ snapshot, label, command, refusal, script }) => {
    let callbacks = 0;
    Object.assign(window, { __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback: () => ++callbacks,
      async invoke(name: string) {
        if (name === command) {
          if (script) throw new TypeError(String(refusal));
          throw refusal;
        }
        switch (name) {
          case "get_snapshot": return structuredClone(snapshot);
          case "list_models": case "list_input_devices": case "suggest_labels": return [];
          default: return null;
        }
      },
    } });
  }, { snapshot, label, command, refusal, script });
  const file = label === "main" ? "index.html" : `review.html?job=${snapshot.jobs[0].job_id}`;
  await page.goto(`${server.resolvedUrls!.local[0]}${file}`);
  return page;
}

for (const { name, refusal, script, shown } of REFUSALS) {
  for (const [label, command] of [["review", "get_job_detail"], ["main", "start_recording"]] as const) {
    const view = label === "review" ? "Review" : "the tray panel";
    test(`${view} answers a ${name} refusal in plain words`, async (t) => {
      const page = await refusedWindow(t, label, command, refusal, script);
      if (label === "main") await page.locator('[data-action="start-record"]').first().click();
      const banner = page.locator(label === "review" ? ".banner-danger" : ".notice[role=alert]").first();
      await banner.waitFor();
      const pictures = process.env.PLAIN_ERROR_PICTURES;
      if (pictures) await page.screenshot({ path: join(pictures, `${label}-${name}.png`) });
      // WHY: the panel names a file held by another app over the action.
      const heading = shown.startsWith("Another app is using") ? /The file is in use/ : /Recording did not start/;
      const words = await page.locator("body").innerText();
      assert.doesNotMatch(words, /os error|run_manifest|C:\\|reading 'turns'|\[object/);
      assert.match(await banner.innerText(), new RegExp(shown.replaceAll(".", "\\.")));
      assert.match(await banner.innerText(), label === "review" ? /This interview did not open/ : heading);
    });
  }
}
