/**
 * The main-agent profile chosen for the new-task draft of each workspace (specs/agent-profiles.md).
 * Renderer memory only: the choice belongs to one draft and resets once the task exists. The
 * runtime is the owner of a created task's profile; this store only carries the draft choice
 * until the createSession command.
 *
 * A draft without an explicit choice uses the default agent from Settings → Agent behavior
 * (`defaultEntry`, Default or Orchestrator). An explicit choice, Default included, is kept until
 * the task is created; reset returns the draft to the default agent.
 *
 * `revision` changes with every effective change so the prewarmed draft session (created before the
 * user picks) is rebuilt with the chosen profile instead of being reused without it.
 */
import { create } from "zustand";
import { DEFAULT_MAIN_AGENT_PROFILE_ID } from "@orvlet/shared/agent-profiles";

export interface DraftAgentProfileEntry {
  profileId: string;
  profileName: string;
}

interface DraftAgentProfileState {
  byWorkspaceKey: Record<string, DraftAgentProfileEntry>;
  /** The default agent for drafts without a choice; null means Default. */
  defaultEntry: DraftAgentProfileEntry | null;
  /** Monotonic per workspace key; bumped by every change. */
  revisionByWorkspaceKey: Record<string, number>;
  /** Bumped when the default agent changes (it affects every draft without a choice). */
  defaultRevision: number;
  choose: (workspaceKey: string, entry: DraftAgentProfileEntry) => void;
  reset: (workspaceKey: string) => void;
  setDefault: (entry: DraftAgentProfileEntry | null) => void;
}

function bump(revisions: Record<string, number>, workspaceKey: string): Record<string, number> {
  return { ...revisions, [workspaceKey]: (revisions[workspaceKey] ?? 0) + 1 };
}

export const useDraftAgentProfileStore = create<DraftAgentProfileState>((set) => ({
  byWorkspaceKey: {},
  defaultEntry: null,
  revisionByWorkspaceKey: {},
  defaultRevision: 0,
  choose: (workspaceKey, entry) =>
    set((state) => {
      const current = state.byWorkspaceKey[workspaceKey];
      if (current?.profileId === entry.profileId && current.profileName === entry.profileName) {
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
  setDefault: (entry) =>
    set((state) => {
      const normalized = entry && entry.profileId !== DEFAULT_MAIN_AGENT_PROFILE_ID ? entry : null;
      if (
        state.defaultEntry?.profileId === normalized?.profileId &&
        state.defaultEntry?.profileName === normalized?.profileName
      ) {
        return state;
      }
      return { defaultEntry: normalized, defaultRevision: state.defaultRevision + 1 };
    }),
}));

/** The effective draft entry: the explicit choice, else the default agent, else undefined (Default). */
export function selectDraftAgentProfile(
  state: Pick<DraftAgentProfileState, "byWorkspaceKey" | "defaultEntry">,
  workspaceKey: string,
): DraftAgentProfileEntry | undefined {
  return state.byWorkspaceKey[workspaceKey] ?? state.defaultEntry ?? undefined;
}

/** The profile id a createSession for this workspace's draft carries, or undefined for Default. */
export function readDraftAgentProfileId(workspaceKey: string): string | undefined {
  const entry = selectDraftAgentProfile(useDraftAgentProfileStore.getState(), workspaceKey);
  return entry && entry.profileId !== DEFAULT_MAIN_AGENT_PROFILE_ID ? entry.profileId : undefined;
}
