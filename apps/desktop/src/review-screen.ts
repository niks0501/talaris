import { plainError, type Plain } from "./plain.ts";
import type { Heading } from "./details.ts";
import { bestEffort } from "./best-effort.ts";
import logoLight from "../../../assets/brand/talaris-logo.svg";
import logoDark from "../../../assets/brand/talaris-logo-dark.svg";
import { api } from "./api";
import { markLine } from "./ask-ai";
import { askController } from "./ask-ai-control";
import { syncInertBackground } from "./folders";
import { bendGlass } from "./glass";
import { syncSearchScopeFolder } from "./library-search";
import { jobDisplayName } from "./panel-view";
import { TIP_IDS, withTipSeen } from "./practice";
import { syncHighlights } from "./review-actions-highlights";
import { goToTurn } from "./review-listening";
import { root, state, ui } from "./review-state";
import { heedMasks, showTranscript } from "./review-study";
import { draw } from "./review-draw";
import { reviewParts, type ReviewMenuKind, type ReviewToast } from "./review-view";
import { type AppSnapshotDto } from "./types";

export function clearToast(): void {
  if (state.toastTimer !== null) {
    window.clearTimeout(state.toastTimer);
    state.toastTimer = null;
  }
  ui.toast = null;
  state.undoAction = null;
}

export function showToast(toast: ReviewToast, undo?: () => Promise<void>, ms = 5000, onEnd?: () => void): void {
  clearToast();
  ui.toast = toast;
  state.undoAction = undo ?? null;
  state.toastUntil = Date.now() + ms;
  state.toastTimer = window.setTimeout(() => {
    clearToast();
    if (onEnd) onEnd();
    else render();
  }, ms);
  render();
}

export function showError(heading: Heading, message: Plain): void {
  ui.errorMessage = { heading: { plain: heading }, message };
  render();
}

export function showStudyError(message: Plain, after = message): void {
  const undo = state.undoAction;
  const left = ui.toast?.actionId === "toast-undo" ? state.toastUntil - Date.now() : 0;
  if (!undo || left <= 0) {
    showToast({ message: after.plain, isError: true, details: after }, undefined, 10_000);
    return;
  }
  showToast({ message: message.plain, isError: true, details: message, actionLabel: "Undo", actionId: "toast-undo" }, undo, left, () => showStudyError(after));
}

/** Which screen is in view; a guide or its hint belongs to one. */
function screenInView(): string {
  if (ui.view !== "detail") return ui.view;
  return [ui.selectedJobId, ui.whoOpen ? "who" : "", ui.study?.mode ?? ""].join(" ");
}

export function reviewGated(): boolean {
  return Boolean(state.snapshot?.protection?.locked || state.snapshot?.protection?.preparing);
}

/** The hint is spent the moment it shows, so closing Review needs no last word. */
function heedGuideHint(): void {
  const covered = Boolean(
    reviewGated() ||
      ui.helpOpen || ui.aiOpen || ui.matchAsideOpen || ui.chapterNote || ui.menu || ui.deleteDialogOpen || ui.themeTable?.proofPackOpen,
  );
  if (ui.guideHint) {
    ui.guideHint = !covered && screenInView() === state.hintScreen;
    return;
  }
  if (!state.reviewArrived || covered || !state.snapshot || (state.snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewGuide)) return;
  ui.guideHint = true;
  state.hintScreen = screenInView();
  spendGuideHint();
}

function spendGuideHint(): void {
  if (!state.snapshot || (state.snapshot.settings.tips_seen ?? []).includes(TIP_IDS.reviewGuide)) return;
  state.snapshot.settings = withTipSeen(state.snapshot.settings, TIP_IDS.reviewGuide);
  void bestEffort(api.saveSettings(state.snapshot.settings), "A missed hint preference only repeats the hint.");
}

/** A sheet opening or closing draws the page again; words not yet saved stay typed. */
export function renderKeepingDrafts(): void {
  const fields = () => [
    ...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input[type="text"]:not([data-ask]), textarea:not([readonly]):not([data-ask])',
    ),
  ];
  const name = (el: HTMLElement) => el.id || el.dataset.whoLabel || "";
  const drafts = new Map(
    fields()
      .filter((el) => name(el) && el.value !== el.defaultValue)
      .map((el) => [name(el), el.value]),
  );
  render();
  for (const el of fields()) el.value = drafts.get(name(el)) ?? el.value;
}

export function focusAction(action: string): void {
  root.querySelector<HTMLElement>(`[data-action="${action}"]`)?.focus({ preventScroll: true });
}

export function openGuide(): void {
  state.guideOpening = {
    screen: screenInView(),
    scrollTop: root.querySelector<HTMLElement>(".rev-scroll")?.scrollTop ?? 0,
    aiOpen: ui.aiOpen,
    matchAsideOpen: Boolean(ui.matchAsideOpen),
    chapterNote: ui.chapterNote,
    proofPackOpen: Boolean(ui.themeTable?.proofPackOpen),
    copyingJobId: ui.copyingJobId ?? null,
  };
  spendGuideHint();
  ui.menu = null;
  ui.chapterNote = null;
  ui.aiOpen = false;
  ui.matchAsideOpen = false;
  ui.copyingJobId = null;
  if (ui.themeTable) ui.themeTable.proofPackOpen = false;
  ui.helpOpen = true;
  ui.guide = { step: 0, all: false };
  renderKeepingDrafts();
  showGuideStep();
}

export function showGuideStep(): void {
  root.querySelector(".guide-step")?.classList.add("is-arriving");
  focusAction("guide-next");
}

export function closeHelp(): void {
  const before = state.guideOpening;
  state.guideOpening = null;
  ui.helpOpen = false;
  ui.guide = null;
  ui.menu = null;
  if (before) {
    ui.aiOpen = before.aiOpen;
    ui.matchAsideOpen = before.matchAsideOpen;
    ui.chapterNote = before.chapterNote ?? null;
    ui.copyingJobId = before.copyingJobId;
    if (ui.themeTable) ui.themeTable.proofPackOpen = before.proofPackOpen;
  }
  renderKeepingDrafts();
  const scroll = root.querySelector<HTMLElement>(".rev-scroll");
  if (before && scroll) scroll.scrollTop = before.scrollTop;
  focusAction("toggle-help");
}

export function render(): void {
  if (!state.snapshot) return;
  heedMasks();
  if (ui.find && (reviewGated() || ui.view !== "detail" || ui.study || ui.whoOpen ||
    !ui.detail?.has_raw_transcript || ui.find.jobId !== ui.detail.job_id)) delete ui.find;
  if (ui.helpOpen && state.guideOpening && screenInView() !== state.guideOpening.screen) ui.helpOpen = false;
  if (reviewGated()) ui.helpOpen = false;
  if (!ui.helpOpen) {
    ui.guide = null;
    state.guideOpening = null;
  }
  heedGuideHint();
  if (ui.study && ui.study.highlightTurn !== ui.selectedTurnIndex) ui.study.highlightId = null;
  const active = document.activeElement as HTMLElement | null;
  const focusId = active?.id || null;
  const focusAction = active?.dataset.action || null;
  const focusTurn = active?.dataset.turnIndex;
  const typed = focusId && active instanceof HTMLInputElement ? active.value : null;
  const caret =
    active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && active.type === "text")
      ? active.selectionStart
      : null;
  const askScroll = () => [
    root.querySelector<HTMLElement>(".ask-sheet .rev-side-body"),
    document.getElementById("ask-text"),
    root.querySelector<HTMLElement>(".hl-sheet .rev-side-body"),
  ];
  const askScrolled = askScroll().map((el) => el?.scrollTop ?? 0);
  const askText = document.getElementById("ask-text")?.textContent;
  const askScreen = root.querySelector<HTMLElement>(".ask-sheet")?.dataset.screen;
  const inHand = () =>
    root.querySelector<HTMLElement>(`.rev-turn[data-turn-index="${ui.selectedTurnIndex}"]`);
  const before = inHand()?.getBoundingClientRect().top;
  const hadFinishCard = Boolean(root.querySelector(".rev-done"));
  const focusExact = Object.entries(active?.dataset ?? {})
    .map(([key, value]) => {
      const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      return `[data-${name}="${(value ?? "").replace(/["\\]/g, "\\$&")}"]`;
    })
    .join("");
  const prevScroll = root.querySelector<HTMLElement>(".rev-scroll")?.scrollTop ?? 0;

  const noteOpen = Boolean(ui.chapterNote) && ui.view !== "list";
  if (noteOpen || ui.helpOpen || ui.aiOpen || ui.matchAsideOpen || ui.view !== "detail") ui.copyingJobId = null;
  const copyOpen = ui.copyingJobId != null && ui.copyingJobId === ui.detail?.job_id;
  syncHighlights();
  if (ui.search) {
    const openFolder = ui.openFolderId
      ? ((state.snapshot.folders ?? []).find((f) => f.id === ui.openFolderId) ?? null)
      : null;
    syncSearchScopeFolder(ui.search, openFolder);
  }
  root.classList.toggle("has-side", Boolean(ui.picks?.open || noteOpen || copyOpen || ui.helpOpen || (ui.aiOpen && ui.view === "detail")));
  root.classList.toggle("has-guide", Boolean(ui.helpOpen && ui.guide && !ui.guide.all));
  const { added } = draw(root, reviewParts(state.snapshot, ui, { light: logoLight, dark: logoDark }));

  const nextScroll = root.querySelector<HTMLElement>(".rev-scroll");
  if (nextScroll && prevScroll > 0) nextScroll.scrollTop = prevScroll;
  if (askScreen === root.querySelector<HTMLElement>(".ask-sheet")?.dataset.screen) {
    askScroll().forEach((el, i) => {
      if (el && (el.id !== "ask-text" || el.textContent === askText)) el.scrollTop = askScrolled[i] ?? 0;
    });
  }
  if (ui.aiOpen && ui.view === "detail") {
    asking.drawn();
    const box = ui.ask.screen === "share" ? document.getElementById("ask-text") : null;
    if (box) asking.measure(box);
  }
  const after = inHand()?.getBoundingClientRect().top;
  const cardChanged = hadFinishCard !== Boolean(root.querySelector(".rev-done"));
  if (nextScroll && cardChanged && before !== undefined && after !== undefined) {
    nextScroll.scrollTop += after - before;
  }

  if (!document.documentElement.classList.contains("solid")) {
    for (const el of added) {
      if (el.matches(".glass") || el.querySelector(".glass")) bendGlass(el, { overText: true });
    }
  }

  syncInertBackground(root, Boolean(ui.folderModal));
  if (ui.folderModal?.focus) {
    ui.folderModal.focus = false;
    document.getElementById("rev-folder-name-input")?.focus({ preventScroll: true });
    return;
  }
  if (ui.focusFolderRename) {
    ui.focusFolderRename = false;
    const renameInput = document.getElementById("rev-folder-rename-input") as HTMLInputElement | null;
    if (renameInput) {
      renameInput.focus({ preventScroll: true });
      renameInput.select();
    }
    return;
  }
  if (ui.focusTitleRename) {
    ui.focusTitleRename = false;
    const renameInput = document.getElementById("rev-title-rename-input") as HTMLInputElement | null;
    if (renameInput) {
      renameInput.focus({ preventScroll: true });
      renameInput.select();
    }
    return;
  }
  if (active && document.activeElement === active) return;
  // WHY: Focus on the page makes Space and Enter play or check a passage.
  if (active?.closest(".hl-sheet")) {
    const same = focusId ? `#${focusId}` : focusExact;
    const again = same ? root.querySelector<HTMLElement>(`.hl-sheet ${same}:not(:disabled)`) : null;
    (again ?? root.querySelector<HTMLElement>('[data-action="close-highlights"]'))?.focus({ preventScroll: true });
    return;
  }
  if (focusId) {
    const el = document.getElementById(focusId);
    if (typed !== null && el instanceof HTMLInputElement) el.value = typed;
    el?.focus({ preventScroll: true });
    if (caret !== null && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
      el.setSelectionRange(caret, caret);
    }
  } else if (focusAction) {
    const same = focusTurn === undefined ? "" : `[data-turn-index="${focusTurn}"]`;
    (root.querySelector<HTMLElement>(focusExact) ?? root.querySelector<HTMLElement>(`[data-action="${focusAction}"]${same}`))?.focus({ preventScroll: true });
  }
}

export const asking = askController({
  myWords: () => JSON.stringify(state.snapshot?.settings.my_words ?? []),
  ask: ui.ask,
  detail: () => ui.detail,
  render,
  focusStep: () => document.getElementById("ask-title")?.focus(),
  showProblem: () => document.querySelector(".ask-sheet [role=alert]")?.scrollIntoView({ block: "nearest" }),
  toast: (message) => showToast({ message, iconName: "circle-check" }),
  showTranscript: () => showTranscript(),
  showing: () => ui.aiOpen && ui.view === "detail",
  openPassage: (first, last) => {
    const turn = ui.detail?.turns.find((t) => first >= t.first_word && first <= t.last_word);
    if (!turn) return;
    showTranscript()
      .then(() => goToTurn(turn.index, { first, last: Math.min(last, turn.last_word) }))
      .catch((e) => showError("The passage did not open", plainError(e)));
  },
});

export const askMark = (jobId: string) => state.snapshot?.jobs.find((j) => j.job_id === jobId)?.ask ?? null;

/** Says an answer came, or did not, for an interview whose sheet is not in view. */
export function announceAnswers(before: AppSnapshotDto | null, next: AppSnapshotDto): void {
  for (const job of next.jobs) {
    const was = before?.jobs.find((j) => j.job_id === job.job_id)?.ask;
    if (was?.state !== "asking" || !job.ask || job.ask.state === "asking") continue;
    if (ui.aiOpen && ui.view === "detail" && ui.detail?.job_id === job.job_id) continue;
    if (ui.toast?.actionId === "toast-undo") continue;
    state.answeredJob = job.job_id;
    showToast({
      message: `${jobDisplayName(job)}: ${markLine(job.ask)}`,
      iconName: job.ask.state === "ready" ? "circle-check" : "triangle-alert",
      actionLabel: "Show",
      actionId: "show-answered",
    });
  }
}

export function computeMenuStyle(anchor: HTMLElement): string {
  const rect = anchor.getBoundingClientRect();
  const rootRect = root.getBoundingClientRect();
  const top = rect.bottom - rootRect.top + 8;
  const right = Math.max(12, rootRect.right - rect.right);
  const maxTop = Math.max(12, rootRect.height - 260);
  if (top > maxTop) {
    const bottom = Math.max(12, rootRect.bottom - rect.top + 8);
    return `bottom:${Math.round(bottom)}px;right:${Math.round(right)}px;`;
  }
  return `top:${Math.round(top)}px;right:${Math.round(right)}px;`;
}

export function toggleMenu(kind: NonNullable<ReviewMenuKind>, anchor: HTMLElement): void {
  const same =
    ui.menu &&
    ui.menu.type === kind.type &&
    (kind.type !== "speaker" || (ui.menu.type === "speaker" && ui.menu.turnIndex === kind.turnIndex));
  if (same) {
    ui.menu = null;
    ui.menuStyle = "";
  } else {
    ui.menu = kind;
    ui.menuStyle = computeMenuStyle(anchor);
  }
  render();
  if (ui.menu) {
    const first = root.querySelector<HTMLElement>('.rev-menu [role="menuitem"]');
    first?.focus({ preventScroll: true });
  }
}
