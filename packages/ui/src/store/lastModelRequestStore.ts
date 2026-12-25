import { create } from "zustand";

/**
 * Opens the "Last model request" dialog (specs/request-inspector.md) from the task menus and the
 * composer's `/request`. One dialog host in the window renders the open request.
 */
export interface LastModelRequestTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  title?: string | null;
}

interface LastModelRequestStoreState {
  target: LastModelRequestTarget | null;
  open: (target: LastModelRequestTarget) => void;
  close: () => void;
}

export const useLastModelRequestStore = create<LastModelRequestStoreState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));
