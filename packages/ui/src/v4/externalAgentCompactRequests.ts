/**
 * Per-task "Compact agent context" action (specs/external-agents.md). The session pane that shows
 * an external-agent task owns the v4 dispatch and publishes the agent's title; the header's task
 * menu reads it here and asks the pane through a window event, so the menu needs no pane reference.
 */
import { create } from "zustand";

export interface ExternalAgentCompactTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

/**
 * Session ids are unique across workspaces, so the task id is the key: the header and the pane
 * must agree even when one of them holds a symlink-resolved workspace path and the other does not.
 */
export function compactTargetKey(target: ExternalAgentCompactTarget): string {
  return target.taskId;
}

interface ExternalAgentCompactStateStore {
  byTaskKey: Record<string, { agentTitle: string }>;
  attach: (target: ExternalAgentCompactTarget, state: { agentTitle: string }) => () => void;
}

export const useExternalAgentCompactStateStore = create<ExternalAgentCompactStateStore>((set) => {
  const owners = new Map<string, Set<symbol>>();
  return {
    byTaskKey: {},
    attach: (target, state) => {
      const key = compactTargetKey(target);
      const owner = Symbol("external-agent-compact-pane");
      const leases = owners.get(key) ?? new Set<symbol>();
      leases.add(owner);
      owners.set(key, leases);
      set((current) =>
        current.byTaskKey[key]?.agentTitle === state.agentTitle
          ? current
          : { byTaskKey: { ...current.byTaskKey, [key]: { agentTitle: state.agentTitle } } },
      );
      return () => {
        if (!leases.delete(owner) || leases.size > 0) return;
        owners.delete(key);
        set((current) => {
          const byTaskKey = { ...current.byTaskKey };
          delete byTaskKey[key];
          return { byTaskKey };
        });
      };
    },
  };
});

const COMPACT_EVENT = "orvlet:external-agent-compact";
const RESTART_EVENT = "orvlet:external-agent-restart";

/** Returns false when no pane handled the request (the task is not open). */
export function requestCompactExternalAgent(target: ExternalAgentCompactTarget): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(COMPACT_EVENT, { detail: target, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Returns false when no pane handled the restart request (the task is not open). */
export function requestRestartExternalAgent(target: ExternalAgentCompactTarget): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(RESTART_EVENT, { detail: target, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function addTargetEventListener(
  eventName: string,
  target: ExternalAgentCompactTarget,
  listener: () => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<ExternalAgentCompactTarget> | null;
    if (
      !detail ||
      typeof detail.taskId !== "string" ||
      typeof detail.workspacePath !== "string" ||
      (detail.workspaceIdentity !== undefined && typeof detail.workspaceIdentity !== "string") ||
      detail.taskId !== target.taskId
    )
      return;
    // One pane answers; split panes showing the same task do not dispatch twice.
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener();
  };
  window.addEventListener(eventName, handler);
  return () => window.removeEventListener(eventName, handler);
}

export function addExternalAgentCompactListener(
  target: ExternalAgentCompactTarget,
  listener: () => void,
): () => void {
  return addTargetEventListener(COMPACT_EVENT, target, listener);
}

export function addExternalAgentRestartListener(
  target: ExternalAgentCompactTarget,
  listener: () => void,
): () => void {
  return addTargetEventListener(RESTART_EVENT, target, listener);
}
