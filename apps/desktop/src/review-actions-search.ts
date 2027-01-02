import { api } from "./api";
import {
  createLibrarySearchState,
  createSearchController,
  renderReviewSearchResultsHtml,
  searchCountText,
} from "./library-search";
import { selectJob, selectJobAtWord } from "./review-interviews";
import { render, reviewGated } from "./review-screen";
import { root, state, type ReviewState, ui } from "./review-state";
import { renderReviewListRowsHtml } from "./review-view";

function ensureSearch() {
  if (!ui.search) ui.search = createLibrarySearchState();
  return ui.search;
}

export function patchReviewSearch(): void {
  if (!state.snapshot) return;
  const search = ensureSearch();
  const input = root.querySelector<HTMLInputElement>("#rev-lib-search");
  const clearBtn = root.querySelector<HTMLButtonElement>('[data-action="rev-search-clear"]');
  const countEl = root.querySelector<HTMLElement>("#rev-lib-count");
  const resultsEl = root.querySelector<HTMLElement>("#rev-lib-results");
  if (input && input.value !== search.query) input.value = search.query;
  if (clearBtn) clearBtn.hidden = search.query.length === 0;
  if (countEl) countEl.textContent = searchCountText(search);
  if (resultsEl) {
    if (!search.query.trim()) {
      resultsEl.innerHTML = renderReviewListRowsHtml(state.snapshot, ui);
    } else if (search.error) {
      resultsEl.innerHTML = `<div class="empty-state search-empty"><b>Search did not finish</b>${search.error}</div>`;
    } else if (search.results) {
      resultsEl.innerHTML = renderReviewSearchResultsHtml(search.results, search.query);
    }
  }
}

export const reviewSearch = createSearchController({
  getState: ensureSearch,
  queryApi: (query, folderId) => api.searchRecordings(query, folderId, 50),
  patch: patchReviewSearch,
});

export function focusReviewSearch(): void {
  if (reviewGated()) return;
  if (ui.view !== "list") {
    ui.study = null;
    ui.view = "list";
    ui.menu = null;
    ui.aiOpen = false;
    ui.helpOpen = false;
    ui.deleteDialogOpen = false;
    render();
  }
  const input = root.querySelector<HTMLInputElement>("#rev-lib-search");
  if (input) {
    input.focus({ preventScroll: true });
    input.select();
  }
}

export function onRevSearchClear(): void {
  reviewSearch.clear();
  root.querySelector<HTMLInputElement>("#rev-lib-search")?.focus({ preventScroll: true });
}

export function onRevSearchScope(): void {
  const search = ensureSearch();
  search.scopeOnlyFolder = !search.scopeOnlyFolder;
  const btn = root.querySelector<HTMLButtonElement>('[data-action="rev-search-scope"]');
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
  void reviewSearch.runNow();
}

export async function onOpenSearchHit(_state: ReviewState, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.jobId;
  if (!jobId) return;
  const rawWord = el.dataset.firstWord;
  if (rawWord !== undefined) {
    const firstWord = Number(rawWord);
    if (Number.isInteger(firstWord) && firstWord >= 0) {
      await selectJobAtWord(jobId, firstWord);
      return;
    }
  }
  await selectJob(jobId);
}

export function reviewSearchKey(ev: KeyboardEvent, target: HTMLElement | null): boolean {
  if (ev.ctrlKey && ev.key.toLowerCase() === "k" && !ev.altKey && !ev.shiftKey) {
    ev.preventDefault();
    focusReviewSearch();
    return true;
  }
  if (target?.id !== "rev-lib-search") return false;
  if (ev.key === "Enter" && !ev.isComposing) {
    ev.preventDefault();
    void reviewSearch.runNow();
    return true;
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    if (ensureSearch().query) {
      reviewSearch.clear();
    } else {
      target.blur();
    }
    return true;
  }
  return false;
}
