import { api } from "./api";
import { bestEffort } from "./best-effort";
import { passageInHand } from "./check-quotes";
import { matches } from "./review-find";
import { dropPassage } from "./review-listening";
import { render } from "./review-screen";
import { root, state, ui } from "./review-state";

function field() {
  return root.querySelector<HTMLInputElement>("#rev-find");
}

export function openFind(): void {
  if (!ui.detail?.has_raw_transcript || ui.study || ui.whoOpen || ui.view !== "detail") return;
  ui.menu = null;
  ui.find ??= { jobId: ui.detail.job_id, query: "", index: 0 };
  render();
  const input = field();
  input?.focus();
  input?.select();
  input?.scrollIntoView({ block: "center" });
}

export function closeFind(): void {
  delete ui.find;
  render();
  root.querySelector<HTMLElement>('[data-action="open-find"]')?.focus();
}

export function moveFind(step: number): void {
  const { detail, find } = ui;
  if (!detail || !find || !state.snapshot) return;
  const hits = matches(state.snapshot, ui, detail);
  const count = hits.length;
  find.index = step && count ? (Math.min(find.index, count - 1) + step + count) % count : 0;
  const hit = hits[find.index];
  if (hit && ui.fixTurnIndex == null) {
    if (ui.playingTurn != null && ui.playingTurn !== hit.turn) {
      dropPassage();
      if (!ui.isPractice) void bestEffort(api.stopPlayback(), "Playback may already have stopped.");
    }
    const passage = passageInHand(detail, hit.turn, null);
    const turn = detail.turns.find(t => t.index === hit.turn);
    ui.selectedWordRange = turn && passage && (hit.first < passage.first || hit.last > passage.last)
      ? { first: turn.first_word, last: turn.last_word } : null;
    ui.selectedTurnIndex = hit.turn;
    ui.fixingBoundary = false;
    ui.hidingTurn = null;
    ui.suggestedLabels = [];
    delete ui.hint;
    state.landed = false;
  }
  render();
  field()?.focus({ preventScroll: true });
  root.querySelector(".rev-word.is-found")?.scrollIntoView({ block: "center" });
}

export function findKey(ev: KeyboardEvent, target: HTMLElement | null): boolean {
  if (ev.ctrlKey && ev.key.toLowerCase() === "f" && !ev.altKey && !ev.shiftKey) {
    ev.preventDefault();
    if (!ui.helpOpen && !ui.aiOpen && !ui.copyingJobId && !ui.deleteDialogOpen && !ui.chapterNote && !ui.matchAsideOpen) openFind();
    return true;
  }
  if (!ui.find) return false;
  if (ev.key === "Escape" && !ui.menu && !ui.helpOpen && !ui.aiOpen && !ui.copyingJobId && !ui.picks?.open &&
      !ui.deleteDialogOpen && !ui.chapterNote && !ui.matchAsideOpen && target?.id !== "rev-fix-input") {
    ev.preventDefault();
    closeFind();
    return true;
  }
  if (target?.id !== "rev-find") return false;
  if (ev.key === "Enter" && !ev.isComposing) {
    ev.preventDefault();
    moveFind(ev.shiftKey ? -1 : 1);
  }
  return true;
}
