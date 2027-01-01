/** What the recovery key and locked screen buttons do, in either window. */

import { plainError, plain, type Plain } from "./plain.ts";
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "./api.ts";
import type { ProtectionUi } from "./protection-view.ts";

export interface ProtectionHost {
  render(): void;
  toast(message: string): void;
  fail(message: Plain): void;
}

export async function handleProtectionAction(
  action: string,
  ui: ProtectionUi,
  host: ProtectionHost,
): Promise<boolean> {
  const run = async (work: () => Promise<void>, failed: (message: Plain) => void) => {
    if (ui.busy) return;
    ui.busy = true;
    ui.error = null;
    host.render();
    try {
      await work();
    } catch (e) {
      failed(plainError(e));
    } finally {
      ui.busy = false;
      host.render();
    }
  };
  const here = (message: Plain) => {
    ui.error = message;
  };

  switch (action) {
    case "unlock-interviews":
      await run(async () => {
        await api.unlockWithRecoveryKey(ui.code);
        ui.code = "";
        host.toast("Unlocked");
      }, here);
      return true;
    case "ask-start-fresh":
    case "keep-locked":
      ui.confirmFresh = action === "ask-start-fresh";
      ui.error = null;
      break;
    case "start-fresh":
      await run(async () => {
        await api.startFresh();
        ui.confirmFresh = false;
        ui.code = "";
      }, here);
      return true;
    case "make-recovery-key":
      await run(async () => {
        ui.shownKey = await api.createRecoveryKey();
        ui.confirmNewKey = false;
      }, host.fail);
      return true;
    case "show-recovery-key":
      await run(async () => {
        ui.shownKey = await api.showRecoveryKey();
        ui.confirmNewKey = ui.shownKey === null;
      }, host.fail);
      return true;
    case "ask-new-recovery-key":
    case "keep-recovery-key":
      ui.confirmNewKey = action === "ask-new-recovery-key";
      break;
    case "copy-recovery-key": {
      if (!ui.shownKey) return true;
      try {
        const copied = await api.copyPrivately(ui.shownKey);
        if (copied.ok) host.toast("Copied. Paste it somewhere that is not this PC");
        else host.fail(plain("Windows did not accept the copy. Select the key and press Ctrl+C."));
      } catch (e) {
        host.fail(plainError(e));
      }
      return true;
    }
    case "save-recovery-key": {
      try {
        const dest = await save({
          defaultPath: "Talaris recovery key.txt",
          filters: [{ name: "Text", extensions: ["txt"] }],
        });
        if (!dest) return true;
        await api.saveRecoveryKey(dest);
        host.toast("Saved");
      } catch (e) {
        host.fail(plainError(e));
      }
      return true;
    }
    default:
      return false;
  }
  host.render();
  return true;
}
