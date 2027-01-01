/**
 * Intent for every test here, from the task that added these screens: "an
 * Unlock after Windows reset screen that never silently deletes data", a
 * recovery key with a Windows-reset warning, "Encrypted on this PC" on
 * Storage, and students told "what are the things that they could have lost,
 * they could have recovered, how could they recover it", and "an
 * unencrypted-copy warning on Copy interview to a folder".
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createProtectionUi,
  NO_PROTECTION,
  renderEncryptionStatus,
  renderGate,
  renderRecoveryKey,
} from "../src/protection-view.ts";
import { handleProtectionAction } from "../src/protection-actions.ts";
import { renderCopySheet, type ReviewUiState } from "../src/review-view.ts";

const LOCKED = { ...NO_PROTECTION, locked: true, can_unlock: true };

function actions(html: string): string[] {
  return [...html.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1]);
}

test("a locked screen asks for the key and starts fresh only after saying nothing is deleted", () => {
  const ui = createProtectionUi();
  const asking = renderGate(LOCKED, ui) ?? "";
  assert.match(asking, /data-field="recovery-code"/);
  assert.ok(actions(asking).includes("unlock-interviews"));
  assert.ok(!actions(asking).includes("start-fresh"));

  ui.confirmFresh = true;
  const confirming = renderGate(LOCKED, ui) ?? "";
  assert.match(confirming, /Nothing is deleted/);
  assert.deepEqual(actions(confirming), ["start-fresh", "keep-locked"]);
});

test("without a recovery key the locked screen offers no key field and says copies still open", () => {
  const html = renderGate({ ...LOCKED, can_unlock: false }, createProtectionUi()) ?? "";
  assert.doesNotMatch(html, /recovery-code/);
  assert.match(html, /Copies you saved elsewhere/);
});

test("Storage says Encrypted on this PC only when nothing was left plain", () => {
  assert.match(renderEncryptionStatus(NO_PROTECTION), /Encrypted on this PC/);
  const left = renderEncryptionStatus({ ...NO_PROTECTION, unsealed: 2 });
  assert.doesNotMatch(left, /Encrypted on this PC/);
  assert.match(left, /2 saved items are not encrypted/);
});

test("the recovery key page warns that a reset can cost interviews and that the key cannot bring back erased files", () => {
  const ui = createProtectionUi();
  ui.shownKey = "AB12C-D34EF";
  const html = renderRecoveryKey({ ...NO_PROTECTION, recovery_key: true }, ui);
  assert.match(html, /A Windows reset can cost you interviews/);
  assert.match(html, /cannot bring back erased files/);
  assert.deepEqual(actions(html), ["copy-recovery-key", "save-recovery-key"]);
});

test("interviews set aside can be brought back with a key typed on the recovery key page", () => {
  const html = renderRecoveryKey({ ...NO_PROTECTION, set_aside_interviews: 2 }, createProtectionUi());
  assert.match(html, /Bring back 2 interviews/);
  assert.ok(actions(html).includes("unlock-interviews"));
});

test("a wrong recovery key stays in the field with the reason", async () => {
  const sent: unknown[] = [];
  const previous = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: unknown) => {
        sent.push([command, args]);
        throw { plain: "That recovery key does not open these interviews." };
      },
    },
  };
  const ui = createProtectionUi();
  ui.code = "AB12C-D34EF";
  const said: string[] = [];
  try {
    await handleProtectionAction("unlock-interviews", ui, {
      render: () => {},
      toast: (message) => said.push(message),
      fail: (message) => said.push(message.plain),
    });
  } finally {
    (globalThis as Record<string, unknown>).window = previous;
  }
  assert.deepEqual(sent, [["unlock_with_recovery_key", { code: "AB12C-D34EF" }]]);
  const html = renderGate(LOCKED, ui) ?? "";
  assert.match(html, />AB12C-D34EF<\/textarea>/);
  assert.match(html, /role="alert">[\s\S]*?<span>That recovery key does not open these interviews\.</);
  assert.deepEqual(said, []);
});

test("Copy interview to a folder warns that the copy is not encrypted before a folder is chosen", () => {
  const html = renderCopySheet({
    view: "detail",
    detail: { job_id: "job-1" },
    copyingJobId: "job-1",
  } as ReviewUiState);
  assert.match(html, /The copy is not encrypted/);
  assert.deepEqual(actions(html), ["close-copy-sheet", "copy-choose-folder"]);
});
