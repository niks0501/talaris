import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activeSearchFolderId,
  createLibrarySearchState,
  syncSearchScopeFolder,
} from "../src/library-search.ts";
import { renderPanelHtml } from "../src/panel-view.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import { createAskState } from "../src/ask-ai.ts";
import { createInitialThemeTableUiState } from "../src/theme-table-view.ts";
import { makeSnapshot, makeUi } from "./panel-fixtures.ts";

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

test("syncSearchScopeFolder defaults scope on folder entry, preserves toggle on rename, and clears on exit", () => {
  const search = createLibrarySearchState();
  assert.equal(activeSearchFolderId(search), null);

  syncSearchScopeFolder(search, { id: "fld-1", name: "Clinic interviews" });
  assert.equal(search.scopeFolderId, "fld-1");
  assert.equal(search.scopeFolderName, "Clinic interviews");
  assert.equal(search.scopeOnlyFolder, true);
  assert.equal(activeSearchFolderId(search), "fld-1");

  search.scopeOnlyFolder = false;
  syncSearchScopeFolder(search, { id: "fld-1", name: "Field visits" });
  assert.equal(search.scopeFolderName, "Field visits");
  assert.equal(search.scopeOnlyFolder, false);
  assert.equal(activeSearchFolderId(search), null);

  syncSearchScopeFolder(search, { id: "fld-2", name: "Biology 101" });
  assert.equal(search.scopeFolderId, "fld-2");
  assert.equal(search.scopeOnlyFolder, true);
  assert.equal(activeSearchFolderId(search), "fld-2");

  syncSearchScopeFolder(search, null);
  assert.equal(search.scopeFolderId, null);
  assert.equal(search.scopeFolderName, null);
  assert.equal(search.scopeOnlyFolder, false);
  assert.equal(activeSearchFolderId(search), null);
});

test("Review and Panel render folder scope toggle when scoped to an active folder", () => {
  const snap = makeSnapshot({
    folders: [{ id: "fld-1", name: "Clinic interviews", created_unix_ms: 1000 }],
  });
  snap.jobs[0]!.folder_id = "fld-1";

  const revSearch = createLibrarySearchState();
  syncSearchScopeFolder(revSearch, { id: "fld-1", name: "Clinic interviews" });
  const revHtml = renderReviewHtml(
    snap,
    makeReviewUi({ openFolderId: "fld-1", search: revSearch }),
  );
  assert.match(revHtml, /data-action="rev-search-scope"/);
  assert.match(revHtml, /aria-pressed="true"/);
  assert.match(revHtml, />Clinic interviews</);

  const panelSearch = createLibrarySearchState();
  syncSearchScopeFolder(panelSearch, { id: "fld-1", name: "Clinic interviews" });
  const panelHtml = renderPanelHtml(
    snap,
    makeUi({ tab: "list", folderFilter: "fld-1", search: panelSearch }),
  );
  assert.match(panelHtml, /data-action="panel-search-scope"/);
  assert.match(panelHtml, /aria-pressed="true"/);
  assert.match(panelHtml, />Clinic interviews</);
});
