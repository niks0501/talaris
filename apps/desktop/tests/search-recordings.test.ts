import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";
import {
  SEARCH_DEBOUNCE_MS,
  activeSearchFolderId,
  createLibrarySearchState,
  createSearchController,
  foldSearchText,
  highlightSnippetHtml,
  renderSearchBarHtml,
  searchCountText,
} from "../src/library-search.ts";
import { renderPanelHtml } from "../src/panel-view.ts";
import { createPracticeDetail, TIP_IDS } from "../src/practice.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import { createAskState } from "../src/ask-ai.ts";
import { createInitialThemeTableUiState } from "../src/theme-table-view.ts";
import type { SearchResultsDto } from "../src/search-types.ts";
import { makeSnapshot, makeUi } from "./panel-fixtures.ts";
import { desktopPage } from "./rendered-page.ts";

function makeReviewUi(overrides: Partial<ReviewUiState> = {}): ReviewUiState {
  return {
    view: "list",
    selectedJobId: null,
    detail: null,
    selectedTurnIndex: null,
    fixingBoundary: false,
    isListening: false,
    activePlayMs: 0,
    activeTurnIndex: null,
    showMarkedOnly: false,
    aiOpen: false,
    ask: createAskState(),
    copyRefusal: null,
    menu: null,
    menuStyle: "",
    deleteDialogOpen: false,
    toast: null,
    errorMessage: null,
    themeTable: createInitialThemeTableUiState(1280),
    search: createLibrarySearchState(),
    ...overrides,
  };
}

test("library search folds diacritics, escapes HTML, and formats counts", () => {
  assert.equal(foldSearchText("Café Niño José"), "cafe nino jose");
  const highlighted = highlightSnippetHtml("<b>Café</b> budget note", ["cafe", "budget"]);
  assert.doesNotMatch(highlighted, /<b>/);
  assert.match(highlighted, /&lt;b&gt;Café&lt;\/b&gt;/);
  assert.match(highlighted, /<mark class="search-mark">budget<\/mark>/);

  const s = createLibrarySearchState();
  assert.equal(searchCountText(s), "");
  s.query = "clinic";
  s.busy = true;
  assert.equal(searchCountText(s), "Searching");
  s.busy = false;
  s.results = { total: 0, hits: [] };
  assert.equal(searchCountText(s), "No matches");
  s.results = { total: 1, hits: [] };
  assert.equal(searchCountText(s), "1 match");
  s.results = { total: 3, hits: [] };
  assert.equal(searchCountText(s), "3 matches");

  s.scopeFolderId = "fld-1";
  s.scopeFolderName = "Clinic";
  assert.equal(activeSearchFolderId(s), null);
  s.scopeOnlyFolder = true;
  assert.equal(activeSearchFolderId(s), "fld-1");
});

test("search bar hides on empty library and shows scope toggle only with a folder", () => {
  const emptySnap = makeSnapshot({ jobs: [] });
  assert.doesNotMatch(renderReviewHtml(emptySnap, makeReviewUi()), /id="rev-lib-search"/);
  assert.doesNotMatch(renderPanelHtml(emptySnap, makeUi({ tab: "list", search: createLibrarySearchState() })), /id="panel-lib-search"/);

  const snap = makeSnapshot();
  assert.match(renderReviewHtml(snap, makeReviewUi()), /id="rev-lib-search"/);
  assert.match(renderReviewHtml(snap, makeReviewUi()), /aria-live="polite"/);
  assert.match(renderPanelHtml(snap, makeUi({ tab: "list", search: createLibrarySearchState() })), /id="panel-lib-search"/);

  const s = createLibrarySearchState();
  assert.doesNotMatch(
    renderSearchBarHtml({ inputId: "x", countId: "c", clearAttr: 'data-action="rev-search-clear"', scopeAttr: 'data-action="rev-search-scope"', search: s, placeholder: "Search" }),
    /data-action="rev-search-scope"/,
  );
  s.scopeFolderId = "fld-1";
  s.scopeFolderName = "Clinic";
  assert.match(
    renderSearchBarHtml({ inputId: "x", countId: "c", clearAttr: 'data-action="rev-search-clear"', scopeAttr: 'data-action="rev-search-scope"', search: s, placeholder: "Search" }),
    /data-action="rev-search-scope"/,
  );
});

test("search controller debounces 120ms and drops stale out-of-order responses", async () => {
  const state = createLibrarySearchState();
  const resolvers: Array<{ query: string; resolve: (r: SearchResultsDto) => void }> = [];
  const calls: string[] = [];
  let patches = 0;

  const ctrl = createSearchController({
    getState: () => state,
    queryApi: (query) => {
      calls.push(query);
      return new Promise<SearchResultsDto>((resolve) => {
        resolvers.push({ query, resolve });
      });
    },
    patch: () => {
      patches += 1;
    },
  });

  ctrl.schedule("c");
  ctrl.schedule("cl");
  ctrl.schedule("cli");
  assert.deepEqual(calls, []);
  await new Promise((r) => setTimeout(r, SEARCH_DEBOUNCE_MS + 40));
  assert.deepEqual(calls, ["cli"]);

  state.query = "budget";
  const second = ctrl.runNow();
  assert.deepEqual(calls, ["cli", "budget"]);

  resolvers[1]!.resolve({ total: 2, hits: [] });
  await second;
  assert.equal(state.results?.total, 2);

  resolvers[0]!.resolve({ total: 99, hits: [] });
  await Promise.resolve();
  assert.equal(state.results?.total, 2);
  assert.ok(patches >= 3);

  ctrl.clear();
  assert.equal(state.query, "");
  assert.equal(state.results, null);
});

test("Review Ctrl+K and Panel search keep input mounted, drop stale responses, stay ephemeral, and open hits without playing", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const base = server.resolvedUrls!.local[0];
  const page = await desktopPage(t);
  const snapshot = makeSnapshot();
  snapshot.settings.tips_seen = Object.values(TIP_IDS);
  const detail = createPracticeDetail();
  detail.job_id = snapshot.jobs[0]!.job_id;
  const hitWord = detail.turns[2]!.first_word;
  const hitMs = detail.turns[2]!.start_ms;

  await page.addInitScript(({ snapshot, detail, hitWord, hitMs }) => {
    const calls: string[] = [];
    const callbacks: ((event: unknown) => void)[] = [];
    const listeners = new Map<string, number>();
    const pendingSlow: Array<() => void> = [];
    Object.assign(window, {
      calls,
      releaseSlow: () => {
        for (const resolve of pendingSlow.splice(0)) resolve();
      },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback(handler: (event: unknown) => void) {
          return callbacks.push(handler) - 1;
        },
        async invoke(name: string, args: { handler?: number; event?: string; query?: string; jobId?: string }) {
          if (name === "plugin:event|listen") {
            listeners.set(args.event!, args.handler!);
            return args.handler;
          }
          calls.push(name);
          if (name === "get_snapshot") return structuredClone(snapshot);
          if (name === "get_job_detail") return structuredClone(detail);
          if (name === "list_models" || name === "list_input_devices" || name === "suggest_labels") return [];
          if (name === "search_recordings") {
            const q = args.query ?? "";
            const isStaleTest = q === "slow";
            if (isStaleTest) {
              await new Promise<void>((resolve) => {
                pendingSlow.push(resolve);
              });
            }
            return {
              total: 1,
              hits: [
                {
                  job_id: detail.job_id,
                  interview_id: snapshot.jobs[0]!.interview_id,
                  display_name: snapshot.jobs[0]!.display_name,
                  folder_id: null,
                  folder_name: null,
                  score: isStaleTest ? 0.1 : 5.0,
                  snippet: isStaleTest ? "STALE_RESULT" : "we met at the library today",
                  snippet_terms: ["library"],
                  matched_field: "transcript",
                  first_word: hitWord,
                  start_ms: hitMs,
                  duration_ms: detail.duration_ms,
                },
              ],
            };
          }
          return null;
        },
      },
    });
  }, { snapshot, detail, hitWord, hitMs });

  await page.goto(`${base}review.html`);
  await page.locator("#rev-lib-search").waitFor();
  await page.keyboard.press("Control+k");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "rev-lib-search");

  await page.evaluate(() => {
    (window as unknown as { keptInput: Element | null }).keptInput = document.getElementById("rev-lib-search");
  });
  await page.locator("#rev-lib-search").fill("slow");
  await page.locator("#rev-lib-search").press("Enter");
  await page.waitForFunction(() => (window as unknown as { calls: string[] }).calls.includes("search_recordings"));
  await page.locator("#rev-lib-search").fill("library");
  await page.locator("#rev-lib-search").press("Enter");
  await page.locator("#rev-lib-results .search-hit").waitFor();
  await page.evaluate(() => (window as unknown as { releaseSlow(): void }).releaseSlow());
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.match(await page.locator("#rev-lib-results").innerText(), /library/);
  assert.doesNotMatch(await page.locator("#rev-lib-results").innerText(), /STALE_RESULT/);
  assert.equal(await page.locator("#rev-lib-count").innerText(), "1 match");
  assert.equal(
    await page.evaluate(() => (window as unknown as { keptInput: Element | null }).keptInput === document.getElementById("rev-lib-search")),
    true,
    "Review search input must never remount during patching",
  );
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);

  await page.locator("#rev-lib-search").press("Escape");
  assert.equal(await page.locator("#rev-lib-search").inputValue(), "");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "rev-lib-search");

  await page.locator("#rev-lib-search").fill("library");
  await page.locator("#rev-lib-search").press("Enter");
  await page.locator("#rev-lib-results .search-hit").click();
  await page.locator(".rev-turn").first().waitFor();
  const forbidden = await page.evaluate(() =>
    (window as unknown as { calls: string[] }).calls.filter((name) =>
      ["play_passage", "await_passage", "check_passage", "add_highlight"].includes(name),
    ),
  );
  assert.deepEqual(forbidden, []);

  await page.goto(base);
  await page.locator('[data-tab="list"]').click();
  await page.locator("#panel-lib-search").waitFor();
  await page.evaluate(() => {
    (window as unknown as { keptPanelInput: Element | null }).keptPanelInput = document.getElementById("panel-lib-search");
  });
  await page.locator("#panel-lib-search").fill("library");
  await page.locator("#panel-lib-results .search-hit-compact").waitFor();
  assert.equal(await page.locator("#panel-lib-count").innerText(), "1 match");
  assert.equal(
    await page.evaluate(() => (window as unknown as { keptPanelInput: Element | null }).keptPanelInput === document.getElementById("panel-lib-search")),
    true,
    "Panel search input must never remount during patching",
  );
});
