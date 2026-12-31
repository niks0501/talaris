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
  detail.highlights = [{
    id: "q-1", note: "", heard: false, hidden: [], index: 0, first: 9, last: 20, checked: false, text: answer.text,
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
            detail.highlights.push({
              id: "q-2", labels: [], note: "", heard: false, hidden: [], index: 1, first: args.first, last: args.last, checked: false, text: line.text,
              speaker: line.speaker, participant_code: line.participant_code, time_range: "0:47–0:58" });
            break;
          case "replace_words":
            line.text = args.text;
            detail.fixes = [{ picked: false, index: 0, first: 30, last: 30, was_text: "fine", now_text: "nine", by_talaris: false }];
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
