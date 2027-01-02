import { api } from "./api";
import {
  createLibrarySearchState,
  createSearchController,
  renderPanelSearchResultsHtml,
  searchCountText,
} from "./library-search";
import { plain, plainError } from "./plain.ts";
import { render } from "./panel-screen";
import { root, state, type PanelState, ui } from "./panel-state";
import { renderPanelListRowsHtml } from "./panel-view";

function ensureSearch() {
  if (!ui.search) ui.search = createLibrarySearchState();
  return ui.search;
}

export function patchPanelSearch(): void {
  if (!state.snapshot) return;
  const search = ensureSearch();
  const input = root.querySelector<HTMLInputElement>("#panel-lib-search");
  const clearBtn = root.querySelector<HTMLButtonElement>('[data-action="panel-search-clear"]');
  const countEl = root.querySelector<HTMLElement>("#panel-lib-count");
  const resultsEl = root.querySelector<HTMLElement>("#panel-lib-results");
  if (input && input.value !== search.query) input.value = search.query;
  if (clearBtn) clearBtn.hidden = search.query.length === 0;
  if (countEl) countEl.textContent = searchCountText(search);
  if (resultsEl) {
    if (!search.query.trim()) {
      resultsEl.innerHTML = renderPanelListRowsHtml(state.snapshot, ui.folderFilter ?? "all");
    } else if (search.error) {
      resultsEl.innerHTML = `<div class="empty-state search-empty"><b>Search did not finish</b>${search.error}</div>`;
    } else if (search.results) {
      resultsEl.innerHTML = renderPanelSearchResultsHtml(search.results, search.query);
    }
  }
}

export const panelSearch = createSearchController({
  getState: ensureSearch,
  queryApi: (query, folderId) => api.searchRecordings(query, folderId, 50),
  patch: patchPanelSearch,
});

export function onPanelSearchClear(): void {
  panelSearch.clear();
  root.querySelector<HTMLInputElement>("#panel-lib-search")?.focus({ preventScroll: true });
}

export function onPanelSearchScope(): void {
  const search = ensureSearch();
  search.scopeOnlyFolder = !search.scopeOnlyFolder;
  const btn = root.querySelector<HTMLButtonElement>('[data-action="panel-search-scope"]');
  if (btn) {
    btn.setAttribute("aria-pressed", String(search.scopeOnlyFolder));
    btn.classList.toggle("is-active", search.scopeOnlyFolder);
    btn.classList.toggle("btn-quiet", !search.scopeOnlyFolder);
    const label = btn.querySelector("span");
    if (label) {
      label.textContent = search.scopeOnlyFolder && search.scopeFolderName
        ? search.scopeFolderName
        : "All recordings";
    }
  }
  void panelSearch.runNow();
}

export async function onPanelOpenSearchHit(_state: PanelState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  if (!jobId) return;
  const rawWord = el.dataset.firstWord;
  if (rawWord !== undefined) {
    const firstWord = Number(rawWord);
    if (Number.isInteger(firstWord) && firstWord >= 0) {
      await api.openReviewAtWord(jobId, firstWord).catch((e) => {
        ui.problemMessage = { heading: plain("Review did not open"), message: plainError(e) };
        render();
      });
      return;
    }
  }
  ui.selectedJobId = jobId;
  ui.selectedDetail = null;
  ui.copyFailedMessage = null;
  ui.panelRenamingJobId = null;
  ui.panelRenameDraft = "";
  ui.tab = "list";
  ui.sub = ["item"];
  render();
}
