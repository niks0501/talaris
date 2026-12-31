import { bestEffort } from "./best-effort.ts";
import { api } from "./api";
import { hiddenFor } from "./ask-ai";
import { resolveKeyMoments } from "./check-quotes";
import { selectJob } from "./review-interviews";
import { dropPassage, startPlaybackTicker } from "./review-listening";
import { clearToast, render, showError, showStudyError, showToast } from "./review-screen";
import { root, state, ui } from "./review-state";
import { studyMasks, studyRedactions } from "./review-view";
import { type StudyUiState } from "./study-view";
import { type CueKind } from "./types";

export const STUDY_PLAY_FAILED = "This part could not be played. Check the sound file, then try again.";
/** Reloads mark times and cues. A newer call or another interview wins. */
export async function refreshStudy(): Promise<boolean> {
  const jobId = ui.detail?.job_id;
  if (!jobId || ui.isPractice) return false;
  const seq = ++state.studySeq;
  const data = await api.getStudy(jobId, studyRedactions(ui, jobId));
  if (seq !== state.studySeq || ui.detail?.job_id !== jobId) return false;
  ui.studyData = data;
  return true;
}

/** Reads the list after a saved change. A failed read is not a failed save. */
async function readBackStudy(): Promise<boolean> {
  // An unreadable cue file answers with an error and no cues rather than rejecting.
  const read = await refreshStudy().then(
    () => !ui.studyData?.error,
    () => false,
  );
  if (!read && ui.studyData) ui.studyData.stale = true;
  return read;
}

/** Hidden words changed: no copy until the preview is built with them. */
function studyMasksChanged(): void {
  if (!ui.study) return;
  ui.study.unchecked = true;
  refreshStudy()
    .then(render)
    .catch(() => showError(STUDY_READ_FAILED));
}

/**
 * My words can change in another window, and Ask AI's hidden words beside the
 * preview. Checked on every draw, so that no lines built with the older words
 * are ever drawn again. Mark times hold no words.
 */
export function heedMasks(): void {
  const masks = JSON.stringify([
    (state.snapshot?.settings.my_words ?? []).filter((w) => w.hidden).map((w) => w.text),
    // Not the Study cues list: adding or removing there already reads the cues again.
    ui.detail ? hiddenFor(ui.ask, ui.detail.job_id) : [],
  ]);
  if (masks === state.heededMasks) return;
  state.heededMasks = masks;
  if (ui.study?.mode !== "times") studyMasksChanged();
}

function scrollReader(top: number): void {
  const scrollEl = root.querySelector<HTMLElement>(".rev-scroll");
  if (scrollEl) scrollEl.scrollTop = top;
}

function newStudyState(mode: StudyUiState["mode"]): StudyUiState {
  return {
    mode,
    shown: "",
    stamp: "",
    copyFailed: null,
    textReady: false,
    highlightId: null,
    back: {
      selectedTurnIndex: ui.selectedTurnIndex,
      selectedWordRange: ui.selectedWordRange ?? null,
      showMarkedOnly: ui.showMarkedOnly,
      scrollTop: root.querySelector<HTMLElement>(".rev-scroll")?.scrollTop ?? 0,
      playMs: ui.activePlayMs,
    },
  };
}

function focusStudyTurn(turnIndex: number, highlightId: string | null = null): void {
  if (!ui.study) return;
  if (ui.playingTurn != null) {
    dropPassage();
    void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
  }
  ui.study.highlightId = highlightId;
  ui.study.highlightTurn = turnIndex;
  // An opened quote's words are the passage in hand, so every tool acts on them.
  const opened = ui.detail?.highlights.find((h) => h.id === highlightId);
  if (opened) ui.selectedWordRange = { first: opened.first, last: opened.last };
  else if (ui.selectedTurnIndex !== turnIndex) ui.selectedWordRange = null;
  ui.hint = undefined;
  ui.selectedTurnIndex = turnIndex;
  ui.fixingBoundary = false;
  ui.fixTurnIndex = null;
}

async function showStudyPreview(mode: "preview" | "times"): Promise<void> {
  // A newer read is on its way and will show itself.
  if (!(await refreshStudy()) || !ui.studyData) return;
  ui.study ??= newStudyState(mode);
  ui.study.mode = mode;
  ui.study.unchecked = false;
  ui.study.shown = mode === "times" ? ui.studyData.times_text : ui.studyData.text;
  ui.study.stamp = (mode === "times" ? ui.studyData.times_stamp : ui.studyData.stamp) ?? "";
  ui.study.copyFailed = null;
  render();
  scrollReader(0);
}

/** One step back: preview to list, list or times to where the reader was. */
export async function leaveStudy(): Promise<void> {
  const study = ui.study;
  if (!study || !ui.detail) return;
  if (study.mode === "preview") {
    study.mode = "list";
    render();
    return;
  }
  ui.study = null;
  if (study.textReady) {
    await selectJob(ui.detail.job_id);
    return;
  }
  dropPassage();
  void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
  ui.hint = undefined;
  ui.selectedTurnIndex = study.back.selectedTurnIndex;
  ui.selectedWordRange = study.back.selectedWordRange;
  ui.showMarkedOnly = study.back.showMarkedOnly;
  ui.activePlayMs = study.back.playMs;
  ui.fixTurnIndex = null;
  ui.fixingBoundary = false;
  render();
  scrollReader(study.back.scrollTop);
}

/** The Study cues preview draws no passages and its list draws one, so whatever needs the transcript leaves first. */
export async function showTranscript(): Promise<void> {
  while (ui.study && ui.detail) await leaveStudy();
}

export async function hideStudyWord(term: string | null, removeIndex?: number): Promise<void> {
  const jobId = ui.detail?.job_id;
  if (!jobId) return;
  const terms = [...studyMasks(ui, jobId)];
  if (term && !terms.includes(term)) terms.push(term);
  if (removeIndex !== undefined) terms.splice(removeIndex, 1);
  (ui.studyHidden ??= new Map()).set(jobId, terms);
  if (ui.study) ui.study.unchecked = true;
  render();
  await showStudyPreview("preview");
}

/** What the reader is told when an action fails; the raw error names paths. */
const STUDY_FAILED: Record<string, string> = {
  "study-context": STUDY_PLAY_FAILED,
  "study-choose": "The cue was not saved. Your transcript is unchanged. Try again.",
  "study-remove": "The cue was not removed. Try again.",
  "study-copy": "Copy did not work.",
};
export const STUDY_HIDE_FAILED = "The preview could not be updated. Refresh it before you copy.";
export const STUDY_READ_FAILED = "Study cues could not be opened. Your recording and transcript are safe. Try again.";

export async function runStudyAction(action: string, el: HTMLElement): Promise<void> {
  try {
    await handleStudyAction(action, el);
  } catch (e) {
    const message = String(e).includes("listen to this passage again")
      ? "Play this passage to the end, then choose again."
      : (STUDY_FAILED[action] ?? STUDY_READ_FAILED);
    if (action === "study-copy" && ui.study) {
      // Nothing was compared, so the lines are not offered for copying by hand.
      ui.study.unchecked = true;
      render();
    } else {
      showStudyError(message);
    }
  }
}

async function handleStudyAction(action: string, el: HTMLElement): Promise<void> {
  const detail = ui.detail;
  if (!detail || ui.isPractice) return;
  const jobId = detail.job_id;
  const turnIndex = el.dataset.turnIndex === undefined ? null : Number(el.dataset.turnIndex);

  if (action === "open-study") {
    await refreshStudy();
    if (!ui.studyData) return;
    ui.study = newStudyState("list");
    const first =
      turnIndex ?? ui.selectedTurnIndex ?? resolveKeyMoments(detail)[0]?.turn_index ?? detail.turns[0]?.index;
    if (first !== undefined) focusStudyTurn(first);
    render();
    scrollReader(0);
  } else if (action === "study-back") {
    await leaveStudy();
  } else if (action === "study-context") {
    if (turnIndex !== null && ui.study?.mode === "list") focusStudyTurn(turnIndex);
    const startMs = Number(el.dataset.startMs);
    const endMs = Number(el.dataset.endMs);
    dropPassage();
    await api.playRange(jobId, startMs, endMs);
    startPlaybackTicker(startMs, endMs - startMs);
  } else if (action === "study-times") {
    await showStudyPreview("times");
  } else if (action === "study-preview") {
    await showStudyPreview("preview");
  } else if (action === "study-refresh") {
    await showStudyPreview(ui.study?.mode === "times" ? "times" : "preview");
  } else if (action === "study-copy" && ui.study) {
    const study = ui.study;
    const res = await api.copyStudyText(
      jobId,
      study.mode === "times" ? "times" : "cues",
      study.shown,
      study.stamp,
      studyRedactions(ui, jobId),
    );
    study.copyFailed = !res.ok && !res.changed ? STUDY_FAILED["study-copy"]! : null;
    if (res.changed) await refreshStudy();
    if (res.ok) showToast({ message: "Copied privately. Paste it yourself.", iconName: "copy" });
    else render();
  } else if (action === "study-unhide") {
    await hideStudyWord(null, Number(el.dataset.index));
  } else if (action === "study-choose") {
    await api.setStudyCue(jobId, el.dataset.highlightId!, el.dataset.kind as CueKind);
    await readBackStudy();
    render();
  } else if (action === "study-remove") {
    const removed = await api.removeStudyCue(jobId, el.dataset.highlightId!);
    await readBackStudy();
    if (!removed) {
      render();
      return;
    }
    showToast(
      { message: "Removed from Study cues.", iconName: "rotate-ccw", actionLabel: "Undo", actionId: "toast-undo" },
      async () => {
        try {
          await api.restoreStudyCue(jobId, removed);
        } catch {
          showStudyError("The cue was not put back. Try again.", "The cue was not put back. Add it again from its passage.");
          return;
        }
        clearToast();
        await readBackStudy();
        render();
      },
    );
    root.querySelector<HTMLElement>('[data-action="toast-undo"]')?.focus({ preventScroll: true });
  } else if (action === "study-open-cue") {
    const first = Number(el.dataset.first);
    const turn = detail.turns.find((t) => t.first_word <= first && t.last_word >= first);
    if (turn) {
      focusStudyTurn(turn.index, el.dataset.highlightId ?? null);
      render();
      root
        .querySelector<HTMLElement>(`.rev-turn[data-turn-index="${turn.index}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  } else if (action === "study-reload") {
    if (await readBackStudy()) render();
    else showStudyError(STUDY_READ_FAILED);
  } else if (action === "study-step") {
    const at = detail.turns.findIndex((t) => t.index === ui.selectedTurnIndex);
    const next = detail.turns[Math.max(0, at) + Number(el.dataset.step)];
    if (next) {
      focusStudyTurn(next.index);
      render();
    }
  } else if (action === "study-open-transcript") {
    ui.study = null;
    await selectJob(jobId);
  }
}
