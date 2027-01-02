import { icon } from "./icons.ts";
import { escapeHtml } from "./panel-common.ts";
import type { FolderDto, JobSummaryDto } from "./types.ts";

export const MAX_FOLDER_NAME_CHARS = 60;

export interface FolderModalState {
  draft: string;
  error: string | null;
  busy?: boolean;
  focus?: boolean;
  returnFocusAction?: string | null;
}

export interface FolderModalIds {
  inputId: string;
  titleId: string;
  cancelAction: string;
  submitAction: string;
  backdropAction: string;
}

export function folderNameById(
  folders: readonly FolderDto[] | null | undefined,
  folderId: string | null | undefined,
): string | null {
  if (!folderId || !folders) return null;
  return folders.find((f) => f.id === folderId)?.name ?? null;
}

export function countJobsInFolder(jobs: readonly JobSummaryDto[], folderId: string): number {
  let count = 0;
  for (const job of jobs) {
    if (job.folder_id === folderId) count += 1;
  }
  return count;
}

export function filterJobsByFolder(jobs: readonly JobSummaryDto[], filter: string): JobSummaryDto[] {
  if (!filter || filter === "all") return [...jobs];
  if (filter === "none") return jobs.filter((job) => !job.folder_id);
  return jobs.filter((job) => job.folder_id === filter);
}

export function validateClientFolderName(name: string, folders: readonly FolderDto[]): string | null {
  const trimmed = name.trim();
  const len = [...trimmed].length;
  if (len === 0) return "Enter a folder name.";
  if (len > MAX_FOLDER_NAME_CHARS) return "Use 60 characters or fewer.";
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return "Leave out control characters.";
  }
  const folded = trimmed.toLowerCase();
  if (folders.some((f) => f.name.trim().toLowerCase() === folded)) {
    return "A folder with that name already exists.";
  }
  return null;
}

export interface FolderSelectOptions {
  id?: string;
  field?: string;
  jobId?: string;
  ariaLabel: string;
  inRow?: boolean;
  includeAll?: boolean;
  noneLabel?: string;
}

export function renderFolderSelect(
  folders: readonly FolderDto[],
  currentValue: string | null | undefined,
  options: FolderSelectOptions,
): string {
  const noneLabel = options.noneLabel ?? "No folder";
  const current = currentValue ?? (options.includeAll ? "all" : "");
  const currentLabel =
    current === "all"
      ? "All recordings"
      : current === "" || current === "none"
        ? noneLabel
        : (folderNameById(folders, current) ?? noneLabel);
  const allOption = options.includeAll
    ? `<option value="all"${current === "all" ? " selected" : ""}>All recordings</option>`
    : "";
  const noneValue = options.includeAll ? "none" : "";
  const noneSelected = current === noneValue || (!options.includeAll && !current);
  const items = folders
    .map(
      (folder) =>
        `<option value="${escapeHtml(folder.id)}"${current === folder.id ? " selected" : ""}>${escapeHtml(folder.name)}</option>`,
    )
    .join("");
  const chevron = icon("chevron-down").replace('class="icon"', 'class="icon folder-dd-chev"');
  const attrs = [
    options.id ? `id="${escapeHtml(options.id)}"` : "",
    options.field ? `data-field="${escapeHtml(options.field)}"` : "",
    options.jobId ? `${"data-job-id"}="${escapeHtml(options.jobId)}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<span class="folder-dd${options.inRow ? " folder-dd-row" : ""}"><select class="folder-select" ${attrs} title="${escapeHtml(currentLabel)}" aria-label="${escapeHtml(options.ariaLabel)}">${allOption}<option value="${noneValue}"${noneSelected ? " selected" : ""}>${escapeHtml(noneLabel)}</option>${items}</select>${chevron}</span>`;
}

export interface FolderModalFrameOptions {
  inputId: string;
  titleId: string;
  backdropAttr: string;
  cancelButton: string;
  submitButton: string;
}

export function renderFolderModalFrame(
  modal: FolderModalState,
  options: FolderModalFrameOptions,
): string {
  const errorHtml = modal.error
    ? `<p class="folder-modal-error" role="alert">${escapeHtml(modal.error)}</p>`
    : "";
  return `<div class="modal-backdrop folder-modal-backdrop" role="presentation" ${options.backdropAttr}>
    <div class="glass thick modal-card folder-modal-card" role="dialog" aria-modal="true" aria-labelledby="${escapeHtml(options.titleId)}">
      <div class="folder-modal-icon" aria-hidden="true">${icon("folder")}</div>
      <h2 id="${escapeHtml(options.titleId)}">New folder</h2>
      <p>Group related recordings without moving their files.</p>
      <input id="${escapeHtml(options.inputId)}" class="folder-modal-input" type="text" maxlength="${MAX_FOLDER_NAME_CHARS}" placeholder="Folder name" value="${escapeHtml(modal.draft)}" aria-label="Folder name" autocomplete="off" />
      ${errorHtml}
      <div class="modal-actions">
        ${options.cancelButton}
        ${options.submitButton}
      </div>
    </div>
  </div>`;
}

export function renderFolderModal(modal: FolderModalState | null, ids: FolderModalIds): string {
  if (!modal) return "";
  const disabled = modal.busy || !modal.draft.trim() ? " disabled" : "";
  return renderFolderModalFrame(modal, {
    inputId: ids.inputId,
    titleId: ids.titleId,
    backdropAttr: `data-action="${escapeHtml(ids.backdropAction)}"`,
    cancelButton: `<button type="button" class="btn" data-action="${escapeHtml(ids.cancelAction)}">Cancel</button>`,
    submitButton: `<button type="button" class="btn btn-primary" data-action="${escapeHtml(ids.submitAction)}"${disabled}>Create folder</button>`,
  });
}

export function trapModalFocus(container: HTMLElement, event: KeyboardEvent): boolean {
  if (event.key !== "Tab") return false;
  const focusable = [
    ...container.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ),
  ];
  if (focusable.length === 0) return false;
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey) {
    if (!active || active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
      return true;
    }
    return false;
  }
  if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

export function syncInertBackground(root: HTMLElement, modalOpen: boolean, modalClass = "folder-modal-backdrop"): void {
  for (const child of root.children) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.classList.contains(modalClass)) {
      child.inert = false;
    } else if (modalOpen) {
      child.inert = true;
    } else if (child.inert) {
      child.inert = false;
    }
  }
}
