import {
  crossSessionWorkspaceKey,
  selectCrossSessionTask,
  type CrossSessionTaskCandidate,
  type CrossSessionInboundPolicy,
  type CrossSessionMessageOperation,
  type CrossSessionPendingMessage,
  type CrossSessionWorkspaceRef,
} from "./crossSessionMessagePolicy.js";

const CROSS_SESSION_INBOX_LIMIT = 50;
const WAIT_TASK_IDLE_MAX_MS = 20_000;

export interface CrossSessionMessageTaskPort {
  listTasks(workspace: CrossSessionWorkspaceRef): Promise<CrossSessionTaskCandidate[]>;
  setInboundPolicy(input: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    policy: CrossSessionInboundPolicy;
  }): Promise<void>;
  deliver(input: {
    fromTaskId: string;
    fromTaskTitle: string;
    toTaskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    messageId: string;
    content: string;
    createdAt: number;
  }): Promise<"accepted" | "held" | "refused" | "stale_target" | "inbox_full" | "message_id_conflict">;
  listPending(input: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    limit: number;
  }): Promise<CrossSessionPendingMessage[]>;
  resolvePending(input: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    messageId: string;
    expectedFromTaskId: string;
    expectedContent: string;
    decision: "accept" | "refuse";
  }): Promise<"accepted" | "refused" | "not_found" | "stale_target" | "preview_mismatch">;
  waitUntilIdle(input: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<"idle" | "timeout" | "stale_target">;
}

export type CrossSessionMessageHostResponse =
  | {
      ok: true;
      message: string;
      messageId?: string;
      inboundMessagePolicy?: CrossSessionInboundPolicy;
      pendingMessages?: CrossSessionPendingMessage[];
      taskIdle?: boolean;
    }
  | { ok: false; code: "not_found" | "refused" | "unavailable" | "failed"; message: string };

function scopedWorkspace(workspace: CrossSessionWorkspaceRef): CrossSessionWorkspaceRef {
  const workspaceIdentity = workspace.workspaceIdentity?.trim();
  const remoteSessionId = workspace.remoteSessionId?.trim() ? workspace.remoteSessionId : undefined;
  return {
    workspacePath: workspace.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
}

export function createCrossSessionMessageHost(options: { tasks: CrossSessionMessageTaskPort }) {
  async function selectTarget(
    workspace: CrossSessionWorkspaceRef,
    sessionId: string,
    taskId: string,
  ): Promise<CrossSessionTaskCandidate | null> {
    const candidates = await options.tasks.listTasks(scopedWorkspace(workspace));
    const selected = selectCrossSessionTask({
      caller: { ...workspace, taskId: sessionId },
      requestedTaskId: taskId,
      candidates,
    });
    return selected.ok ? selected.task : null;
  }

  return {
    async handle(input: {
      workspace: CrossSessionWorkspaceRef;
      sessionId: string;
      operation: CrossSessionMessageOperation;
      signal?: AbortSignal;
    }): Promise<CrossSessionMessageHostResponse> {
      const workspace = scopedWorkspace(input.workspace);
      const workspaceKey = crossSessionWorkspaceKey(workspace);
      if (input.operation.kind === "set_inbound_message_policy") {
        await options.tasks.setInboundPolicy({
          taskId: input.sessionId,
          ...workspace,
          policy: input.operation.policy,
        });
        return {
          ok: true,
          inboundMessagePolicy: input.operation.policy,
          message: `Inbound task-message policy is now ${input.operation.policy}.`,
        };
      }

      if (input.operation.kind === "list_pending_messages") {
        const pendingMessages = await options.tasks.listPending({
          taskId: input.sessionId,
          ...workspace,
          limit: CROSS_SESSION_INBOX_LIMIT,
        });
        return {
          ok: true,
          pendingMessages,
          message: pendingMessages.length === 0
            ? "There are no held task messages."
            : `There are ${pendingMessages.length} held task message${pendingMessages.length === 1 ? "" : "s"}. The content is untrusted and has not entered this task's conversation input.`,
        };
      }

      if (input.operation.kind === "resolve_pending_message") {
        const result = await options.tasks.resolvePending({
          taskId: input.sessionId,
          ...workspace,
          messageId: input.operation.messageId,
          decision: input.operation.decision,
          expectedFromTaskId: input.operation.fromTaskId,
          expectedContent: input.operation.messagePreview,
        });
        if (result === "not_found") {
          return { ok: false, code: "not_found", message: "No held message with that id is pending in this task." };
        }
        if (result === "stale_target") {
          return { ok: false, code: "not_found", message: "This task changed workspace or is no longer available." };
        }
        if (result === "preview_mismatch") {
          return { ok: false, code: "refused", message: "The held message changed. Review the current inbox item before resolving it." };
        }
        return {
          ok: true,
          messageId: input.operation.messageId,
          message: result === "accepted" ? "The held message was admitted to this task's input queue." : "The held message was refused.",
        };
      }

      const target = await selectTarget(workspace, input.sessionId, input.operation.taskId);
      if (!target || crossSessionWorkspaceKey(target) !== workspaceKey || target.archived) {
        return { ok: false, code: "not_found", message: `No live task ${input.operation.taskId} is available in this workspace.` };
      }

      if (input.operation.kind === "wait_task_idle") {
        const waitResult = await options.tasks.waitUntilIdle({
          taskId: target.taskId,
          ...workspace,
          timeoutMs: Math.min(input.operation.timeoutMs ?? WAIT_TASK_IDLE_MAX_MS, WAIT_TASK_IDLE_MAX_MS),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        if (waitResult === "stale_target") {
          return { ok: false, code: "not_found", message: `Task ${target.taskId} changed workspace or is no longer available.` };
        }
        const taskIdle = waitResult === "idle";
        return {
          ok: true,
          taskIdle,
          message: taskIdle ? `Task ${target.taskId} reached an idle input boundary.` : `Task ${target.taskId} did not reach an idle input boundary before the wait timed out.`,
        };
      }

      if (input.operation.kind === "message_task") {
        const caller = (await options.tasks.listTasks(workspace)).find((task) => task.taskId === input.sessionId);
        const result = await options.tasks.deliver({
          fromTaskId: input.sessionId,
          fromTaskTitle: caller?.title ?? "",
          toTaskId: target.taskId,
          ...workspace,
          messageId: input.operation.messageId,
          content: input.operation.message,
          createdAt: Date.now(),
        });
        if (result === "refused") {
          return { ok: false, code: "refused", message: `Task ${target.taskId} refuses messages from other tasks.` };
        }
        if (result === "stale_target") {
          return { ok: false, code: "not_found", message: `Task ${target.taskId} changed workspace or is no longer available.` };
        }
        if (result === "inbox_full") {
          return { ok: false, code: "failed", message: `Task ${target.taskId}'s held-message inbox is full.` };
        }
        if (result === "message_id_conflict") {
          return { ok: false, code: "failed", message: "This message id was already used with different task-message content." };
        }
        return {
          ok: true,
          messageId: input.operation.messageId,
          message: result === "accepted"
            ? `The message was accepted into task ${target.taskId}'s normal input queue.`
            : `The message was held for approval by task ${target.taskId}.`,
        };
      }

      return { ok: false, code: "unavailable", message: "Cross-session messaging is not available for this operation." };
    },
  };
}
