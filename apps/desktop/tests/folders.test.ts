import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createAskState } from "../src/ask-ai.ts";
import {
  countJobsInFolder,
  filterJobsByFolder,
  renderFolderModal,
  renderFolderSelect,
  validateClientFolderName,
} from "../src/folders.ts";
import { renderPanelHtml } from "../src/panel-view.ts";
import { renderReviewHtml, type ReviewUiState } from "../src/review-view.ts";
import { createInitialThemeTableUiState } from "../src/theme-table-view.ts";
import type { FolderDto, JobSummaryDto } from "../src/types.ts";
import { makeSnapshot, makeUi } from "./panel-fixtures.ts";

const FOLDERS: FolderDto[] = [
  { id: "fld-1700000000000-1", name: "Clinic interviews", created_unix_ms: 1 },
  {
    id: "fld-1700000000000-2",
    name: "Biology 101 — Long semester lectures",
    created_unix_ms: 2,
  },
];

function makeJob(overrides: Partial<JobSummaryDto> = {}): JobSummaryDto {
  return {
    ...makeSnapshot().jobs[0]!,
    ...overrides,
  };
}

function makeReviewListUi(overrides: Partial<ReviewUiState> = {}): ReviewUiState {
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
    ...overrides,
  };
}

test("folder name validation rejects empty, overlong, control chars, and case-insensitive duplicates", () => {
  assert.equal(validateClientFolderName("", FOLDERS), "Enter a folder name.");
  assert.equal(validateClientFolderName("   ", FOLDERS), "Enter a folder name.");
  assert.equal(validateClientFolderName("a".repeat(61), FOLDERS), "Use 60 characters or fewer.");
  assert.equal(validateClientFolderName("a".repeat(60), FOLDERS), null);
  assert.equal(validateClientFolderName("Bad\nName", FOLDERS), "Leave out control characters.");
  assert.equal(
    validateClientFolderName("  clinic INTERVIEWS ", FOLDERS),
    "A folder with that name already exists.",
  );
  assert.equal(validateClientFolderName("Field notes", FOLDERS), null);
});

test("folder filter and count helpers handle all, unassigned, and specific folder IDs", () => {
  const jobs = [
    makeJob({ job_id: "job-1", folder_id: FOLDERS[0]!.id }),
    makeJob({ job_id: "job-2", folder_id: FOLDERS[0]!.id }),
    makeJob({ job_id: "job-3", folder_id: FOLDERS[1]!.id }),
    makeJob({ job_id: "job-4" }),
  ];
  assert.equal(countJobsInFolder(jobs, FOLDERS[0]!.id), 2);
  assert.equal(countJobsInFolder(jobs, FOLDERS[1]!.id), 1);
  assert.deepEqual(
    filterJobsByFolder(jobs, "all").map((j) => j.job_id),
    ["job-1", "job-2", "job-3", "job-4"],
  );
  assert.deepEqual(
    filterJobsByFolder(jobs, "none").map((j) => j.job_id),
    ["job-4"],
  );
  assert.deepEqual(
    filterJobsByFolder(jobs, FOLDERS[1]!.id).map((j) => j.job_id),
    ["job-3"],
  );
});

test("Review hides folder plates until one folder exists and drills in with Back, Rename, Delete, and Remove", () => {
  const jobs = [
    makeJob({ job_id: "job-1", display_name: "Clinic morning", folder_id: FOLDERS[0]!.id }),
    makeJob({ job_id: "job-2", display_name: "Biology week 4", folder_id: FOLDERS[1]!.id }),
  ];
  const withoutFolders = renderReviewHtml(makeSnapshot({ jobs }), makeReviewListUi());
  assert.doesNotMatch(withoutFolders, /rev-folders/);
  assert.doesNotMatch(withoutFolders, /data-field="rev-row-folder"/);
  assert.match(withoutFolders, /data-action="open-new-folder"/);

  const withFolders = renderReviewHtml(
    makeSnapshot({ jobs, folders: FOLDERS }),
    makeReviewListUi(),
  );
  assert.match(withFolders, /class="rev-folders"/);
  assert.match(withFolders, /title="Biology 101 — Long semester lectures"/);
  assert.match(withFolders, /class="folder-dd folder-dd-row"/);
  assert.match(withFolders, /class="icon folder-dd-chev"/);

  const inside = renderReviewHtml(
    makeSnapshot({ jobs, folders: FOLDERS }),
    makeReviewListUi({ openFolderId: FOLDERS[0]!.id }),
  );
  assert.match(inside, /data-action="close-folder-view"/);
  assert.match(inside, /data-action="folder-rename-start"/);
  assert.match(inside, /data-action="delete-folder"/);
  assert.match(inside, /data-action="remove-job-from-folder"/);
  assert.match(inside, /Clinic morning/);
  assert.doesNotMatch(inside, /Biology week 4/);

  const renaming = renderReviewHtml(
    makeSnapshot({ jobs, folders: FOLDERS }),
    makeReviewListUi({
      openFolderId: FOLDERS[0]!.id,
      renamingFolderId: FOLDERS[0]!.id,
      folderRenameDraft: "Rural clinic",
    }),
  );
  assert.match(renaming, /id="rev-folder-rename-input"/);
  assert.match(renaming, /value="Rural clinic"/);
});

test("New folder modal uses focused thick-glass dialog semantics, inline error, and draft gating", () => {
  const empty = renderFolderModal(
    { draft: "", error: "A folder with that name already exists." },
    {
      inputId: "rev-folder-name-input",
      titleId: "rev-folder-title",
      cancelAction: "cancel-new-folder",
      submitAction: "create-new-folder",
      backdropAction: "cancel-new-folder-backdrop",
    },
  );
  assert.match(empty, /class="modal-backdrop folder-modal-backdrop"/);
  assert.match(empty, /class="glass thick modal-card folder-modal-card"/);
  assert.match(empty, /role="dialog" aria-modal="true" aria-labelledby="rev-folder-title"/);
  assert.match(empty, /role="alert">A folder with that name already exists\./);
  assert.match(empty, /data-action="create-new-folder" disabled/);

  const ready = renderFolderModal(
    { draft: "Field notes", error: null },
    {
      inputId: "panel-folder-name-input",
      titleId: "panel-folder-title",
      cancelAction: "panel-folder-cancel",
      submitAction: "panel-folder-create",
      backdropAction: "panel-folder-backdrop",
    },
  );
  assert.doesNotMatch(ready, /data-action="panel-folder-create" disabled/);
  assert.match(ready, /maxlength="60"/);
});

test("Panel Recordings shows compact folder filter and item sheet assignment once folders exist", () => {
  const jobs = [
    makeJob({ job_id: "job-1", display_name: "Clinic morning", folder_id: FOLDERS[0]!.id }),
    makeJob({ job_id: "job-2", display_name: "Biology week 4", folder_id: FOLDERS[1]!.id }),
  ];
  const empty = renderPanelHtml(makeSnapshot({ jobs }), makeUi({ tab: "list" }));
  assert.match(empty, /data-action="panel-new-folder"/);
  assert.doesNotMatch(empty, /panel-folder-filter/);

  const filtered = renderPanelHtml(
    makeSnapshot({ jobs, folders: FOLDERS }),
    makeUi({ tab: "list", folderFilter: FOLDERS[0]!.id }),
  );
  assert.match(filtered, /id="panel-folder-filter"/);
  assert.match(filtered, /Clinic morning/);
  assert.doesNotMatch(filtered, /Biology week 4/);

  const item = renderPanelHtml(
    makeSnapshot({ jobs, folders: FOLDERS }),
    makeUi({ tab: "list", sub: ["item"], selectedJobId: "job-1" }),
  );
  assert.match(item, /id="panel-item-folder"/);
  assert.match(item, /title="Clinic interviews"/);
});

test("folder dropdown styles keep symmetric 12 px outer padding, fixed row width, and reduced-transparency fallback", () => {
  const css = readFileSync(new URL("../src/styles/folders.css", import.meta.url), "utf8");
  assert.match(css, /\.folder-dd-row\s*\{[^}]*width:\s*164px;[^}]*flex:\s*none;/s);
  assert.match(css, /\.folder-select\s*\{[^}]*padding:\s*0 32px 0 12px;/s);
  assert.match(css, /\.folder-select\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.folder-select option\s*\{[^}]*background:\s*var\(--canvas\);[^}]*color:\s*var\(--text\);/s);
  assert.match(css, /\.folder-dd-chev\s*\{[^}]*right:\s*12px;[^}]*width:\s*14px;/s);
  assert.match(css, /backdrop-filter:\s*blur\(var\(--blur-control\)\)/);
  assert.match(css, /prefers-reduced-transparency:\s*reduce/);
  assert.match(css, /\.solid \.modal-backdrop\.folder-modal-backdrop/);

  const dropdownHtml = renderFolderSelect(FOLDERS, FOLDERS[1]!.id, {
    field: "test",
    ariaLabel: "Folder",
    inRow: true,
  });
  assert.match(dropdownHtml, /title="Biology 101 — Long semester lectures"/);
});
