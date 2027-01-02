import { plainError, plain } from "./plain.ts";
import type { PanelAction } from "./panel-actions";
import { api } from "./api";
import { handleIncomingAudioPaths, render, setSnapshot, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { importedMessage } from "./panel-view";
import { SUPPORTED_AUDIO_EXTENSIONS, moveVoiceNote, multiImportLabels, type VoiceNoteSender, unreadVoiceNote } from "./voice-notes";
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
  if (!state.snapshot) return;
  const notes = ui.voiceNotes ?? [];
  if (notes.length === 0) return;
  const failures = [];
  let imported = 0;
  for (const note of notes) {
    try {
      setSnapshot(await api.importAudio(note.path, true));
      imported += 1;
    } catch (e) {
      failures.push(unreadVoiceNote(note.fileName, plainError(e)));
    }
  }
  ui.voiceNoteFailures = failures;
  ui.voiceNotes = [];
  ui.voiceNotesNameDraft = "";
  ui.sub = [];
  ui.tab = "rec";
  if (imported > 0) {
    const labels = multiImportLabels(notes);
    showToast({
      message: importedMessage(state.snapshot!, `Imported ${imported} ${labels.showSenders ? (imported === 1 ? "note" : "notes") : (imported === 1 ? "recording" : "recordings")}`),
      iconName: "import",
    });
  } else {
    render();
  }
}

export async function onVoiceNotesMakeOne(state: PanelState): Promise<void> {
  const { ui } = state;
  const notes = ui.voiceNotes ?? [];
  if (notes.length === 0) return;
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
      const labels = multiImportLabels(notes);
      showToast({
        message: importedMessage(
          result.snapshot,
          labels.showSenders
            ? `Joined ${result.joined_count} voice notes`
            : `Combined ${result.joined_count} recordings`,
        ),
        iconName: "import",
      });
    } else {
      render();
    }
  } catch (e) {
    ui.problemMessage = { heading: plain("The voice notes were not joined"), message: plainError(e) };
    render();
  }
}
