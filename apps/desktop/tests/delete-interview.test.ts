import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer } from "vite";
import { createPracticeDetail, TIP_IDS } from "../src/practice.ts";
import { makeSnapshot } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

// Intent: (the bug report) deleting an interview never shows a missing run_manifest.json.
// The stand-in follows the delete_job command: a background listen it stops announces the interview,
// the folder goes, then the command announces the interview itself and sends the new state.
async function bannersAfterDelete(t: TestContext, listening: boolean, study = false): Promise<string[]> {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  const detail = createPracticeDetail();
  detail.job_id = snapshot.jobs[0].job_id;
  await page.addInitScript(({ snapshot, detail, listening }) => {
    const callbacks = new Map<number, (event: unknown) => void>();
    const listeners = new Map<string, number>();
    const emit = (event: string, payload: unknown) => callbacks.get(listeners.get(event)!)!({ payload });
    let deleting = false;
    let removed = () => {};
    const gone = new Promise<void>((done) => { removed = done; });
    Object.assign(window, { __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "review" }, currentWebview: { label: "review" } },
      transformCallback(handler: (event: unknown) => void) {
        callbacks.set(callbacks.size + 1, handler);
        return callbacks.size;
      },
      async invoke(name: string, args: { handler: number; event: string }) {
        switch (name) {
          case "plugin:event|listen": listeners.set(args.event, args.handler); return args.handler;
          case "get_snapshot": return structuredClone(snapshot);
          case "get_study":
            if (!deleting) return { contexts: [], cues: [], text: "", times_text: "", error: null, stamp: "1", times_stamp: "1" };
            await gone;
            throw new Error("Your saved interviews are locked on this PC.");
          case "get_job_detail":
            if (!deleting) return structuredClone(detail);
            await gone;
            throw `C:\\Talaris\\jobs\\${detail.job_id}\\run_manifest.json: The system cannot find the path specified. (os error 3)`;
          case "delete_job": {
            deleting = true;
            if (listening) emit("talaris://job-changed", { jobId: detail.job_id, by: null });
            removed();
            emit("talaris://job-changed", { jobId: detail.job_id, by: { window: "review", command: name } });
            const left = { ...structuredClone(snapshot), jobs: snapshot.jobs.filter((j) => j.job_id !== detail.job_id) };
            emit("talaris://state", left);
            return left;
          }
          case "list_models": case "list_input_devices": case "suggest_labels": return [];
          default: return null;
        }
      },
    } });
  }, { snapshot, detail, listening });
  await page.goto(`${server.resolvedUrls!.local[0]}review.html?job=${detail.job_id}`);
  if (study) {
    await page.locator('[data-action="open-study"]').first().click();
    await page.locator('[data-action="study-back"]').waitFor();
  }
  await page.locator('[data-action="menu-more"]').first().click();
  await page.locator('[data-action="open-delete"]').click();
  await page.locator('[data-action="confirm-delete"]').click();
  await page.getByText("Interview deleted.").waitFor();
  return page.locator(".banner-danger").allInnerTexts();
}

test("Deleting the open interview shows no error", async (t) => {
  assert.deepEqual(await bannersAfterDelete(t, false), []);
});

test("Deleting the open interview while it is listened to shows no error", async (t) => {
  assert.deepEqual(await bannersAfterDelete(t, true), []);
});

test("Deleting during a second listen with Study cues open shows no error", async (t) => {
  assert.deepEqual(await bannersAfterDelete(t, true, true), []);
});
