import { create } from "zustand";

/**
 * Opens the "Provider rate limits" dialog (specs/rate-limits-and-reset.md) from the composer's
 * `/limits`. One dialog host in the window renders it.
 */
export interface ProviderRateLimitsTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

interface ProviderRateLimitsStoreState {
  target: ProviderRateLimitsTarget | null;
  open: (target: ProviderRateLimitsTarget) => void;
  close: () => void;
}

export const useProviderRateLimitsStore = create<ProviderRateLimitsStoreState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));
