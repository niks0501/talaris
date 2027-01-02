import { countJobsInFolder, MAX_FOLDER_NAME_CHARS, renderFolderModalFrame, type FolderModalState } from "./folders.ts";
import { icon } from "./icons.ts";
import { escapeHtml } from "./panel-common.ts";
import type { FolderDto, JobSummaryDto } from "./types.ts";

export function renderReviewFolderModal(modal: FolderModalState | null): string {
  if (!modal) return "";
  const disabled = modal.busy || !modal.draft.trim() ? " disabled" : "";
  return renderFolderModalFrame(modal, {
    inputId: "rev-folder-name-input",
    titleId: "rev-folder-title",
    backdropAttr: 'data-action="cancel-new-folder-backdrop"',
    cancelButton: '<button type="button" class="btn" data-action="cancel-new-folder">Cancel</button>',
    submitButton: `<button type="button" class="btn btn-primary" data-action="create-new-folder"${disabled}>Create folder</button>`,
  });
}

export function renderReviewFolderPlates(
  folders: readonly FolderDto[],
  jobs: readonly JobSummaryDto[],
): string {
  if (folders.length === 0) return "";
  const cards = folders
    .map((folder) => {
      const count = countJobsInFolder(jobs, folder.id);
      const label = `${count} recording${count === 1 ? "" : "s"}`;
      return `<button type="button" class="rev-folder-card" data-action="open-folder-view" data-folder-id="${escapeHtml(folder.id)}" title="${escapeHtml(folder.name)}">
        ${icon("folder")}
        <span class="rev-folder-meta">
          <span class="rev-folder-name">${escapeHtml(folder.name)}</span>
          <span class="rev-folder-count">${escapeHtml(label)}</span>
        </span>
        <span class="row-chevron">${icon("chevron-right")}</span>
      </button>`;
    })
    .join("");
  return `<div class="rev-folders" aria-label="Folders">${cards}</div>`;
}

export function renderReviewOpenFolderBar(
  folder: FolderDto,
  renamingFolderId: string | null | undefined,
  draft: string | undefined,
): string {
  const inner =
    renamingFolderId === folder.id
      ? `<div class="rev-folder-rename" role="group" aria-label="Rename folder">
          <input id="rev-folder-rename-input" type="text" maxlength="${MAX_FOLDER_NAME_CHARS}" value="${escapeHtml(draft ?? folder.name)}" aria-label="Folder name" />
          <button type="button" class="btn btn-sm btn-primary" data-action="folder-rename-save"${(draft ?? "").trim() ? "" : " disabled"}>Save</button>
          <button type="button" class="btn btn-sm btn-quiet" data-action="folder-rename-cancel">Cancel</button>
        </div>`
      : `<div class="rev-folder-title-wrap">
          <h2 class="rev-folder-title" title="${escapeHtml(folder.name)}">${escapeHtml(folder.name)}</h2>
          <button type="button" class="round round-sm" data-action="folder-rename-start" aria-label="Rename folder" title="Rename folder">${icon("pencil")}</button>
        </div>
        <button type="button" class="btn btn-sm btn-danger-ghost" data-action="delete-folder">${icon("trash-2")}<span>Delete folder</span></button>`;
  return `<div class="rev-folder-bar">
    <button type="button" class="btn btn-sm" data-action="close-folder-view">${icon("chevron-left")}<span>Back</span></button>
    ${inner}
  </div>`;
}
