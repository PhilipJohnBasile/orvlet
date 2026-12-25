// Which machine a new-task draft will run on (rows 3025 and 3065, specs/peer-environments.md, "Placement"). Main keeps the
// stable per-draft choice; this store carries it from the composer chip to the send path. Only drafts without a task are
// ever placed: an existing thread never moves.
import { useSyncExternalStore } from "react";

export interface PeerDraftMachine {
  /** "local" for this Mac. */
  environmentId: string;
  name: string;
  source: "auto" | "manual";
}

interface DraftEntry {
  machine: PeerDraftMachine | null;
  /** Auto-balance is on with two or more machines but nothing was chosen: the person must choose. */
  mustChoose: boolean;
}

const entries = new Map<string, DraftEntry>();
const listeners = new Set<() => void>();

/** At most 128 characters for Main: a short stable hash of the workspace identity. */
export function peerDraftKey(workspaceKey: string): string {
  let hash = 2166136261;
  for (let index = 0; index < workspaceKey.length; index += 1) hash = Math.imul(hash ^ workspaceKey.charCodeAt(index), 16777619) >>> 0;
  return `draft:${hash.toString(36)}`;
}

export function setPeerDraftEntry(key: string, entry: DraftEntry | null): void {
  const current = entries.get(key);
  if (entry === null ? current === undefined : current && current.machine?.environmentId === entry.machine?.environmentId && current.machine?.source === entry.machine?.source && current.mustChoose === entry.mustChoose) return;
  if (entry === null) entries.delete(key);
  else entries.set(key, entry);
  for (const listener of listeners) listener();
}

export function getPeerDraftEntry(key: string): DraftEntry | undefined {
  return entries.get(key);
}

export function usePeerDraftEntry(key: string): DraftEntry | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => entries.get(key),
    () => undefined,
  );
}

// Row 3065: choosing a branch or worktree keeps the draft on the machine it was placed on. Creating a worktree for a
// draft opens the worktree as its own project with its own composer; that composer continues the originating draft's
// placement (same draft id, so Main returns the same stable choice) instead of placing a new draft.
const draftIds = new Map<string, string>();
const carriedDraftIds = new Map<string, string>();

/** Records the placement draft id used by the composer for `key` (set when the chip mounts). */
export function registerPeerDraftId(key: string, draftId: string): void {
  draftIds.set(key, draftId);
}

/** The worktree opened from a draft inherits that draft's placement. A draft with no placement carries nothing. */
export function carryPeerDraft(fromWorkspaceKey: string, toWorkspaceKey: string): boolean {
  const draftId = draftIds.get(peerDraftKey(fromWorkspaceKey));
  if (!draftId) return false;
  carriedDraftIds.set(peerDraftKey(toWorkspaceKey), draftId);
  return true;
}

/** One-shot: the draft id carried to `key`, if any. */
export function takeCarriedPeerDraftId(key: string): string | undefined {
  const draftId = carriedDraftIds.get(key);
  carriedDraftIds.delete(key);
  return draftId;
}
