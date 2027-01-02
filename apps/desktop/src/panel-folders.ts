import { renderFolderModalFrame, type FolderModalState } from "./folders.ts";

export function renderPanelFolderModal(modal: FolderModalState | null): string {
  if (!modal) return "";
  const disabled = modal.busy || !modal.draft.trim() ? " disabled" : "";
  return renderFolderModalFrame(modal, {
    inputId: "panel-folder-name-input",
    titleId: "panel-folder-title",
    backdropAttr: 'data-action="panel-folder-backdrop"',
    cancelButton: '<button type="button" class="btn" data-action="panel-folder-cancel">Cancel</button>',
    submitButton: `<button type="button" class="btn btn-primary" data-action="panel-folder-create"${disabled}>Create folder</button>`,
  });
}
