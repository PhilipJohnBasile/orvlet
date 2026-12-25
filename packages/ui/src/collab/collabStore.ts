// This window's view of live session sharing (specs/collab.md). Main owns the session; this store
// only mirrors the last state Main sent, the conversation scope of the task this window shares
// (needed for its lease), which dialog is open, and how much of the feed the host has seen.
import { create } from "zustand";
import type { CollabState } from "@orvlet/shared";

export interface CollabTaskScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

interface CollabStoreState {
  state: CollabState | null;
  /** Set by this window before it starts sharing a task; the lease is taken with it. */
  scope: CollabTaskScope | null;
  /** The task the Share dialog is open for (from `/collab` or the sharing bar). */
  dialog: { scope: CollabTaskScope; title: string } | null;
  /** The feed id the host last saw in the dialog, per sharing session. */
  seenFeed: { sessionId: string; lastId: number } | null;
  /**
   * Whether the shared task's project memory is on, as the sharing window's lease last read it
   * (null: unknown or not available). Guests cannot ask the AI while it is on (row 1477).
   */
  taskMemoryOn: boolean | null;
  /** Bumped by the dialog's "Turn off memory for this task"; the sharing window sends the command. */
  memoryOffRequest: number;
  setState(state: CollabState): void;
  setTaskMemoryOn(on: boolean | null): void;
  requestMemoryOff(): void;
  setScope(scope: CollabTaskScope | null): void;
  openDialog(target: { scope: CollabTaskScope; title: string }): void;
  closeDialog(): void;
  markFeedSeen(sessionId: string, lastId: number): void;
}

export const useCollabStore = create<CollabStoreState>((set) => ({
  state: null,
  scope: null,
  dialog: null,
  seenFeed: null,
  taskMemoryOn: null,
  memoryOffRequest: 0,
  setState: (state) => set({ state }),
  setTaskMemoryOn: (taskMemoryOn) => set({ taskMemoryOn }),
  requestMemoryOff: () => set((current) => ({ memoryOffRequest: current.memoryOffRequest + 1 })),
  setScope: (scope) => set({ scope }),
  openDialog: (target) => set({ dialog: target }),
  closeDialog: () => set({ dialog: null }),
  markFeedSeen: (sessionId, lastId) => set({ seenFeed: { sessionId, lastId } }),
}));

/** Unseen entries that mention the host (row 1477). Pure. */
export function unseenCollabHostMentions(
  state: CollabState | null,
  seen: { sessionId: string; lastId: number } | null,
): number {
  const session = state?.session;
  if (!session) return 0;
  const lastSeen = seen?.sessionId === session.sessionId ? seen.lastId : 0;
  return session.feed.filter((entry) => entry.id > lastSeen && entry.mentions?.includes("host")).length;
}

/** Entries the host has not seen yet in the current session. Pure. */
export function unseenCollabFeedCount(
  state: CollabState | null,
  seen: { sessionId: string; lastId: number } | null,
): number {
  const session = state?.session;
  if (!session) return 0;
  const lastSeen = seen?.sessionId === session.sessionId ? seen.lastId : 0;
  return session.feed.filter((entry) => entry.id > lastSeen).length;
}
