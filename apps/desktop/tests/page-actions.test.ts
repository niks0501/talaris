import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";
import { createPracticeDetail, TIP_IDS } from "../src/practice.ts";
import { makeSnapshot } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

// The page split must preserve the journey through both real entry points, including IPC arguments.
test("Review checks, quotes, fixes, undoes, changes speaker and opens themes; panel records and stops", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const base = server.resolvedUrls!.local[0];
  const page = await desktopPage(t);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  const detail = createPracticeDetail();
  detail.job_id = snapshot.jobs[0].job_id;
  detail.interview_id = snapshot.jobs[0].interview_id;
  detail.heard = [{ first: 9, last: 20 }, { first: 27, last: 39 }];
  const answer = detail.turns[1];
  detail.highlights = [{ index: 0, first: 9, last: 20, checked: false, text: answer.text,
    speaker: answer.speaker, participant_code: answer.participant_code, labels: ["Quiet"], time_range: "0:12–0:22" }];
  detail.queue = [{ kind: "quote", turn_index: 1, first: 9, last: 20, start_ms: 12000, end_ms: 22000 }];
  const calls: unknown[] = [];
  await page.exposeFunction("recordCommand", (name: string, args: unknown) => calls.push([name, args]));
  await page.addInitScript(({ snapshot, detail }) => {
    const callbacks = new Map<number, (event: unknown) => void>();
    const listeners = new Map<string, number>();
    const line = detail.turns[3];
    const original = line.text;
    Object.assign(window, { __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(handler: (event: unknown) => void) {
        const id = callbacks.size + 1;
        callbacks.set(id, handler);
        return id;
      },
      async invoke(name: string, args: { handler: number; event: string; first: number; last: number; text: string; label: string }) {
        switch (name) {
          case "plugin:event|listen": listeners.set(args.event, args.handler); return args.handler;
          case "get_snapshot": return structuredClone(snapshot);
          case "get_job_detail": return structuredClone(detail);
          case "list_models": case "list_input_devices": case "suggest_labels": return [];
          case "play_passage": return 1;
          case "await_passage": return { completed: true, detail, study_unsaved: false };
          case "get_recording_status": return snapshot.recording;
          case "get_theme_table": return { rows: [], people: [], left_out: [], left_out_count: 0, first_left_out: null };
        }
        const record = Reflect.get(window, "recordCommand");
        switch (name) {
          case "check_passage":
            detail.highlights[0].checked = true;
            detail.has_locked_labelled_quote = true;
            detail.queue = [];
            break;
          case "add_highlight":
            detail.highlights.push({ index: 1, first: args.first, last: args.last, checked: false, text: line.text,
              speaker: line.speaker, participant_code: line.participant_code, time_range: "0:47–0:58" });
            break;
          case "replace_words":
            line.text = args.text;
            detail.fixes = [{ index: 0, first: 30, last: 30, was_text: "fine", now_text: "nine", by_talaris: false }];
            break;
          case "undo_fix": line.text = original; detail.fixes = []; break;
          case "assign_speaker": line.speaker = args.label; line.participant_code = detail.participant_codes[args.label]; break;
          case "start_recording": case "stop_recording": {
            await record(name, args ?? {});
            snapshot.recording.active = name === "start_recording";
            callbacks.get(listeners.get("talaris://state")!)?.({ payload: snapshot });
            return structuredClone(snapshot);
          }
          default: return null;
        }
        await record(name, args);
        return structuredClone(detail);
      },
    } });
  }, { snapshot, detail });
  const action = (name: string, extra = "") => page.locator(`[data-action="${name}"]${extra}`);
  const jobId = detail.job_id;
  await page.goto(`${base}review.html?job=${jobId}`);
  await action("sounds-right").click();
  await action("sounds-right").filter({ hasText: "Locked" }).waitFor();
  const lastLine = action("select-turn", '[data-turn-index="3"]');
  await lastLine.click();
  await action("quote-passage").click();
  await action("quote-passage", '[aria-pressed="true"]').waitFor();
  await action("open-fix-words").click();
  const text = detail.turns[3].text.replace("fine", "nine");
  await page.locator("#rev-fix-input").fill(text);
  await action("save-fix").click();
  await lastLine.filter({ hasText: "nine" }).waitFor();
  await action("toast-undo").click();
  await lastLine.filter({ hasText: "fine" }).waitFor();
  await action("menu-speaker", '[data-turn-index="3"]').click();
  await action("assign-speaker", '[data-speaker="Interviewer"]').click();
  await action("menu-speaker", '[data-turn-index="3"]').filter({ hasText: "INT" }).waitFor();
  await action("open-theme-table").first().click();
  await page.getByRole("heading", { name: "Theme table" }).waitFor();
  await page.goto(base);
  await action("start-record").click();
  await action("stop-record").click();
  await action("start-record").waitFor();
  assert.deepEqual(errors, []);
  const range = { jobId, first: 27, last: 39 };
  assert.deepEqual(calls, [
    ["check_passage", { jobId, first: 9, last: 20 }],
    ["add_highlight", { ...range, checked: false }],
    ["replace_words", { ...range, text }],
    ["undo_fix", { jobId, fixIndex: 0 }],
    ["assign_speaker", { ...range, label: "Interviewer" }],
    ["start_recording", { interviewId: null }], ["stop_recording", {}],
  ]);
});

// Intent (the user's plan, "redraw only the passage that changed"): an edit replaces only what changed,
// keeps focus and scroll, and is not read back from the app a second time.
test("Review redraws only the checked passage, reads its own edit once and nothing for an unchanged state", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  await page.setViewportSize({ width: 900, height: 420 });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  const detail = createPracticeDetail();
  detail.job_id = snapshot.jobs[0].job_id;
  detail.interview_id = snapshot.jobs[0].interview_id;
  detail.heard = [{ first: 9, last: 20 }];
  const answer = detail.turns[1];
  detail.highlights = [{ index: 0, first: 9, last: 20, checked: false, text: answer.text,
    speaker: answer.speaker, participant_code: answer.participant_code, labels: ["Quiet"], time_range: "0:12–0:22" }];
  detail.queue = [{ kind: "quote", turn_index: 1, first: 9, last: 20, start_ms: 12000, end_ms: 22000 }];
  await page.addInitScript(({ snapshot, detail }) => {
    const callbacks = new Map<number, (event: unknown) => void>();
    const listeners = new Map<string, number>();
    const reads: string[] = [];
    const emit = (event: string, payload: unknown) => callbacks.get(listeners.get(event)!)!({ payload });
    Object.assign(window, { emit, reads, __TAURI_INTERNALS__: {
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
          case "get_job_detail": reads.push(name); return structuredClone(detail);
          case "list_models": case "list_input_devices": case "suggest_labels": return [];
          case "check_passage":
            detail.highlights[0].checked = true;
            detail.has_locked_labelled_quote = true;
            detail.queue = [];
            // The app announces the change before it answers.
            emit("talaris://job-changed", { jobId: detail.job_id, by: { window: "main", command: name } });
            emit("talaris://state", structuredClone(snapshot));
            return structuredClone(detail);
          default: return null;
        }
      },
    } });
  }, { snapshot, detail });
  await page.goto(`${server.resolvedUrls!.local[0]}review.html?job=${detail.job_id}`);
  await page.locator('[data-action="sounds-right"]').waitFor();
  const before = await page.evaluate(() => {
    const turns = [...document.querySelectorAll(".rev-turn")];
    turns.forEach((turn, i) => Object.assign(turn, { first: i }));
    const scroll = document.querySelector(".rev-scroll")!;
    scroll.scrollTop = 120;
    const focused = turns[2].querySelector<HTMLElement>("button")!;
    focused.focus({ preventScroll: true });
    Object.assign(focused, { held: true });
    const top = turns[1].getBoundingClientRect().top;
    // A click from a script leaves the focus where it is, as a keyboard shortcut does.
    document.querySelector<HTMLElement>('[data-action="sounds-right"]')!.click();
    return { turns: turns.length, scroll: scroll.scrollTop, top };
  });
  assert.equal(before.scroll, 120, "the page is long enough to scroll");
  await page.locator('[data-action="sounds-right"]').filter({ hasText: "Locked" }).waitFor();
  const after = await page.evaluate(() => ({
    same: [...document.querySelectorAll(".rev-turn")].map(turn => "first" in turn),
    focus: "held" in document.activeElement!,
    top: document.querySelectorAll(".rev-turn")[1].getBoundingClientRect().top,
    reads: (window as unknown as { reads: string[] }).reads.length,
  }));
  assert.equal(after.same.length, before.turns);
  assert.deepEqual(after.same, after.same.map((_, i) => i !== 1), "only the checked passage is a new element");
  assert.equal(after.focus, true);
  // The finished card arrives above the passage, and the passage stays where the reader had it.
  assert.ok(Math.abs(after.top - before.top) < 1, `the passage moved from ${before.top} to ${after.top}`);
  assert.equal(after.reads, 1, "the page's own edit is not read back");

  const redrawn = await page.evaluate(async (snapshot) => {
    let changes = 0;
    const observer = new MutationObserver(records => {
      // Glass gets its filter a frame after it is drawn; that is not a redraw.
      changes += records.filter(r => !(r.attributeName === "style" && (r.target as Element).matches(".glass"))).length;
    });
    observer.observe(document.querySelector(".rev-shell")!, { subtree: true, childList: true, attributes: true, characterData: true });
    (window as unknown as { emit(event: string, payload: unknown): void }).emit("talaris://state", snapshot);
    await new Promise(done => setTimeout(done, 100));
    return changes;
  }, snapshot);
  assert.equal(redrawn, 0, "a state event that changes nothing draws nothing");
  const scrolled = () => page.evaluate(() => document.querySelector(".rev-scroll")!.scrollTop);
  const held = await scrolled();

  // Work no window asked for, and another window's edit, are still read.
  for (const [i, by] of [null, { window: "panel", command: "add_highlight" }].entries()) {
    await page.evaluate(([jobId, by]) => {
      (window as unknown as { emit(event: string, payload: unknown): void }).emit("talaris://job-changed", { jobId, by });
    }, [detail.job_id, by] as const);
    await page.waitForFunction(n => (window as unknown as { reads: string[] }).reads.length === n, i + 2);
  }
  assert.equal(await scrolled(), held);
  assert.deepEqual(errors, []);
});
