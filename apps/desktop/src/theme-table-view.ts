import { detailsButton } from "./details.ts";
import type { Plain } from "./plain.ts";
import { unreadableLines } from "./chapter-note.ts";
import { formatClock } from "./api.ts";
import { icon } from "./icons.ts";
import { escapeHtml, pluralize } from "./panel-view.ts";
import { TIP_IDS, isTipVisible } from "./practice.ts";
import {
  groupQuotesByPerson,
  leftOutLineText,
  orderThemeRows,
  pickOverviewQuote,
  resolveTableLayout,
  trimFillers,
} from "./theme-table.ts";
import type {
  AppSnapshotDto,
  SaveErrorKind,
  ThemeQuoteDto,
  ThemeRowDto,
  ThemeTableDto,
} from "./types.ts";

export type ThemeViewMode = "overview" | "detailed";
export type ThemeWordsMode = "spoken" | "trimmed";

export interface ThemeSaveErrorState {
  kind: SaveErrorKind;
  format: "docx" | "csv" | "pack";
  destPath: string;
  wordsMode: ThemeWordsMode;
  fileName: string;
  message: Plain;
}

export interface ThemeDragState {
  kind: "quote" | "theme";
  sourceThemeKey: string;
  sourceThemeName: string;
  quote?: ThemeQuoteDto;
  movedPx: number;
  pointerX: number;
  pointerY: number;
  targetThemeKey: string | null;
  targetNewTheme: boolean;
}

export interface NewThemePromptState {
  afterThemeKey: string;
  sourceThemeName: string;
  quote: ThemeQuoteDto;
  mode: "move" | "also";
  draftName: string;
}

export interface ThemeTableUiState {
  table: ThemeTableDto | null;
  loading: boolean;
  viewMode: ThemeViewMode;
  wordsMode: ThemeWordsMode;
  frozenOrder: string[] | null;
  overviewChoice: Record<string, string>;
  playingKey: string | null;
  renamingThemeKey: string | null;
  renameDraft: string;
  newThemePrompt: NewThemePromptState | null;
  drag: ThemeDragState | null;
  viewportWidth: number;
  fixWordsEnabled: boolean;
  proofPackOpen?: boolean;
  saveBusy?: boolean;
  saveError?: ThemeSaveErrorState | null;
}

export function createInitialThemeTableUiState(viewportWidth = 1280): ThemeTableUiState {
  return {
    table: null,
    loading: false,
    viewMode: "overview",
    wordsMode: "spoken",
    frozenOrder: null,
    overviewChoice: {},
    playingKey: null,
    renamingThemeKey: null,
    renameDraft: "",
    newThemePrompt: null,
    drag: null,
    viewportWidth,
    fixWordsEnabled: true,
    proofPackOpen: false,
    saveBusy: false,
    saveError: null,
  };
}

export function quoteCardKey(rowKey: string, q: ThemeQuoteDto): string {
  return `${rowKey}:${q.job_id}:${q.highlight_id}`;
}

export function overviewCellKey(rowKey: string, person: string): string {
  return `${rowKey}::${person}`;
}

function renderQuoteCard(
  row: ThemeRowDto,
  q: ThemeQuoteDto,
  ui: ThemeTableUiState,
  moreCount: number,
  cellKey: string,
): string {
  const cardKey = quoteCardKey(row.key, q);
  const isPlaying = ui.playingKey === cardKey;
  const isDragging =
    ui.drag?.kind === "quote" &&
    ui.drag.sourceThemeKey === row.key &&
    ui.drag.quote?.job_id === q.job_id &&
    ui.drag.quote?.highlight_id === q.highlight_id;
  const displayText = ui.wordsMode === "trimmed" ? trimFillers(q.text) : q.text;
  const timeRange = `${formatClock(q.start_ms)}\u2013${formatClock(q.end_ms)}`;
  const noteHtml =
    ui.viewMode === "detailed" && q.note.trim()
      ? `<p class="tt-quote-note">${escapeHtml(q.note)}</p>`
      : "";
  const timeHtml =
    ui.viewMode === "detailed"
      ? `<span class="mono">${escapeHtml(timeRange)}</span>`
      : `<span class="mono">${escapeHtml(formatClock(q.start_ms))}</span>`;
  const moreHtml =
    ui.viewMode === "overview" && moreCount > 0
      ? `<span class="tt-more-count">${escapeHtml(`${moreCount} more`)}</span>
         <button class="btn btn-sm btn-quiet" data-action="tt-next-quote" data-cell-key="${escapeHtml(cellKey)}" data-theme-key="${escapeHtml(row.key)}" data-person="${escapeHtml(q.speaker_code)}">Show another quote</button>`
      : "";

  return `<article class="tt-quote${isDragging ? " is-dragging" : ""}" tabindex="0" data-tt-quote="true" data-theme-key="${escapeHtml(row.key)}" data-theme-name="${escapeHtml(row.name)}" data-job-id="${escapeHtml(q.job_id)}" data-highlight-index="${q.highlight_index}" data-highlight-id="${escapeHtml(q.highlight_id)}" data-first-word="${q.first_word}" data-person="${escapeHtml(q.speaker_code)}" data-start-ms="${q.start_ms}" data-end-ms="${q.end_ms}" data-card-key="${escapeHtml(cardKey)}" aria-label="${escapeHtml(`${q.speaker_code} quote in ${row.name}: ${displayText}`)}">
    <div class="tt-quote-side">
      <button class="tt-play${isPlaying ? " is-playing" : ""}" data-action="tt-play-quote" data-card-key="${escapeHtml(cardKey)}" data-job-id="${escapeHtml(q.job_id)}" data-start-ms="${q.start_ms}" data-end-ms="${q.end_ms}" aria-label="${isPlaying ? "Stop quote" : "Play quote"}" title="${isPlaying ? "Stop" : "Play"}"${q.has_audio ? "" : " disabled"}>${icon(isPlaying ? "square" : "play")}</button>
      <button class="tt-handle" data-action="tt-quote-handle" data-tt-quote-handle="true" data-theme-key="${escapeHtml(row.key)}" data-theme-name="${escapeHtml(row.name)}" data-job-id="${escapeHtml(q.job_id)}" data-highlight-index="${q.highlight_index}" data-highlight-id="${escapeHtml(q.highlight_id)}" data-person="${escapeHtml(q.speaker_code)}" aria-label="${escapeHtml(`Move ${q.speaker_code}'s quote from ${row.name}`)}" title="Move quote">${icon("grip-vertical")}</button>
    </div>
    <div class="tt-quote-body">
      <p class="tt-quote-text">${escapeHtml(displayText)}</p>
      <div class="tt-quote-meta">
        <span>${escapeHtml(q.interview_name)}</span>
        ${timeHtml}
      </div>
      ${noteHtml}
      <div class="tt-quote-foot">
        ${moreHtml}
        <button class="tt-quote-menu-btn" data-action="tt-quote-menu" data-theme-key="${escapeHtml(row.key)}" data-theme-name="${escapeHtml(row.name)}" data-job-id="${escapeHtml(q.job_id)}" data-highlight-index="${q.highlight_index}" data-highlight-id="${escapeHtml(q.highlight_id)}" data-first-word="${q.first_word}" data-person="${escapeHtml(q.speaker_code)}" aria-label="${escapeHtml(`Actions for ${q.speaker_code}'s quote`)}" title="Quote actions">${icon("ellipsis")}</button>
      </div>
    </div>
  </article>`;
}

function peopleWord(count: number): string {
  return count === 1 ? "1 person" : `${count} people`;
}

function renderThemeHeader(row: ThemeRowDto, ui: ThemeTableUiState): string {
  const isRenaming = ui.renamingThemeKey === row.key;
  const nameBlock = isRenaming
    ? `<input class="tt-theme-rename-input" id="tt-rename-input" data-tt-rename-key="${escapeHtml(row.key)}" data-tt-rename-old="${escapeHtml(row.name)}" type="text" value="${escapeHtml(ui.renameDraft)}" maxlength="80" aria-label="Rename theme ${escapeHtml(row.name)}" />`
    : `<button class="tt-theme-name-btn" data-action="tt-start-rename" data-theme-key="${escapeHtml(row.key)}" data-theme-name="${escapeHtml(row.name)}" title="Rename theme">${escapeHtml(row.name)}</button>`;

  return `<div class="tt-row-head">
    <button class="tt-handle" data-action="tt-theme-handle" data-tt-theme-handle="true" data-theme-key="${escapeHtml(row.key)}" data-theme-name="${escapeHtml(row.name)}" aria-label="${escapeHtml(`Combine or rename ${row.name}`)}" title="Combine theme">${icon("grip-vertical")}</button>
    <div class="tt-theme-meta">
      ${nameBlock}
      <span class="tt-theme-count">${escapeHtml(`${peopleWord(row.people_count)}, ${pluralize(row.quote_count, "quote")}`)}</span>
    </div>
  </div>`;
}

function renderCellContent(
  row: ThemeRowDto,
  person: string,
  quotesForPerson: ThemeQuoteDto[],
  ui: ThemeTableUiState,
): string {
  if (quotesForPerson.length === 0) return "";
  const cellKey = overviewCellKey(row.key, person);
  if (ui.viewMode === "overview") {
    const picked = pickOverviewQuote(quotesForPerson, ui.overviewChoice, cellKey);
    if (!picked) return "";
    return `<div class="tt-cell-quotes">${renderQuoteCard(row, picked.current, ui, picked.moreCount, cellKey)}</div>`;
  }
  return `<div class="tt-cell-quotes">${quotesForPerson
    .map((q) => renderQuoteCard(row, q, ui, 0, cellKey))
    .join("")}</div>`;
}

function renderNewThemeInlineRow(ui: ThemeTableUiState): string {
  const prompt = ui.newThemePrompt;
  if (!prompt) return "";
  return `<div class="tt-new-theme-row" role="group" aria-label="New theme name">
    ${icon("plus")}
    <input id="tt-new-theme-input" type="text" value="${escapeHtml(prompt.draftName)}" placeholder="Name this theme" maxlength="80" aria-label="New theme name" />
    <button class="btn btn-primary btn-sm" data-action="tt-confirm-new-theme">Save theme</button>
    <button class="btn btn-sm" data-action="tt-cancel-new-theme">Cancel</button>
  </div>`;
}

function renderSaveError(saveErr: ThemeSaveErrorState | null | undefined): string {
  return saveErr
    ? `<div class="glass notice" role="alert">
        <div class="notice-title"><span class="danger-icon">${icon("triangle-alert")}</span>${escapeHtml(saveErr.kind === "file_open" ? `${saveErr.fileName} is open in Word` : "Could not save")}</div>
        <p class="notice-copy">${escapeHtml(saveErr.message.plain)}</p>
        <div class="notice-actions">
          ${
            saveErr.kind === "file_open"
              ? `<button class="btn btn-sm btn-primary" data-action="tt-save-retry">Try again</button>
                 <button class="btn btn-sm" data-action="tt-save-copy">Save a copy</button>`
              : `${detailsButton("save file", saveErr.message)}
                 <button class="btn btn-sm" data-action="tt-save-error-dismiss">Dismiss</button>`
          }
        </div>
      </div>`
    : "";
}

export function renderThemeTablePage(
  snapshot: AppSnapshotDto,
  ui: ThemeTableUiState,
): string {
  if (ui.loading && !ui.table) {
    return `<div class="tt-page">
      <h1 class="rev-display">Theme table</h1>
      <p class="rev-subtitle">Loading locked quotes...</p>
    </div>`;
  }

  const table = ui.table;
  const missing = unreadableLines(table?.unreadable)
    .map((line) => `<div class="tt-left-out" role="status">${icon("triangle-alert")}<span class="grow">${escapeHtml(line)}</span></div>`)
    .join("");
  if (!table || table.rows.length === 0) {
    const leftOutHtml =
      table && table.left_out_count > 0
        ? `<div class="tt-left-out" role="status">
            ${icon("triangle-alert")}
            <span class="grow">${escapeHtml(leftOutLineText(table.left_out_count))}</span>
            <button class="btn btn-sm" data-action="tt-go-left-out">Go to them</button>
          </div>`
        : "";
    return `<div class="tt-page">
      <h1 class="rev-display">Theme table</h1>
      <p class="rev-subtitle">Lock a labeled quote to start the table.</p>
      ${missing}${leftOutHtml}
    </div>`;
  }

  const { orderedRows, isOutOfOrder } = orderThemeRows(table.rows, ui.frozenOrder);
  const layout = resolveTableLayout(
    snapshot.settings.table_shape,
    table.people.length,
    ui.viewportWidth,
  );
  const totalQuotes = table.rows.reduce((sum, r) => sum + r.quote_count, 0);

  const showQuoteTip = isTipVisible(snapshot.settings, TIP_IDS.themeMoveQuote);
  const showCombineTip = isTipVisible(snapshot.settings, TIP_IDS.themeCombine);
  const tipsHtml =
    showQuoteTip || showCombineTip
      ? `<div class="tt-tips">
          ${showQuoteTip ? `<p class="tip-pill">${icon("grip-vertical")}<span>Drag a quote to another theme, or press its handle for a list.</span></p>` : ""}
          ${showCombineTip ? `<p class="tip-pill">${icon("table")}<span>Drag a theme\u2019s handle onto another theme to combine them.</span></p>` : ""}
        </div>`
      : "";

  const leftOutHtml =
    table.left_out_count > 0
      ? `<div class="tt-left-out" role="status">
          ${icon("triangle-alert")}
          <span class="grow">${escapeHtml(leftOutLineText(table.left_out_count))}</span>
          <button class="btn btn-sm" data-action="tt-go-left-out">Go to them</button>
        </div>`
      : "";

  const saveErrorHtml = renderSaveError(ui.saveError);

  const controlsHtml = `<div class="tt-controls">
    <div class="mode-toggle" role="group" aria-label="Detail level">
      <button class="seg-btn${ui.viewMode === "overview" ? " seg-active" : ""}" data-action="tt-view-mode" data-mode="overview" aria-pressed="${ui.viewMode === "overview"}">Overview</button>
      <button class="seg-btn${ui.viewMode === "detailed" ? " seg-active" : ""}" data-action="tt-view-mode" data-mode="detailed" aria-pressed="${ui.viewMode === "detailed"}">Detailed</button>
    </div>
    <div class="mode-toggle" role="group" aria-label="Quote wording">
      <button class="seg-btn${ui.wordsMode === "spoken" ? " seg-active" : ""}" data-action="tt-words-mode" data-mode="spoken" aria-pressed="${ui.wordsMode === "spoken"}">As spoken</button>
      <button class="seg-btn${ui.wordsMode === "trimmed" ? " seg-active" : ""}" data-action="tt-words-mode" data-mode="trimmed" aria-pressed="${ui.wordsMode === "trimmed"}">Trimmed</button>
    </div>
    ${isOutOfOrder ? `<button class="btn btn-sm" data-action="tt-sort-most-people">Put most people first</button>` : ""}
  </div>`;

  const drag = ui.drag;
  const bodyHtml =
    layout === "side"
      ? `<div class="tt-scroll-wrap">
          <table class="tt-table is-side">
            <thead>
              <tr>
                <th class="tt-theme-col" scope="col">Theme</th>
                ${table.people.map((p) => `<th scope="col">${escapeHtml(p)}</th>`).join("")}
              </tr>
            </thead>
            <tbody>
              ${orderedRows
                .map((row) => {
                  const byPerson = groupQuotesByPerson(row.quotes);
                  const isThemeDragSource = drag?.kind === "theme" && drag.sourceThemeKey === row.key;
                  const isThemeDropTarget =
                    drag?.kind === "theme" &&
                    drag.targetThemeKey === row.key &&
                    drag.sourceThemeKey !== row.key;
                  const rowHtml = `<tr class="${isThemeDragSource ? "is-dragging" : ""}${isThemeDropTarget ? " is-drop-theme" : ""}" data-tt-row-key="${escapeHtml(row.key)}" data-tt-row-name="${escapeHtml(row.name)}">
                    <th scope="row">${renderThemeHeader(row, ui)}</th>
                    ${table.people
                      .map((person) => {
                        const isCellDropTarget =
                          drag?.kind === "quote" &&
                          drag.quote?.speaker_code === person &&
                          drag.targetThemeKey === row.key &&
                          drag.sourceThemeKey !== row.key;
                        const quotes = byPerson.get(person) ?? [];
                        return `<td class="${quotes.length === 0 ? "is-empty" : ""}${isCellDropTarget ? " is-drop-cell" : ""}" data-tt-cell-row="${escapeHtml(row.key)}" data-tt-cell-person="${escapeHtml(person)}">${renderCellContent(row, person, quotes, ui)}</td>`;
                      })
                      .join("")}
                  </tr>`;
                  const inlineNew =
                    ui.newThemePrompt?.afterThemeKey === row.key
                      ? `<tr><td colspan="${table.people.length + 1}">${renderNewThemeInlineRow(ui)}</td></tr>`
                      : "";
                  return rowHtml + inlineNew;
                })
                .join("")}
            </tbody>
          </table>
        </div>`
      : `<div class="tt-stack">
          ${orderedRows
            .map((row) => {
              const byPerson = groupQuotesByPerson(row.quotes);
              const isThemeDragSource = drag?.kind === "theme" && drag.sourceThemeKey === row.key;
              const isThemeDropTarget =
                drag?.kind === "theme" &&
                drag.targetThemeKey === row.key &&
                drag.sourceThemeKey !== row.key;
              const rowHtml = `<section class="tt-stack-row${isThemeDragSource ? " is-dragging" : ""}${isThemeDropTarget ? " is-drop-theme" : ""}" data-tt-row-key="${escapeHtml(row.key)}" data-tt-row-name="${escapeHtml(row.name)}">
                ${renderThemeHeader(row, ui)}
                ${table.people
                  .map((person) => {
                    const quotes = byPerson.get(person) ?? [];
                    const isCellDropTarget =
                      drag?.kind === "quote" &&
                      drag.quote?.speaker_code === person &&
                      drag.targetThemeKey === row.key &&
                      drag.sourceThemeKey !== row.key;
                    if (quotes.length === 0 && !isCellDropTarget) return "";
                    return `<div class="tt-stack-cell${isCellDropTarget ? " is-drop-cell" : ""}" data-tt-cell-row="${escapeHtml(row.key)}" data-tt-cell-person="${escapeHtml(person)}">
                      <span class="tt-stack-person">${escapeHtml(person)}</span>
                      ${renderCellContent(row, person, quotes, ui)}
                    </div>`;
                  })
                  .join("")}
              </section>`;
              const inlineNew =
                ui.newThemePrompt?.afterThemeKey === row.key ? renderNewThemeInlineRow(ui) : "";
              return rowHtml + inlineNew;
            })
            .join("")}
        </div>`;

  const newThemeDropHtml =
    drag?.kind === "quote"
      ? `<div class="tt-new-theme-drop${drag.targetNewTheme ? " is-drop-active" : ""}" data-tt-new-theme-drop="true">${icon("plus")}<span>New theme</span></div>`
      : "";

  const ghostLabel =
    drag && drag.movedPx >= 6
      ? drag.kind === "quote" && drag.quote
        ? drag.targetNewTheme
          ? `Move ${drag.quote.speaker_code}\u2019s quote to New theme`
          : drag.targetThemeKey && drag.targetThemeKey !== drag.sourceThemeKey
            ? `Move ${drag.quote.speaker_code}\u2019s quote to ${orderedRows.find((r) => r.key === drag.targetThemeKey)?.name ?? "theme"}`
            : `Moving ${drag.quote.speaker_code}\u2019s quote`
        : drag.targetThemeKey && drag.targetThemeKey !== drag.sourceThemeKey
          ? `Combine ${drag.sourceThemeName} with ${orderedRows.find((r) => r.key === drag.targetThemeKey)?.name ?? "theme"}`
          : `Combining ${drag.sourceThemeName}`
      : "";

  const ghostHtml = ghostLabel
    ? `<div class="tt-drag-ghost" style="left:${Math.round(drag!.pointerX + 14)}px;top:${Math.round(drag!.pointerY + 14)}px;">${escapeHtml(ghostLabel)}</div>`
    : "";

  return `<div class="tt-page${layout === "side" ? " is-side" : ""}">
    <h1 class="rev-display">Theme table</h1>
    <p class="rev-subtitle">${escapeHtml(`${pluralize(orderedRows.length, "theme")}, ${peopleWord(table.people.length)}, ${pluralize(totalQuotes, "quote")}`)}</p>
    ${tipsHtml}
    ${missing}${leftOutHtml}
    ${saveErrorHtml}
    ${controlsHtml}
    ${bodyHtml}
    ${newThemeDropHtml}
    ${ghostHtml}
  </div>`;
}
