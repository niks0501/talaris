/**
 * Markup for what stands between a student and their interviews: preparing
 * what an earlier version saved, and the locked screen after a Windows reset.
 * The recovery key page's markup is here too, so the two ask for the key alike.
 */

import { icon } from "./icons.ts";
import type { ProtectionDto } from "./types.ts";

/** What the person has typed and opened on these screens, kept across renders. */
export interface ProtectionUi {
  code: string;
  error: string | null;
  confirmFresh: boolean;
  confirmNewKey: boolean;
  /** The recovery key while it is on screen. */
  shownKey: string | null;
  busy: boolean;
}

export function createProtectionUi(): ProtectionUi {
  return { code: "", error: null, confirmFresh: false, confirmNewKey: false, shownKey: null, busy: false };
}

export const NO_PROTECTION: ProtectionDto = {
  locked: false,
  can_unlock: false,
  recovery_key: false,
  preparing: null,
  unsealed: 0,
  locked_interviews: 0,
  set_aside_interviews: 0,
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A core message reads as a sentence on screen. */
export function sentence(message: string): string {
  const text = message.trim();
  if (!text) return "";
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;
}

function warning(title: string, body: string): string {
  return `<div class="plate plate-stack">
    <div class="warning">
      ${icon("triangle-alert")}
      <div class="grow">
        <span class="row-title">${escapeHtml(title)}</span>
        <span class="row-sub">${escapeHtml(body)}</span>
      </div>
    </div>
  </div>`;
}

export function renderKeyEntry(ui: ProtectionUi): string {
  const error = ui.error ? `<p class="key-error" role="alert">${icon("triangle-alert")}<span>${escapeHtml(ui.error)}</span></p>` : "";
  return `<div class="field key-field">
      <label for="recovery-code">Recovery key</label>
      <textarea id="recovery-code" class="mono" data-field="recovery-code" rows="2" autocomplete="off" autocapitalize="characters" spellcheck="false">${escapeHtml(ui.code)}</textarea>
      ${error}
    </div>
    <div class="gate-actions">
      <button class="btn btn-primary" data-action="unlock-interviews"${ui.busy ? " disabled" : ""}>Unlock</button>
    </div>`;
}

export function renderLocked(protection: ProtectionDto, ui: ProtectionUi): string {
  const head = `<h1 class="gate-title">${icon("lock")}<span>Your interviews are locked</span></h1>
    <p class="gate-copy">Windows can no longer open them. This happens after a Windows reset, or when the Talaris folder moves to another PC or account. Nothing has been deleted or changed.</p>`;

  if (ui.confirmFresh) {
    return `${head}
      <p class="gate-copy">Talaris moves the locked interviews, settings and My words into a separate folder and starts empty. Nothing is deleted, and a recovery key can bring the interviews back.</p>
      <div class="gate-actions">
        <button class="btn btn-primary" data-action="start-fresh"${ui.busy ? " disabled" : ""}>Move them and start fresh</button>
        <button class="btn btn-quiet" data-action="keep-locked">Keep them</button>
      </div>
      ${ui.error ? `<p class="key-error" role="alert">${icon("triangle-alert")}<span>${escapeHtml(ui.error)}</span></p>` : ""}`;
  }

  const way = protection.can_unlock
    ? renderKeyEntry(ui)
    : warning(
        "No recovery key was made",
        "Talaris cannot open these interviews. Copies you saved elsewhere, such as with Copy interview to a folder, still open.",
      );
  return `${head}
    ${way}
    <div class="gate-actions">
      <button class="btn btn-quiet" data-action="ask-start-fresh">Start fresh</button>
      <button class="btn btn-quiet" data-action="open-web-page" data-page="support">Open Support page</button>
    </div>`;
}

export function renderPreparing(protection: ProtectionDto): string {
  const { done, total, percent } = protection.preparing ?? { done: 0, total: 0, percent: 0 };
  const count = total > 0 ? `${done} of ${total} ${total === 1 ? "interview" : "interviews"}` : "Starting";
  return `<h1 class="gate-title">${icon("lock")}<span>Protecting your interviews</span></h1>
    <div class="plate gate-plate">
    <p>Talaris is encrypting what you saved before. This happens once.</p>
    <div class="memory" role="progressbar" aria-label="Encrypting" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><i style="width:${percent}%"></i></div>
    <p class="gate-progress mono"><span>${percent}%</span><span>${escapeHtml(count)}</span></p>
    <p>You can close this. If you quit Talaris, it goes on next time.</p>
    </div>`;
}

/** The screen that replaces a window's contents, or `null` for none. */
export function renderGate(protection: ProtectionDto | undefined, ui: ProtectionUi): string | null {
  if (protection?.locked) return renderLocked(protection, ui);
  if (protection?.preparing) return renderPreparing(protection);
  return null;
}

/** Whether this person is still owed word that a Windows reset could lock them. */
export function needsRecoveryReminder(
  protection: ProtectionDto | undefined,
  savedInterviews: number,
  dismissed: boolean | undefined,
): boolean {
  if (!protection || dismissed || savedInterviews === 0) return false;
  return !protection.recovery_key && !protection.locked && !protection.preparing;
}

export function renderRecoveryReminder(): string {
  return `<div class="glass notice" role="status" data-glass-piece="notice-recovery-key" data-glass-kind="notice">
    <div class="notice-title">${icon("lock")}A Windows reset could lock your interviews</div>
    <p class="notice-copy">A recovery key kept somewhere other than this PC opens them if that happens.</p>
    <div class="actions notice-actions">
      <button class="btn btn-sm btn-primary" data-action="remind-make-key">Make a recovery key</button>
      <button class="btn btn-sm" data-action="dismiss-key-reminder">Not now</button>
    </div>
  </div>`;
}

function interviews(count: number): string {
  return `${count} ${count === 1 ? "interview" : "interviews"}`;
}

/** The first plate on Storage. */
export function renderEncryptionStatus(protection: ProtectionDto): string {
  const n = protection.unsealed;
  const status = n
    ? `<div class="row">
        <span class="row-icon-warn">${icon("triangle-alert")}</span>
        <div class="grow">
          <span class="row-title">${n} saved ${n === 1 ? "item is" : "items are"} not encrypted</span>
          <span class="row-sub">Talaris left ${n === 1 ? "it as it was" : "them as they were"} and tries again when it next starts.</span>
        </div>
      </div>`
    : `<div class="row">
        <span class="row-icon-ok">${icon("lock")}</span>
        <div class="grow">
          <span class="row-title">Encrypted on this PC</span>
          <span class="row-sub">Interviews, settings and My words</span>
        </div>
      </div>`;
  const back = (title: string, sub: string) => `<button class="row" data-action="go-recovery-key">
      <div class="grow">
        <span class="row-title">${escapeHtml(title)}</span>
        <span class="row-sub">${escapeHtml(sub)}</span>
      </div>
      <span class="row-chevron">${icon("chevron-right")}</span>
    </button>`;
  const locked = protection.locked_interviews
    ? back(`${interviews(protection.locked_interviews)} locked`, "Unlock with their recovery key")
    : "";
  const aside = protection.set_aside_interviews
    ? back(`${interviews(protection.set_aside_interviews)} set aside`, "Bring them back with their recovery key")
    : "";
  return `<div class="plate plate-stack">
    ${status}
    <button class="row" data-action="go-recovery-key">
      <div class="grow">Recovery key</div>
      <span class="row-value">${protection.recovery_key ? "Saved" : "Not made"}</span>
      <span class="row-chevron">${icon("chevron-right")}</span>
    </button>
    ${locked}
    ${aside}
  </div>`;
}

export function renderRecoveryKey(protection: ProtectionDto, ui: ProtectionUi): string {
  const away = protection.locked_interviews + protection.set_aside_interviews;
  // One filled button: bringing interviews back comes before making a key.
  const filled = away ? "btn" : "btn btn-primary";
  const back = away
    ? `<p class="section-label">Bring back ${interviews(away)}</p>
      ${renderKeyEntry(ui)}
      <p class="section-label">This PC\u2019s key</p>`
    : "";

  let own: string;
  if (ui.shownKey) {
    const groups = ui.shownKey
      .split("-")
      .map((group) => `<span>${escapeHtml(group)}</span>`)
      .join("-<wbr>");
    own = `<div class="plate recovery-key mono" aria-label="Recovery key">${groups}</div>
      <p class="footnote">Keep it somewhere that is not this PC, such as on paper or a USB drive.</p>
      <div class="gate-actions">
        <button class="${filled}" data-action="copy-recovery-key">${icon("copy")}Copy</button>
        <button class="btn btn-quiet" data-action="save-recovery-key">Save to a file</button>
      </div>`;
  } else if (!protection.recovery_key) {
    own = `<div class="gate-actions">
        <button class="${filled}" data-action="make-recovery-key"${ui.busy ? " disabled" : ""}>Make a recovery key</button>
      </div>`;
  } else if (ui.confirmNewKey) {
    own = `<p class="gate-copy">The old key stops working. A copy of it you kept will no longer open the interviews on this PC.</p>
      <div class="gate-actions">
        <button class="${filled}" data-action="make-recovery-key"${ui.busy ? " disabled" : ""}>Make a new key</button>
        <button class="btn btn-quiet" data-action="keep-recovery-key">Keep this one</button>
      </div>`;
  } else {
    own = `<div class="gate-actions">
        <button class="${filled}" data-action="show-recovery-key">Show the key</button>
        <button class="btn btn-quiet" data-action="ask-new-recovery-key">Make a new key</button>
      </div>`;
  }

  return `${warning(
    "A Windows reset can cost you interviews",
    "This key opens them if they are left locked. It cannot bring back erased files, so keep copies too.",
  )}
    ${back}
    ${own}`;
}
