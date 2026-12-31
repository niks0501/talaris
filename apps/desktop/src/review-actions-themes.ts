import { api } from "./api";
import { chapterNoteText } from "./chapter-note";
import { replayWindowMs } from "./check-quotes";
import { selectJob } from "./review-interviews";
import { goToQuote } from "./review-listening";
import { openFixEditorForTurn } from "./review-quotes";
import { computeMenuStyle, render, showError, showToast, toggleMenu } from "./review-screen";
import { type ReviewState } from "./review-state";
import {
  applyCombineThemes,
  applyMoveThemeQuote,
  findThemeQuote,
  getThemeState,
  openThemeTableView,
  runThemeSave,
  stopThemeQuotePlayback,
} from "./review-themes";
import { nextOverviewQuoteKey } from "./theme-table";
import { open, save } from "@tauri-apps/plugin-dialog";

export async function onOpenThemeTable(): Promise<void> {
  await openThemeTableView();
  return;
}

export async function onOpenChapterNote(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  ui.aiOpen = false;
  ui.helpOpen = false;
  ui.matchAsideOpen = false;
  if (ui.themeTable) ui.themeTable.proofPackOpen = false;
  try {
    ui.chapterNote = { counts: await api.getChapterNote(), copyFailed: false };
  } catch (e) {
    showError(String(e));
    return;
  }
  render();
  document.getElementById(ui.chapterNote.counts.quotes ? "rev-note-copy" : "rev-note-close")?.focus();
  return;
}

export async function onCloseChapterNote(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.chapterNote = null;
  render();
  return;
}

export async function onCopyChapterNote(state: ReviewState): Promise<void> {
  const { ui } = state;
  try {
    // Counted again, so a quote locked or changed since the sheet opened is in it.
    const counts = await api.getChapterNote();
    const text = chapterNoteText(counts);
    const res = text ? await api.copyPrivately(text) : null;
    ui.chapterNote = { counts, copyFailed: res?.ok === false };
    if (res?.ok) showToast({ message: "Copied the note.", iconName: "copy" });
    else render();
  } catch (e) {
    showError(String(e));
  }
  return;
}

export async function onTtMenuSave(_state: ReviewState, el: HTMLElement): Promise<void> {
  toggleMenu({ type: "tt-save" }, el);
  return;
}

export async function onTtSaveWord(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  const dest = await save({
    defaultPath: "Theme table.docx",
    filters: [{ name: "Word document", extensions: ["docx"] }],
  });
  if (typeof dest !== "string") return;
  await runThemeSave("docx", dest, getThemeState().wordsMode, false);
  return;
}

export async function onTtSaveCsv(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  const dest = await save({
    defaultPath: "Theme table.csv",
    filters: [{ name: "Excel CSV", extensions: ["csv"] }],
  });
  if (typeof dest !== "string") return;
  await runThemeSave("csv", dest, getThemeState().wordsMode, false);
  return;
}

export async function onTtOpenProofPack(state: ReviewState): Promise<void> {
  const { ui } = state;
  ui.menu = null;
  ui.aiOpen = false;
  ui.helpOpen = false;
  ui.matchAsideOpen = false;
  getThemeState().proofPackOpen = true;
  ui.chapterNote = null;
  render();
  return;
}

export async function onTtCloseProofPack(): Promise<void> {
  getThemeState().proofPackOpen = false;
  render();
  return;
}

export async function onTtSavePack(): Promise<void> {
  const dest = await open({ directory: true });
  if (typeof dest !== "string") return;
  await runThemeSave("pack", dest, getThemeState().wordsMode, false);
  return;
}

export async function onTtSaveRetry(): Promise<void> {
  const err = getThemeState().saveError;
  if (!err) return;
  await runThemeSave(err.format, err.destPath, err.wordsMode, false);
  return;
}

export async function onTtSaveCopy(): Promise<void> {
  const err = getThemeState().saveError;
  if (!err) return;
  await runThemeSave(err.format, err.destPath, err.wordsMode, true);
  return;
}

export async function onTtSaveErrorDismiss(): Promise<void> {
  getThemeState().saveError = null;
  render();
  return;
}

export async function onTtOpenSavedFolder(state: ReviewState): Promise<void> {
  if (state.lastSavedFolderPath) {
    await api.openSavedFolder(state.lastSavedFolderPath).catch((e) => showError(String(e)));
  }
  return;
}

export async function onTtViewMode(_state: ReviewState, el: HTMLElement): Promise<void> {
  const mode = el.dataset.mode === "detailed" ? "detailed" : "overview";
  getThemeState().viewMode = mode;
  render();
  return;
}

export async function onTtWordsMode(_state: ReviewState, el: HTMLElement): Promise<void> {
  const mode = el.dataset.mode === "trimmed" ? "trimmed" : "spoken";
  getThemeState().wordsMode = mode;
  render();
  return;
}

export async function onTtSortMostPeople(): Promise<void> {
  const ts = getThemeState();
  ts.frozenOrder = ts.table ? ts.table.rows.map((r) => r.key) : null;
  render();
  return;
}

export async function onTtNextQuote(_state: ReviewState, el: HTMLElement): Promise<void> {
  const ts = getThemeState();
  const cellKey = el.dataset.cellKey ?? "";
  const themeKey = el.dataset.themeKey ?? "";
  const person = el.dataset.person ?? "";
  const row = ts.table?.rows.find((r) => r.key === themeKey);
  const quotes = row?.quotes.filter((q) => q.speaker_code === person) ?? [];
  const next = nextOverviewQuoteKey(quotes, ts.overviewChoice[cellKey]);
  if (next) {
    ts.overviewChoice[cellKey] = next;
    render();
  }
  return;
}

export async function onTtPlayQuote(state: ReviewState, el: HTMLElement): Promise<void> {
  const cardKey = el.dataset.cardKey ?? "";
  const jobId = el.dataset.jobId ?? "";
  const startMs = Number(el.dataset.startMs ?? 0);
  const endMs = Number(el.dataset.endMs ?? startMs);
  const ts = getThemeState();
  if (ts.playingKey === cardKey) {
    stopThemeQuotePlayback();
    render();
    return;
  }
  stopThemeQuotePlayback();
  ts.playingKey = cardKey;
  render();
  const win = replayWindowMs(startMs, endMs, endMs + 1000);
  try {
    await api.playRange(jobId, win.startMs, win.endMs);
    state.themePlayTimer = window.setTimeout(() => {
      stopThemeQuotePlayback();
      render();
    }, Math.max(200, win.durationMs));
  } catch (e) {
    stopThemeQuotePlayback();
    showError(String(e));
  }
  return;
}

export async function onTtQuoteHandle(state: ReviewState, el: HTMLElement, action: string): Promise<void> {
  const { ui } = state;
  if (state.suppressNextThemeClick) {
    state.suppressNextThemeClick = false;
    return;
  }
  const mode = action === "tt-quote-handle" ? "handle" : "menu";
  const themeKey = el.dataset.themeKey ?? "";
  const themeName = el.dataset.themeName ?? "";
  const jobId = el.dataset.jobId ?? "";
  const highlightIndex = Number(el.dataset.highlightIndex ?? 0);
  const highlightId = el.dataset.highlightId ?? "";
  const firstWord = Number(el.dataset.firstWord ?? 0);
  const person = el.dataset.person ?? "";
  ui.menu = {
    type: "tt-quote",
    themeKey,
    themeName,
    jobId,
    highlightIndex,
    highlightId,
    firstWord,
    person,
    mode,
  };
  ui.menuStyle = computeMenuStyle(el);
  render();
  return;
}

export async function onTtThemeHandle(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (state.suppressNextThemeClick) {
    state.suppressNextThemeClick = false;
    return;
  }
  ui.menu = {
    type: "tt-theme",
    themeKey: el.dataset.themeKey ?? "",
    themeName: el.dataset.themeName ?? "",
  };
  ui.menuStyle = computeMenuStyle(el);
  render();
  return;
}

export async function onTtOpenMoveList(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-quote")) return;
  ui.menu = { ...ui.menu, mode: "move-list" };
  render();
  return;
}

export async function onTtOpenAlsoList(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-quote")) return;
  ui.menu = { ...ui.menu, mode: "also-list" };
  render();
  return;
}

export async function onTtMoveQuoteTo(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-quote")) return;
  const m = ui.menu;
  const targetName = el.dataset.targetName ?? "";
  ui.menu = null;
  const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
  if (found && targetName) {
    await applyMoveThemeQuote(found.quote, m.themeKey, m.themeName, targetName, "move");
  }
  return;
}

export async function onTtAlsoPutIn(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-quote")) return;
  const m = ui.menu;
  const targetName = el.dataset.targetName ?? "";
  ui.menu = null;
  const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
  if (found && targetName) {
    await applyMoveThemeQuote(found.quote, m.themeKey, m.themeName, targetName, "also");
  }
  return;
}

export async function onTtTakeOut(state: ReviewState): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-quote")) return;
  const m = ui.menu;
  ui.menu = null;
  const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
  if (found) {
    await applyMoveThemeQuote(found.quote, m.themeKey, m.themeName, null, "remove");
  }
  return;
}

export async function onTtNewThemeFromMenu(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-quote")) return;
  const m = ui.menu;
  const mode = el.dataset.mode === "also" ? "also" : "move";
  ui.menu = null;
  const found = findThemeQuote(m.themeKey, m.jobId, m.highlightId);
  if (found) {
    getThemeState().newThemePrompt = {
      afterThemeKey: m.themeKey,
      sourceThemeName: m.themeName,
      quote: found.quote,
      mode,
      draftName: "",
    };
    render();
    document.getElementById("tt-new-theme-input")?.focus();
  }
  return;
}

export async function onTtConfirmNewTheme(): Promise<void> {
  const ts = getThemeState();
  const prompt = ts.newThemePrompt;
  const input = document.getElementById("tt-new-theme-input") as HTMLInputElement | null;
  const name = (input?.value ?? prompt?.draftName ?? "").trim();
  if (!prompt || !name) return;
  ts.newThemePrompt = null;
  await applyMoveThemeQuote(
    prompt.quote,
    prompt.afterThemeKey,
    prompt.sourceThemeName,
    name,
    prompt.mode,
    prompt.afterThemeKey,
  );
  return;
}

export async function onTtCancelNewTheme(): Promise<void> {
  getThemeState().newThemePrompt = null;
  render();
  return;
}

export async function onTtCombineWith(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-theme")) return;
  const m = ui.menu;
  const targetName = el.dataset.targetName ?? "";
  ui.menu = null;
  if (targetName) {
    await applyCombineThemes(m.themeKey, m.themeName, targetName);
  }
  return;
}

export async function onTtStartRename(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  const ts = getThemeState();
  ui.menu = null;
  ts.renamingThemeKey = el.dataset.themeKey ?? null;
  ts.renameDraft = el.dataset.themeName ?? "";
  render();
  const input = document.getElementById("tt-rename-input") as HTMLInputElement | null;
  input?.focus();
  input?.select();
  return;
}

export async function onTtOpenInInterview(state: ReviewState, el: HTMLElement): Promise<void> {
  const { ui } = state;
  if (!(ui.menu?.type === "tt-quote")) return;
  const m = ui.menu;
  const openFix = el.dataset.fix === "true";
  ui.menu = null;
  stopThemeQuotePlayback();
  await selectJob(m.jobId);
  const turnIndex = await goToQuote(m.highlightIndex, m.firstWord);
  if (openFix && turnIndex !== null) openFixEditorForTurn(turnIndex);
  return;
}

export async function onTtGoLeftOut(): Promise<void> {
  const first = getThemeState().table?.first_left_out;
  if (!first) return;
  stopThemeQuotePlayback();
  await selectJob(first.job_id);
  await goToQuote(first.highlight_index, first.first_word);
  return;
}
