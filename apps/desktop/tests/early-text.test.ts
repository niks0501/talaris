import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";
import { createPracticeDetail, TIP_IDS } from "../src/practice.ts";
import { makeSnapshot } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

// Intent: on a long recording each finished passage can be read at once, and a new
// one neither moves the reader nor offers corrections before the text is whole.
test("Review adds each finished passage under the one being read", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 900, height: 420 });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  const job = snapshot.jobs[0];
  Object.assign(job, { has_raw_transcript: false, transcribing: true, chunks_done: 1, chunks_total: 12 });
  const detail = createPracticeDetail();
  Object.assign(detail, { job_id: job.job_id, has_raw_transcript: false, words: [], turns: [], highlights: [], queue: [] });
  await page.addInitScript(({ snapshot, detail }) => {
    const callbacks = new Map<number, (event: unknown) => void>();
    const listeners = new Map<string, number>();
    const passages = Array.from({ length: 12 }, (_, i) => ({ start_ms: i * 20_000, text: `Passage one, line ${i + 1}.` }));
    detail.early_text = { up_to_ms: 300_000, passages };
    const early = detail.early_text;
    const next = () => {
      early.up_to_ms = 598_000;
      early.passages.push({ start_ms: 303_000, text: "The second part arrived." });
      snapshot.jobs[0].chunks_done = 2;
      callbacks.get(listeners.get("talaris://state")!)!({ payload: structuredClone(snapshot) });
    };
    Object.assign(window, { next, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(handler: (event: unknown) => void) {
        const id = callbacks.size + 1;
        callbacks.set(id, handler);
        return id;
      },
      async invoke(name: string, args: { handler: number; event: string }) {
        switch (name) {
          case "plugin:event|listen": listeners.set(args.event, args.handler); return args.handler;
          case "get_snapshot": return structuredClone(snapshot);
          case "get_job_detail": return structuredClone(detail);
          case "list_models": case "list_input_devices": case "suggest_labels": return [];
          default: return null;
        }
      },
    } });
  }, { snapshot, detail });
  await page.goto(`${server.resolvedUrls!.local[0]}review.html?job=${job.job_id}`);
  await page.getByText("Text so far, up to 5:00.").waitFor();
  const before = await page.evaluate(() => {
    const scroll = document.querySelector(".rev-scroll")!;
    scroll.scrollTop = 200;
    Object.assign(document.querySelector(".rev-early")!, { held: true });
    const top = scroll.scrollTop;
    (window as unknown as { next(): void }).next();
    return top;
  });
  assert.equal(before, 200, "the text is long enough to scroll");
  await page.getByText("The second part arrived.").waitFor();
  assert.equal(await page.getByText("Text so far, up to 9:58.").count(), 1);
  assert.deepEqual(await page.evaluate(() => [
    document.querySelector(".rev-scroll")!.scrollTop,
    "held" in document.querySelector(".rev-early")!,
    document.querySelectorAll('[data-action="open-fix-words"], [data-action="quote-passage"]').length,
  ]), [200, true, 0]);
  assert.deepEqual(errors, []);
});
