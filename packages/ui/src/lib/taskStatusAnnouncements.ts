/**
 * Announces task state changes to screen readers (specs/keyboard-navigation.md, "Screen readers"):
 * approval requests, questions, and finished / stopped / failed runs, for every task in the live
 * sessions indexes of this window. Streaming output itself is never announced.
 */
import type { SessionPhase, SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import type { AnnouncementPoliteness } from "@/lib/liveAnnouncer.js";

export interface TaskStatusIndexSnapshot {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string;
  sessions: readonly Pick<SessionSummary, "sessionId" | "title" | "phase" | "pendingInteraction">[];
}

/** The plan-approval tool: its permission request is announced as a plan ready for review. */
export const PLAN_APPROVAL_TOOL_NAME = "ExitPlanMode";

interface TrackedTask {
  phase: SessionPhase;
  interactionId: string | null;
}

/** Tracked state per index key, then per session id. */
export type TaskStatusMemory = Map<string, Map<string, TrackedTask>>;

export type TaskStatusAnnouncement =
  | { kind: "approval"; title: string; toolName?: string }
  | { kind: "question"; title: string }
  | { kind: "working" | "plan"; title: string }
  | { kind: "finished" | "stopped" | "failed"; title: string };

export function taskStatusIndexKey(index: TaskStatusIndexSnapshot): string {
  // Remote and local indexes never merge because their paths match (AGENTS.md).
  return `${index.endpointKey ?? ""}\u0000${index.workspaceIdentity?.trim() || index.workspacePath}`;
}

function isActivePhase(phase: SessionPhase | undefined): boolean {
  return phase === "running" || phase === "prewarming";
}

/**
 * Compares the current indexes with the remembered state and returns what to announce. The first
 * snapshot of an index is recorded silently: a reconnect or a window load is not news. Mutates
 * `memory` to the current state.
 */
export function collectTaskStatusAnnouncements(
  memory: TaskStatusMemory,
  indexes: readonly TaskStatusIndexSnapshot[],
): TaskStatusAnnouncement[] {
  const announcements: TaskStatusAnnouncement[] = [];
  const seenIndexes = new Set<string>();
  for (const index of indexes) {
    const key = taskStatusIndexKey(index);
    seenIndexes.add(key);
    const previous = memory.get(key);
    const next = new Map<string, TrackedTask>();
    for (const session of index.sessions) {
      const pending = session.pendingInteraction;
      const tracked: TrackedTask = {
        phase: session.phase,
        interactionId: pending?.interactionId ?? null,
      };
      next.set(session.sessionId, tracked);
      if (!previous) continue;
      const before = previous.get(session.sessionId);
      const title = session.title.trim();
      // A run start is news (row 1652); prewarming alone is not a start.
      if (before && before.phase !== "running" && session.phase === "running") {
        announcements.push({ kind: "working", title });
      }
      if (pending && pending.interactionId !== before?.interactionId) {
        // The agent delivers plan approval as a question interaction; older agents as a permission.
        announcements.push(
          pending.toolName === PLAN_APPROVAL_TOOL_NAME
            ? { kind: "plan", title }
            : pending.kind === "permission"
              ? { kind: "approval", title, ...(pending.toolName ? { toolName: pending.toolName } : {}) }
              : { kind: "question", title },
        );
      }
      if (before && isActivePhase(before.phase) && !isActivePhase(session.phase)) {
        if (session.phase === "completedSuccess") announcements.push({ kind: "finished", title });
        else if (session.phase === "completedInterrupted") {
          announcements.push({ kind: "stopped", title });
        } else if (session.phase === "error") announcements.push({ kind: "failed", title });
      }
    }
    memory.set(key, next);
  }
  for (const key of memory.keys()) {
    if (!seenIndexes.has(key)) memory.delete(key);
  }
  return announcements;
}

type Format = (descriptor: { id: string }, values?: Record<string, string | number>) => string;

export function formatTaskStatusAnnouncement(
  announcement: TaskStatusAnnouncement,
  format: Format,
  describeRequest: (toolName: string | undefined) => string,
): { message: string; politeness: AnnouncementPoliteness } {
  const task = announcement.title || format({ id: "taskList.untitled" });
  switch (announcement.kind) {
    case "approval":
      return {
        message: format(
          { id: "a11y.announce.approval" },
          { task, request: describeRequest(announcement.toolName) },
        ),
        politeness: "assertive",
      };
    case "question":
      return { message: format({ id: "a11y.announce.question" }, { task }), politeness: "polite" };
    case "working":
      return { message: format({ id: "a11y.announce.working" }, { task }), politeness: "polite" };
    case "plan":
      return { message: format({ id: "a11y.announce.plan" }, { task }), politeness: "assertive" };
    case "finished":
      return { message: format({ id: "a11y.announce.finished" }, { task }), politeness: "polite" };
    case "stopped":
      return { message: format({ id: "a11y.announce.stopped" }, { task }), politeness: "polite" };
    case "failed":
      return { message: format({ id: "a11y.announce.failed" }, { task }), politeness: "assertive" };
  }
}
