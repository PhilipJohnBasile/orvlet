/**
 * The permission profile chosen for the new-task draft of each workspace
 * (specs/permission-profiles.md). Renderer memory only: the choice belongs to one draft and resets
 * once the task exists, so a new task never inherits a profile (or its Full access) from an earlier
 * draft. The runtime owns a created task's profile; this store only carries the draft choice until
 * the createSession command.
 *
 * `revision` changes with every change so the prewarmed draft session (created before the user
 * picks) is rebuilt with the chosen profile instead of being reused without it.
 */
import { create } from "zustand";
import type { PermissionProfileRequest } from "@orvlet/shared/permission-profiles";

export interface DraftPermissionProfileEntry {
  profileId: string;
  profileName: string;
  /** The user confirmed that the profile allows more than the project's settings. */
  allowWidening?: true;
}

interface DraftPermissionProfileState {
  byWorkspaceKey: Record<string, DraftPermissionProfileEntry>;
  revisionByWorkspaceKey: Record<string, number>;
  choose: (workspaceKey: string, entry: DraftPermissionProfileEntry) => void;
  reset: (workspaceKey: string) => void;
}

function bump(revisions: Record<string, number>, workspaceKey: string): Record<string, number> {
  return { ...revisions, [workspaceKey]: (revisions[workspaceKey] ?? 0) + 1 };
}

export const useDraftPermissionProfileStore = create<DraftPermissionProfileState>((set) => ({
  byWorkspaceKey: {},
  revisionByWorkspaceKey: {},
  choose: (workspaceKey, entry) =>
    set((state) => {
      const current = state.byWorkspaceKey[workspaceKey];
      if (
        current?.profileId === entry.profileId &&
        current.profileName === entry.profileName &&
        current.allowWidening === entry.allowWidening
      ) {
        return state;
      }
      return {
        byWorkspaceKey: { ...state.byWorkspaceKey, [workspaceKey]: entry },
        revisionByWorkspaceKey: bump(state.revisionByWorkspaceKey, workspaceKey),
      };
    }),
  reset: (workspaceKey) =>
    set((state) => {
      if (!state.byWorkspaceKey[workspaceKey]) return state;
      const byWorkspaceKey = { ...state.byWorkspaceKey };
      delete byWorkspaceKey[workspaceKey];
      return { byWorkspaceKey, revisionByWorkspaceKey: bump(state.revisionByWorkspaceKey, workspaceKey) };
    }),
}));

/** The permission profile request a createSession for this workspace's draft carries, if any. */
export function readDraftPermissionProfile(workspaceKey: string): PermissionProfileRequest | undefined {
  const entry = useDraftPermissionProfileStore.getState().byWorkspaceKey[workspaceKey];
  if (!entry) return undefined;
  return { id: entry.profileId, ...(entry.allowWidening ? { allowWidening: true as const } : {}) };
}
