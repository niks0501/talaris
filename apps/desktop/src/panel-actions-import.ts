import { plainError, plain } from "./plain.ts";
import type { PanelAction } from "./panel-actions";
import { api } from "./api";
import { handleIncomingAudioPaths, render, setSnapshot, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { importedMessage } from "./panel-view";
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  moveVoiceNote,
  multiImportCombinedText,
  multiImportErrorHeading,
  runSeparateImport,
  type VoiceNoteSender,
  unreadVoiceNote,
} from "./voice-notes";
import { open } from "@tauri-apps/plugin-dialog";

export async function onImportAudio(): Promise<void> {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Audio", extensions: [...SUPPORTED_AUDIO_EXTENSIONS] }],
  });
  if (!picked) return;
  const paths = Array.isArray(picked) ? picked : [picked];
  await handleIncomingAudioPaths(paths);
}

export function onVoiceNoteSender(state: PanelState, el: HTMLElement): void {
  const { ui } = state;
  const idx = Number(el.dataset.index);
  const sender = el.dataset.sender as VoiceNoteSender | undefined;
  if (!ui.voiceNotes || !Number.isInteger(idx) || !ui.voiceNotes[idx]) return;
  if (sender !== "participant" && sender !== "me") return;
  ui.voiceNotes = ui.voiceNotes.map((n, i) => (i === idx ? { ...n, sender } : n));
  render();
}

export function onMoveVoiceNote(state: PanelState, el: HTMLElement, action: PanelAction): void {
  const { ui } = state;
  const idx = Number(el.dataset.index);
  if (!ui.voiceNotes || !Number.isInteger(idx)) return;
  const to = action === "voice-note-move-up" ? idx - 1 : idx + 1;
  ui.voiceNotes = moveVoiceNote(ui.voiceNotes, idx, to);
  render();
}

export function onVoiceNoteUseRemaining(state: PanelState): void {
  const { ui } = state;
  ui.voiceNoteFailures = [];
  if ((ui.voiceNotes?.length ?? 0) > 0) {
    ui.tab = "rec";
    ui.sub = ["voice-notes"];
  }
  render();
}

export function onVoiceNoteLeaveIt(state: PanelState): void {
  const { ui } = state;
  ui.voiceNoteFailures = [];
  ui.voiceNotes = [];
  ui.voiceNotesNameDraft = "";
  ui.sub = [];
  ui.tab = "rec";
  render();
}

export async function onVoiceNotesKeepSeparate(state: PanelState): Promise<void> {
  const { ui } = state;
  if (!state.snapshot || ui.voiceNotesBusy) return;
  const notes = ui.voiceNotes ?? [];
  if (notes.length === 0) return;
  ui.voiceNotesBusy = true;
  render();
  try {
    const { imported, failures, summary } = await runSeparateImport(
      notes,
      async (path) => {
        setSnapshot(await api.importAudio(path, true));
      },
    );
    ui.voiceNoteFailures = failures.map((f) => unreadVoiceNote(f.note.fileName, f.error));
    ui.voiceNotes = [];
    ui.voiceNotesNameDraft = "";
    ui.sub = [];
    ui.tab = "rec";
    if (imported > 0 && summary) {
      showToast({
        message: importedMessage(state.snapshot!, summary),
        iconName: "import",
      });
    } else {
      render();
    }
  } finally {
    ui.voiceNotesBusy = false;
  }
}

export async function onVoiceNotesMakeOne(state: PanelState): Promise<void> {
  const { ui } = state;
  const notes = ui.voiceNotes ?? [];
  if (notes.length === 0 || ui.voiceNotesBusy) return;
  ui.voiceNotesBusy = true;
  render();
  try {
    const customName = ui.voiceNotesNameDraft?.trim() || null;
    const result = await api.importVoiceNotes(
      notes.map((n) => ({ path: n.path, sender: n.sender })),
      true,
      customName,
    );
    setSnapshot(result.snapshot);
    ui.voiceNoteFailures = result.failures.map((f) => unreadVoiceNote(f.file_name, f.message, f.reason));
    ui.voiceNotes = [];
    ui.voiceNotesNameDraft = "";
    ui.sub = [];
    ui.tab = "rec";
    if (result.joined_count > 0) {
      showToast({
        message: importedMessage(result.snapshot, multiImportCombinedText(notes, result.joined_count)),
        iconName: "import",
      });
    } else {
      render();
    }
  } catch (e) {
    ui.problemMessage = { heading: plain(multiImportErrorHeading(notes)), message: plainError(e) };
    render();
  } finally {
    ui.voiceNotesBusy = false;
  }
}
