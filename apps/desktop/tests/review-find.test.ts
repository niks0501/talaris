import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";
import { passageHits } from "../src/review-find.ts";
import { coveredWords, turnWords } from "../src/check-quotes.ts";
import { createPracticeDetail, TIP_IDS } from "../src/practice.ts";
import { makeSnapshot } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

test("Masks and covers break phrases and never contribute to counts", () => {
  const detail = createPracticeDetail();
  detail.words = detail.turns.flatMap(turn => turnWords(detail, turn));
  detail.words[2].text = "not";
  detail.words[4].text = "[redacted]";
  detail.words[5].text = "[name]";
  const words = turnWords(detail, detail.turns[0]);
  const denied = new Set(coveredWords(detail, { first: 0, last: 8 }, "until_heard").keys());
  assert.ok(denied.has(2));
  for (const query of ["not", "do not", "do like", "name", "redacted"]) {
    assert.deepEqual(passageHits(0, words, query, denied), []);
  }
});

test("Find uses only visible words, moves without checking and plays only on request", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  snapshot.settings.my_words = [{ text: "library it", hidden: true }];
  const detail = createPracticeDetail();
  detail.job_id = snapshot.jobs[0].job_id;
  detail.words = detail.turns.flatMap(turn => turnWords(detail, turn));
  detail.words[12].text = "and";
  detail.words[13].text = "someone@example.org";
  detail.words[14].text = "0917";
  detail.words[15].text = "1234567";
  detail.words[10].hidden = true;
  detail.words[11].text = "Tahimik,";
  detail.words[11].fixed = true;
  detail.marks = [detail.marks[0]];
  await page.addInitScript(({ snapshot, detail }) => {
    const calls: string[] = [];
    const callbacks: ((event: unknown) => void)[] = [];
    const listeners = new Map<string, number>();
    const emit = (event: string, payload: unknown) => callbacks[listeners.get(event)!]({ payload });
    Object.assign(window, { calls, emit, detail, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(handler: (event: unknown) => void) { return callbacks.push(handler) - 1; },
      async invoke(name: string, args: { handler: number; event: string; jobId: string }) {
        if (name === "plugin:event|listen") {
          listeners.set(args.event, args.handler);
          return args.handler;
        }
        calls.push(name);
        if (name === "get_snapshot") return structuredClone(snapshot);
        if (name === "get_job_detail") return structuredClone({ ...detail, job_id: args.jobId });
        if (name === "play_passage") throw new Error("No audio");
        if (name === "suggest_labels") return [];
        return null;
      },
    } });
  }, { snapshot, detail });
  await page.goto(`${server.resolvedUrls!.local[0]}review.html?job=${detail.job_id}`);
  await page.locator(".rev-turn").first().waitFor();
  const field = page.getByRole("textbox", { name: "Find in transcript" });
  const count = page.locator(".rev-find [role=status]");
  const commands = () => page.evaluate(() => (window as unknown as { calls: string[] }).calls.filter(
    name => ["play_passage", "await_passage", "check_passage", "add_highlight"].includes(name)));
  await page.keyboard.press("Control+f");
  assert.equal(await field.count(), 1);
  for (const query of ["library", "quiet", "example.org", "0917", "is tahimik", "the tahimik", ".*"]) {
    await field.fill(query);
    assert.match(await count.innerText(), /No matches/);
  }
  await field.fill("TAHIMIK, and");
  assert.match(await count.innerText(), /1 of 1/);
  await field.fill("about");
  assert.match(await count.innerText(), /1 of 2/);
  await page.keyboard.press("Enter");
  assert.match(await count.innerText(), /2 of 2/);
  await page.keyboard.press("Shift+Enter");
  assert.match(await count.innerText(), /1 of 2/);
  await page.locator('[data-action="menu-more"]').click();
  await page.getByText("Marked moments only", { exact: true }).click();
  await field.fill("focus");
  assert.match(await count.innerText(), /No matches/);
  await page.getByText("Show full transcript").click();
  assert.match(await count.innerText(), /1 of 1/);
  await field.press("Enter");
  assert.deepEqual(await commands(), []);
  await page.locator('[data-action="play-passage"][data-turn-index="3"]').click();
  await page.getByText("The recording did not play").waitFor();
  assert.deepEqual(await commands(), ["play_passage"]);
  await page.evaluate(() => {
    const { detail, emit } = window as unknown as { detail: ReturnType<typeof createPracticeDetail>; emit(event: string, payload: unknown): void };
    detail.words[39].text = "concentrate.";
    detail.has_audio = false;
    emit("talaris://job-changed", { jobId: detail.job_id, by: null });
  });
  await page.getByText("Sound file missing").waitFor();
  assert.match(await count.innerText(), /No matches/);
  await field.fill("concentrate");
  assert.match(await count.innerText(), /1 of 1/);
  assert.ok(await page.locator('[data-action="play-passage"]').isDisabled());
  await field.press("Escape");
  assert.equal(await field.count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Find in transcript");
  await page.keyboard.press("Control+f");
  assert.equal(await field.inputValue(), "");
  await field.fill("concentrate");
  await page.evaluate(() => (window as unknown as { emit(event: string, payload: string): void }).emit("talaris://select-job", "other"));
  await field.waitFor({ state: "detached" });
  await page.keyboard.press("Control+f");
  assert.equal(await field.inputValue(), "");
});
