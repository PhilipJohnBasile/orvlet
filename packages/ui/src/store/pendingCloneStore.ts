// Background clones in this window (row 3037, specs/repository-clone-and-discovery.md "Background clone"):
// the clone the Local Host runs, the first prompt the person wrote while it runs, and how that prompt is
// delivered. Renderer-local view state only; the clone job itself lives in the Local Host.
import { create } from "zustand";
import type { ClonePhase } from "@orvlet/shared";

export type PendingCloneState = "running" | "succeeded" | "failed" | "cancelled";
/** idle: no prompt; holding: a prompt waits for the checkout and setup; sending/sent/failed: delivery. */
export type PendingCloneDelivery = "idle" | "holding" | "sending" | "sent" | "failed";

export interface PendingClone {
  /** Stable for the whole entry, also across retries (the Host's cloneId changes on a retry). */
  entryId: string;
  cloneId: string | null;
  url: string;
  destination: string;
  name: string;
  allowHttpsFallback: boolean;
  state: PendingCloneState;
  phase: ClonePhase;
  percent: number | null;
  error: string | null;
  fellBackToHttps: boolean;
  /** True once the project has been opened in this window. */
  opened: boolean;
  heldPrompt: string;
  delivery: PendingCloneDelivery;
  deliveryError: string | null;
  /** The task the held prompt started. */
  taskId: string | null;
}

interface PendingCloneStore {
  entries: PendingClone[];
  activeEntryId: string | null;
  /** Bumped by every request to show a clone's view, so choosing the same row twice still navigates. */
  focusVersion: number;
  add(entry: PendingClone): void;
  patch(entryId: string, patch: Partial<PendingClone>): void;
  show(entryId: string): void;
  clearActive(): void;
  remove(entryId: string): void;
}

export const usePendingCloneStore = create<PendingCloneStore>((set) => ({
  entries: [],
  activeEntryId: null,
  focusVersion: 0,
  add: (entry) => set((state) => ({ entries: [...state.entries, entry] })),
  patch: (entryId, patch) => set((state) => ({ entries: state.entries.map((entry) => (entry.entryId === entryId ? { ...entry, ...patch } : entry)) })),
  show: (entryId) => set((state) => ({ activeEntryId: entryId, focusVersion: state.focusVersion + 1 })),
  clearActive: () => set({ activeEntryId: null }),
  remove: (entryId) => set((state) => ({ entries: state.entries.filter((entry) => entry.entryId !== entryId), activeEntryId: state.activeEntryId === entryId ? null : state.activeEntryId })),
}));

export const isCloneFinished = (entry: PendingClone): boolean => entry.state !== "running";
