// This window's view of a project share (specs/project-share-members-row1478.md). Main owns the share;
// this store mirrors the last state Main sent, the project this window shares (its lease scope) and
// which dialog is open.
import { create } from "zustand";
import type { ProjectShareState } from "@orvlet/shared";

export interface ProjectShareScope {
  workspacePath: string;
  workspaceIdentity?: string;
  projectName: string;
  /** The task open in the window when the dialog opened (preselected). */
  activeTaskId?: string;
}

interface ProjectShareStore {
  state: ProjectShareState | null;
  /** The project this window shares (set before Start). */
  scope: ProjectShareScope | null;
  dialog: ProjectShareScope | null;
  setState(state: ProjectShareState): void;
  setScope(scope: ProjectShareScope | null): void;
  openDialog(scope: ProjectShareScope): void;
  closeDialog(): void;
}

export const useProjectShareStore = create<ProjectShareStore>((set) => ({
  state: null,
  scope: null,
  dialog: null,
  setState: (state) => set({ state }),
  setScope: (scope) => set({ scope }),
  openDialog: (dialog) => set({ dialog }),
  closeDialog: () => set({ dialog: null }),
}));

