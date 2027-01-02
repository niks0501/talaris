import { formatClock } from "./api.ts";
import { icon } from "./icons.ts";
import { escapeHtml, jobDisplayName } from "./panel-common.ts";
import type { SearchHitDto, SearchResultsDto } from "./search-types.ts";

export const SEARCH_DEBOUNCE_MS = 120;

export interface LibrarySearchState {
  query: string;
  scopeFolderId: string | null;
  scopeFolderName: string | null;
  scopeOnlyFolder: boolean;
  results: SearchResultsDto | null;
  busy: boolean;
  error: string | null;
  seq: number;
}

export function createLibrarySearchState(): LibrarySearchState {
  return {
    query: "",
    scopeFolderId: null,
    scopeFolderName: null,
    scopeOnlyFolder: false,
    results: null,
    busy: false,
    error: null,
    seq: 0,
  };
}

export function resetLibrarySearch(search: LibrarySearchState): void {
  search.seq += 1;
  search.query = "";
  search.results = null;
  search.busy = false;
  search.error = null;
}

export function activeSearchFolderId(search: LibrarySearchState): string | null {
  return search.scopeOnlyFolder && search.scopeFolderId ? search.scopeFolderId : null;
}

export function syncSearchScopeFolder(
  search: LibrarySearchState,
  folder: { id: string; name: string } | null,
): void {
  if (!folder) {
    search.scopeFolderId = null;
    search.scopeFolderName = null;
    search.scopeOnlyFolder = false;
    return;
  }
  const changed = search.scopeFolderId !== folder.id;
  search.scopeFolderId = folder.id;
  search.scopeFolderName = folder.name;
  if (changed) search.scopeOnlyFolder = true;
}

export function foldSearchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

export function searchCountText(search: LibrarySearchState): string {
  if (!search.query.trim()) return "";
  if (search.error) return "Search failed";
  if (search.busy && !search.results) return "Searching";
  const total = search.results?.total ?? 0;
  if (total === 0) return "No matches";
  return total === 1 ? "1 match" : `${total} matches`;
}

export function highlightSnippetHtml(snippet: string, terms: readonly string[]): string {
  const foldedTerms = terms
    .map((t) => foldSearchText(t).trim())
    .filter((t) => t.length > 0);
  if (foldedTerms.length === 0) return escapeHtml(snippet);

  return snippet
    .split(/(\s+)/)
    .map((part) => {
      if (/^\s+$/.test(part)) return part;
      const run = foldSearchText(part).match(/[\p{Alphabetic}\p{N}]+/gu)?.[0] ?? "";
      const matched =
        run.length > 0 && foldedTerms.some((term) => run === term || run.startsWith(term));
      const safe = escapeHtml(part);
      return matched ? `<mark class="search-mark">${safe}</mark>` : safe;
    })
    .join("");
}

export interface SearchBarOptions {
  inputId: string;
  countId: string;
  clearAttr: string;
  scopeAttr?: string;
  search: LibrarySearchState;
  placeholder: string;
  compact?: boolean;
  shortcut?: string;
}

export function renderSearchBarHtml(opts: SearchBarOptions): string {
  const hasQuery = opts.search.query.length > 0;
  const count = searchCountText(opts.search);
  const shortcutAttr = opts.shortcut ? ` aria-keyshortcuts="${escapeHtml(opts.shortcut)}"` : "";
  const kbdHint = opts.shortcut ? `<kbd class="search-kbd">Ctrl+K</kbd>` : "";
  const scopeBtn =
    opts.scopeAttr && opts.search.scopeFolderId && opts.search.scopeFolderName
      ? `<button type="button" class="btn btn-sm${opts.search.scopeOnlyFolder ? " is-active" : " btn-quiet"} search-scope" ${opts.scopeAttr} aria-pressed="${opts.search.scopeOnlyFolder}">${icon("folder")}<span>${escapeHtml(opts.search.scopeOnlyFolder ? opts.search.scopeFolderName : "All recordings")}</span></button>`
      : "";
  return `<div class="search-bar${opts.compact ? " is-compact" : ""}" role="search">
    <div class="search-field">
      ${icon("search")}
      <input id="${escapeHtml(opts.inputId)}" type="text" class="search-input" value="${escapeHtml(opts.search.query)}" placeholder="${escapeHtml(opts.placeholder)}" aria-label="${escapeHtml(opts.placeholder)}" autocomplete="off" spellcheck="false"${shortcutAttr} />
      ${kbdHint}
      <button type="button" class="round round-sm search-clear" ${opts.clearAttr} aria-label="Clear search" title="Clear search"${hasQuery ? "" : " hidden"}>${icon("x")}</button>
    </div>
    <div class="search-meta">
      <span id="${escapeHtml(opts.countId)}" class="search-count" role="status" aria-live="polite">${escapeHtml(count)}</span>
      ${scopeBtn}
    </div>
  </div>`;
}

function hitMetaHtml(hit: SearchHitDto): string {
  const parts: string[] = [];
  if (hit.folder_name) parts.push(`<span class="search-folder">${escapeHtml(hit.folder_name)}</span>`);
  if (hit.start_ms !== null) {
    parts.push(`<span class="badge search-time">${escapeHtml(formatClock(hit.start_ms))}</span>`);
  } else if (hit.duration_ms > 0) {
    parts.push(`<span class="search-duration">${escapeHtml(formatClock(hit.duration_ms))}</span>`);
  }
  return parts.join("");
}

export function renderReviewSearchResultsHtml(
  results: SearchResultsDto,
  query: string,
  hitAttr = 'data-action="open-search-hit"',
): string {
  if (results.hits.length === 0) {
    return `<div class="empty-state search-empty"><b>No recordings matched</b>Nothing visible matched \u201c${escapeHtml(query.trim())}\u201d. Hidden words are excluded from search.</div>`;
  }
  return `<div class="rev-lib search-results">${results.hits
    .map((hit) => {
      const wordAttr = hit.first_word !== null ? ` data-first-word="${hit.first_word}"` : "";
      const snippet = hit.snippet
        ? `<span class="search-snippet">${highlightSnippetHtml(hit.snippet, hit.snippet_terms)}</span>`
        : "";
      return `<button type="button" class="rev-lib-row search-hit" ${hitAttr} data-job-id="${escapeHtml(hit.job_id)}"${wordAttr}>
        <div class="grow search-hit-body">
          <div class="search-hit-head">
            <span class="rev-lib-title">${escapeHtml(jobDisplayName(hit))}</span>
            <span class="search-hit-meta">${hitMetaHtml(hit)}</span>
          </div>
          ${snippet}
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>`;
    })
    .join("")}</div>`;
}

export function renderPanelSearchResultsHtml(
  results: SearchResultsDto,
  query: string,
  hitAttr = 'data-action="panel-open-search-hit"',
): string {
  if (results.hits.length === 0) {
    return `<div class="empty-state search-empty"><b>No matches</b>Nothing visible matched \u201c${escapeHtml(query.trim())}\u201d.</div>`;
  }
  return results.hits
    .map((hit) => {
      const wordAttr = hit.first_word !== null ? ` data-first-word="${hit.first_word}"` : "";
      const snippet = hit.snippet
        ? `<span class="row-sub search-snippet">${highlightSnippetHtml(hit.snippet, hit.snippet_terms)}</span>`
        : `<span class="row-sub">${escapeHtml(hit.start_ms !== null ? formatClock(hit.start_ms) : formatClock(hit.duration_ms))}</span>`;
      const timeBadge =
        hit.snippet && hit.start_ms !== null
          ? `<span class="badge search-time">${escapeHtml(formatClock(hit.start_ms))}</span>`
          : "";
      return `<button type="button" class="row search-hit-compact" ${hitAttr} data-job-id="${escapeHtml(hit.job_id)}"${wordAttr}>
        <div class="grow">
          <div class="search-hit-head">
            <span class="row-title is-name">${escapeHtml(jobDisplayName(hit))}</span>
            ${timeBadge}
          </div>
          ${snippet}
        </div>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>`;
    })
    .join("");
}

export interface SearchController {
  runNow: () => Promise<void>;
  schedule: (nextQuery: string) => void;
  clear: () => void;
  cancelTimer: () => void;
}

export function createSearchController(opts: {
  getState: () => LibrarySearchState;
  queryApi: (query: string, folderId: string | null) => Promise<SearchResultsDto>;
  patch: () => void;
}): SearchController {
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const runNow = async (): Promise<void> => {
    cancelTimer();
    const s = opts.getState();
    const trimmed = s.query.trim();
    if (!trimmed) {
      s.seq += 1;
      s.results = null;
      s.busy = false;
      s.error = null;
      opts.patch();
      return;
    }
    const seq = ++s.seq;
    s.busy = true;
    s.error = null;
    opts.patch();
    try {
      const results = await opts.queryApi(trimmed, activeSearchFolderId(s));
      if (seq !== s.seq) return;
      s.results = results;
      s.busy = false;
      s.error = null;
      opts.patch();
    } catch {
      if (seq !== s.seq) return;
      s.busy = false;
      s.results = null;
      s.error = "Search could not finish.";
      opts.patch();
    }
  };

  const schedule = (nextQuery: string): void => {
    const s = opts.getState();
    s.query = nextQuery;
    s.error = null;
    if (!nextQuery.trim()) {
      cancelTimer();
      s.seq += 1;
      s.results = null;
      s.busy = false;
      opts.patch();
      return;
    }
    s.busy = true;
    cancelTimer();
    opts.patch();
    timer = setTimeout(() => {
      timer = null;
      void runNow();
    }, SEARCH_DEBOUNCE_MS);
  };

  const clear = (): void => {
    cancelTimer();
    resetLibrarySearch(opts.getState());
    opts.patch();
  };

  return { runNow, schedule, clear, cancelTimer };
}
