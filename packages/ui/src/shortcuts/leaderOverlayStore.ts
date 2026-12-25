// The leader key's hint overlay state (specs/keyboard-navigation.md, "Leader key"): window-local,
// never saved. The window keydown dispatcher stays out of the way while it is open.
import { create } from "zustand";

export interface LeaderOverlayState {
  open: boolean;
  /** The leader key that opened it (a binding string). */
  leaderKey: string | null;
  /** "No command on Z." after an unbound key. */
  notice: string | null;
  show(leaderKey: string): void;
  setNotice(notice: string | null): void;
  close(): void;
}

export const useLeaderOverlayStore = create<LeaderOverlayState>((set) => ({
  open: false,
  leaderKey: null,
  notice: null,
  show: (leaderKey) => set({ open: true, leaderKey, notice: null }),
  setNotice: (notice) => set({ notice }),
  close: () => set({ open: false, leaderKey: null, notice: null }),
}));

export function isLeaderOverlayOpen(): boolean {
  return useLeaderOverlayStore.getState().open;
}
