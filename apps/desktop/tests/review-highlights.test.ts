import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";
import { api } from "../src/api.ts";
import type { ExcerptsRequest } from "../src/types.ts";
import { createAskState, forInterview, renderAskSheet, SUMMARY_SUGGESTION, suggestSummary } from "../src/ask-ai.ts";
import { turnWords } from "../src/check-quotes.ts";
import { createPracticeDetail, TIP_IDS } from "../src/practice.ts";
import type { AskState } from "../src/ask-ai.ts";
import { controller, detail as askDetail } from "./ask-fixtures.ts";
import { makeSnapshot } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

type Call = { name: string; args: { request: ExcerptsRequest; shown?: string; stamp?: string } };

test("Highlights are chosen, previewed and copied without changing the recording, and are forgotten on leaving", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  const detail = createPracticeDetail();
  detail.job_id = snapshot.jobs[0].job_id;
  detail.words = detail.turns.flatMap(turn => turnWords(detail, turn));
  detail.marks = [detail.marks[0], { ...detail.marks[0], offset_ms: detail.marks[0].offset_ms + 200 }];
  await page.addInitScript(({ snapshot, detail }) => {
    const calls: { name: string; args: unknown }[] = [];
    const callbacks: ((event: unknown) => void)[] = [];
    const listeners = new Map<string, number>();
    const emit = (event: string, payload: unknown) => callbacks[listeners.get(event)!]({ payload });
    const copies = [
      { ok: true, changed: false, message: { plain: "Copied." }, text: "" },
      { ok: false, changed: false, message: { plain: "Windows did not accept the copy." }, text: "Lines to copy by hand" },
      { ok: false, changed: true, message: { plain: "The source changed, so nothing was copied." }, text: "" },
    ];
    Object.assign(window, { calls, emit, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(handler: (event: unknown) => void) { return callbacks.push(handler) - 1; },
      async invoke(name: string, args: { handler: number; event: string; jobId: string; request?: { picked: unknown[]; selected: unknown[] } }) {
        if (name === "plugin:event|listen") {
          listeners.set(args.event, args.handler);
          return args.handler;
        }
        calls.push({ name, args: structuredClone(args) });
        if (name === "get_snapshot") return structuredClone(snapshot);
        if (name === "get_job_detail") return structuredClone({ ...detail, job_id: args.jobId });
        if (name === "get_excerpts") {
          const { picked, selected } = args.request!;
          return { text: `Excerpts of ${picked.length}${selected.length ? ` + ${selected.length}` : ""}`, stamp: "s" };
        }
        if (name === "copy_excerpts") return copies.shift();
        if (name === "suggest_labels") return [];
        return null;
      },
    } });
  }, { snapshot, detail });
  await page.goto(`${server.resolvedUrls!.local[0]}review.html?job=${detail.job_id}`);
  await page.locator(".rev-turn").first().waitFor();
  const calls = () => page.evaluate(() => (window as unknown as { calls: Call[] }).calls);
  const sheet = page.locator('aside[aria-label="Highlights"]');
  const copy = sheet.locator('[data-action="highlight-copy"]');
  const preview = sheet.getByLabel("Text that will be copied");
  const focused = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.action);

  await page.getByRole("button", { name: "Highlights" }).click();
  await sheet.waitFor();
  assert.ok(await copy.isDisabled(), "nothing is chosen for the reader");
  const last = detail.turns.at(-1)!;
  await page.locator(`#hl-pick-${last.index}`).check();
  await sheet.getByRole("button", { name: /^Add the passage marked at/ }).first().click();
  assert.equal(await focused(), "close-highlights", "Add is spent; focus stays in the sheet");
  assert.deepEqual(await sheet.getByRole("button", { name: /^Add the passage marked at/ }).allInnerTexts(), ["Added", "Added"]);
  await preview.filter({ hasText: "Excerpts of 2" }).waitFor();
  await sheet.getByRole("button", { name: /^Show the passage at/ }).first().click();
  await preview.focus();
  for (const key of ["Space", "Enter", "q", "n", "f"]) await page.keyboard.press(key);
  const asked = (await calls()).filter(c => c.name === "get_excerpts").at(-1)!.args.request;
  assert.deepEqual(asked.picked, [...asked.picked].sort((a, b) => a[0] - b[0]));
  assert.equal(asked.picked.at(-1)![0], last.start_ms);

  await copy.click();
  await page.getByText("Copied privately. Paste it yourself.").waitFor();
  const sent = (await calls()).find(c => c.name === "copy_excerpts")!.args;
  assert.deepEqual([sent.shown, sent.stamp], ["Excerpts of 2", "s"]);
  await copy.click();
  await sheet.getByText("select the text above").waitFor();
  assert.equal(await sheet.getByText("Excerpts of 2").count(), 1);
  await copy.click();
  await sheet.getByText("The source changed, so nothing was copied.").waitFor();
  assert.equal(await sheet.getByText("select the text above").count(), 0);

  await preview.waitFor();
  const word = (index: number) => page.locator(`.rev-word[data-word-index="${index}"]`);
  const opening = detail.turns[0];
  await word(opening.first_word + 1).hover();
  await page.mouse.down();
  await word(opening.first_word + 2).hover();
  await page.mouse.up();
  await sheet.getByRole("button", { name: "Add selected words" }).click();
  await preview.filter({ hasText: "Excerpts of 2 + 1" }).waitFor();
  const words = (await calls()).filter(c => c.name === "get_excerpts").at(-1)!.args.request;
  assert.deepEqual(words.selected, [[detail.words![opening.first_word + 1].start_ms, detail.words![opening.first_word + 2].end_ms]]);
  await sheet.getByRole("button", { name: /^Show the passage at/ }).last().click();
  await sheet.getByRole("button", { name: /^(Add selected words|Selected words added)$/ }).waitFor({ state: "detached" });
  await sheet.getByRole("button", { name: /^Show the words at/ }).click();
  await sheet.getByRole("button", { name: "Selected words added" }).waitFor();
  await sheet.getByRole("button", { name: /^Remove the words at/ }).click();
  await preview.filter({ hasText: /^Excerpts of 2$/ }).waitFor();
  await page.evaluate(({ jobId, turns }) => {
    const { emit, __TAURI_INTERNALS__ } = window as unknown as {
      emit(event: string, payload: unknown): void;
      __TAURI_INTERNALS__: { invoke(name: string, args: unknown): Promise<unknown> };
    };
    const invoke = __TAURI_INTERNALS__.invoke;
    __TAURI_INTERNALS__.invoke = async (name, args) => {
      const out = await invoke(name, args);
      return name === "get_job_detail" ? { ...(out as object), turns } : out;
    };
    emit("talaris://job-changed", { jobId, by: null });
  }, { jobId: detail.job_id, turns: [...detail.turns.slice(0, -1), { ...last, end_ms: last.end_ms + 1 }] });
  await sheet.getByText("changed. Remove it, then choose it again.").waitFor();
  assert.ok(await copy.isDisabled());
  assert.equal(await preview.count(), 0);
  await sheet.getByRole("button", { name: /^Remove the passage at/ }).last().click();
  assert.equal(await focused(), "close-highlights", "not the next row's Remove");
  await preview.filter({ hasText: "Excerpts of 1" }).waitFor();

  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Highlights (1)" }).click();
  await preview.waitFor();
  await page.evaluate(() => (window as unknown as { emit(event: string, payload: string): void }).emit("talaris://select-job", "other"));
  await sheet.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Highlights", exact: true }).click();
  assert.ok(await copy.isDisabled());

  const writes = (await calls()).map(c => c.name).filter(name =>
    /^(add|set|remove|save|lock|check|unlock|restore|export|copy|play)_/.test(name) && name !== "copy_excerpts");
  assert.deepEqual(writes, []);
});

test("Summarize only fills an empty question of your own", async (t) => {
  const sent: string[] = [];
  t.mock.method(api, "askPreview", async () => { sent.push("preview"); return null as never; });
  for (const send of ["askStart", "askSendDraft", "copyPrivately"] as const) {
    t.mock.method(api, send, async () => { sent.push(send); return null as never; });
  }
  const ask: AskState = createAskState();
  forInterview(ask, "library");
  ask.screen = "share";
  ask.question = "own";
  ask.scope = "picked";
  const offered = () => renderAskSheet(ask, askDetail).includes('data-action="ask-summarize"');
  assert.ok(offered());

  const field = { value: "", dataset: { ask: "own" } } as unknown as HTMLInputElement;
  suggestSummary(field, controller(ask, () => "[]").typed);
  await new Promise(done => setImmediate(done));

  assert.equal(ask.own, SUMMARY_SUGGESTION);
  assert.equal(offered(), false, "words already there are not replaced");
  assert.equal(ask.scope, "picked");
  assert.equal(ask.picked.size, 0);
  assert.deepEqual(sent, ["preview"], "only the text shown on this PC is rebuilt");
});
