/**
 * The external agent chosen for the new-task draft of each workspace (specs/external-agents.md).
 * Renderer memory only: the choice belongs to one draft and resets to Orvlet once the task exists.
 * The agent runtime owns a created task's binding; this store only carries the draft choice until
 * the createSession command.
 */
import { create } from "zustand";

export interface DraftExternalAgentChoice {
  agentId: string;
  title: string;
  useWorktree: boolean;
  /** Row 3101: the task created from this draft resumes this native session of the agent. */
  nativeSessionId?: string;
}

interface DraftExternalAgentState {
  byWorkspaceKey: Record<string, DraftExternalAgentChoice>;
  /** Bumped by every change so the prewarmed Orvlet draft session is rebuilt or dropped. */
  revisionByWorkspaceKey: Record<string, number>;
  choose: (workspaceKey: string, choice: DraftExternalAgentChoice | null) => void;
}

export const useDraftExternalAgentStore = create<DraftExternalAgentState>((set) => ({
  byWorkspaceKey: {},
  revisionByWorkspaceKey: {},
  choose: (workspaceKey, choice) =>
    set((state) => {
      const current = state.byWorkspaceKey[workspaceKey];
      if (
        (choice === null && !current) ||
        (choice &&
          current?.agentId === choice.agentId &&
          current.useWorktree === choice.useWorktree &&
          current.title === choice.title &&
          current.nativeSessionId === choice.nativeSessionId)
      ) {
        return state;
      }
      const byWorkspaceKey = { ...state.byWorkspaceKey };
      if (choice) byWorkspaceKey[workspaceKey] = choice;
      else delete byWorkspaceKey[workspaceKey];
      return {
        byWorkspaceKey,
        revisionByWorkspaceKey: {
          ...state.revisionByWorkspaceKey,
          [workspaceKey]: (state.revisionByWorkspaceKey[workspaceKey] ?? 0) + 1,
        },
      };
    }),
}));

/** The external agent a createSession for this workspace's draft carries, or undefined for Orvlet. */
export function readDraftExternalAgent(workspaceKey: string): DraftExternalAgentChoice | undefined {
  return useDraftExternalAgentStore.getState().byWorkspaceKey[workspaceKey];
}
