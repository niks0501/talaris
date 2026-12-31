import { api } from "./api";
import { handleIncomingAudioPaths, render, setSnapshot, showToast } from "./panel-screen";
import { type PanelState } from "./panel-state";
import { importedMessage } from "./panel-view";
import { SUPPORTED_AUDIO_EXTENSIONS, describeVoiceNoteFailure, moveVoiceNote, type VoiceNoteSender } from "./voice-notes";
import { open } from "@tauri-apps/plugin-dialog";

export async function onImportAudio(): Promise<void> {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Audio", extensions: [...SUPPORTED_AUDIO_EXTENSIONS] }],
  });
  if (!picked) return;
  const paths = Array.isArray(picked) ? picked : [picked];
  await handleIncomingAudioPaths(paths);
  return;
}

export async function onVoiceNoteSender(state: PanelState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const idx = Number(el.dataset.index);
  const sender = el.dataset.sender as VoiceNoteSender | undefined;
  if (!ui.voiceNotes || !Number.isInteger(idx) || !ui.voiceNotes[idx]) return;
  if (sender !== "participant" && sender !== "me") return;
  ui.voiceNotes = ui.voiceNotes.map((n, i) => (i === idx ? { ...n, sender } : n));
  render();
  return;
}

export async function onMoveVoiceNote(state: PanelState, el: HTMLElement, action: string): Promise<void> {
  const { ui } = state;
  const idx = Number(el.dataset.index);
  if (!ui.voiceNotes || !Number.isInteger(idx)) return;
  const to = action === "voice-note-move-up" ? idx - 1 : idx + 1;
  ui.voiceNotes = moveVoiceNote(ui.voiceNotes, idx, to);
  render();
  return;
}

export async function onVoiceNoteUseRemaining(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.voiceNoteFailures = [];
  if ((ui.voiceNotes?.length ?? 0) > 0) {
    ui.tab = "rec";
    ui.sub = ["voice-notes"];
  }
  render();
  return;
}

export async function onVoiceNoteLeaveIt(state: PanelState): Promise<void> {
  const { ui } = state;
  ui.voiceNoteFailures = [];
  ui.voiceNotes = [];
  ui.sub = [];
  ui.tab = "rec";
  render();
  return;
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
      failures.push(describeVoiceNoteFailure(note.fileName, String(e)));
    }
  }
  ui.voiceNoteFailures = failures;
  ui.voiceNotes = [];
  ui.sub = [];
  ui.tab = "rec";
  if (imported > 0) {
    showToast({
      message: importedMessage(state.snapshot!, `Imported ${imported} ${imported === 1 ? "note" : "notes"}`),
      iconName: "import",
    });
  } else {
    render();
  }
  return;
}

export async function onVoiceNotesMakeOne(state: PanelState): Promise<void> {
  const { ui } = state;
  const notes = ui.voiceNotes ?? [];
  if (notes.length === 0) return;
  try {
    const result = await api.importVoiceNotes(
      notes.map((n) => ({ path: n.path, sender: n.sender })),
      true,
    );
    setSnapshot(result.snapshot);
    ui.voiceNoteFailures = result.failures.map((f) =>
      describeVoiceNoteFailure(f.file_name, f.reason),
    );
    ui.voiceNotes = [];
    ui.sub = [];
    ui.tab = "rec";
    if (result.joined_count > 0) {
      showToast({
        message: importedMessage(result.snapshot, `Joined ${result.joined_count} voice notes`),
        iconName: "import",
      });
    } else {
      render();
    }
  } catch (e) {
    ui.problemMessage = String(e);
    render();
  }
  return;
}
