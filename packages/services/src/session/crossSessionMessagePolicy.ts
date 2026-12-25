/** Independent task message admission rules (specs/cross-session-messaging-v153-row-1378.md). */

export type CrossSessionInboundPolicy = "accept" | "hold" | "refuse";

export interface CrossSessionPendingMessage {
  messageId: string;
  fromTaskId: string;
  fromTaskTitle?: string;
  content: string;
  createdAt: number;
}

export type CrossSessionMessageOperation =
  | { kind: "message_task"; taskId: string; messageId: string; message: string }
  | { kind: "set_inbound_message_policy"; policy: CrossSessionInboundPolicy }
  | { kind: "list_pending_messages" }
  | {
      kind: "resolve_pending_message";
      messageId: string;
      fromTaskId: string;
      messagePreview: string;
      decision: "accept" | "refuse";
    }
  | { kind: "wait_task_idle"; taskId: string; timeoutMs?: number };

export interface CrossSessionWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Used to route to the attached remote owner; it is not a workspace identity. */
  remoteSessionId?: string;
}

export interface CrossSessionTaskCandidate extends CrossSessionWorkspaceRef {
  taskId: string;
  title?: string;
  archived: boolean;
}

export type CrossSessionTaskSelection =
  | { ok: true; task: CrossSessionTaskCandidate }
  | { ok: false; code: "not_found" | "same_task" | "archived" };

/** Match local or remote workspace ownership using the repository's identity contract. */
export function crossSessionWorkspaceKey(workspace: CrossSessionWorkspaceRef): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

/**
 * Re-resolve an explicit task id against the caller's current workspace task index. Parent/child
 * relationships are intentionally irrelevant: this operation is for independent tasks in the
 * same workspace. A stale or foreign id has the same response so task existence is not disclosed.
 */
export function selectCrossSessionTask(input: {
  caller: CrossSessionWorkspaceRef & { taskId: string };
  requestedTaskId: string;
  candidates: readonly CrossSessionTaskCandidate[];
}): CrossSessionTaskSelection {
  if (input.requestedTaskId === input.caller.taskId) return { ok: false, code: "same_task" };

  const currentWorkspaceKey = crossSessionWorkspaceKey(input.caller);
  const task = input.candidates.find(
    (candidate) =>
      candidate.taskId === input.requestedTaskId &&
      crossSessionWorkspaceKey(candidate) === currentWorkspaceKey,
  );
  if (!task) return { ok: false, code: "not_found" };
  if (task.archived) return { ok: false, code: "archived" };
  return { ok: true, task };
}

/** Missing, damaged or future policy values fail closed to review. */
export function resolveCrossSessionInboundPolicy(value: unknown): CrossSessionInboundPolicy {
  return value === "accept" || value === "refuse" || value === "hold" ? value : "hold";
}

export function decideCrossSessionMessage(policy: unknown): "admit" | "hold" | "refuse" {
  const resolved = resolveCrossSessionInboundPolicy(policy);
  return resolved === "accept" ? "admit" : resolved;
}
