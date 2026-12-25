// The task view `get_task` (specs/mcp-server-mode.md) and `orvlet rpc` (specs/script-rpc.md) return:
// status, what the task waits for, and its result (the last assistant message) once settled.
import type { McpBridgeTaskDetail } from "@orvlet/shared/mcp-bridge";

const SETTLED = new Set(["failed", "stopped", "done"]);

function lastAssistantText(task: McpBridgeTaskDetail): string | undefined {
  for (let index = task.items.length - 1; index >= 0; index -= 1) {
    const item = task.items[index];
    if (item?.kind === "assistant" && item.text.trim()) return item.text;
  }
  return undefined;
}

/** The get_task view: status, what it waits for, and the result once settled. */
export function describeTask(task: McpBridgeTaskDetail): Record<string, unknown> {
  const pending = task.pending
    ? task.pending.kind === "approval"
      ? {
          kind: "approval",
          title: task.pending.title,
          ...(task.pending.subject ? { subject: task.pending.subject } : {}),
          answer: "The user approves or denies this in Orvlet.",
        }
      : { kind: "question", prompt: task.pending.prompt, answer: "The user answers this in Orvlet." }
    : null;
  const result = SETTLED.has(task.status) ? lastAssistantText(task) : undefined;
  return {
    task_id: task.taskId,
    title: task.title,
    status: task.status,
    pending,
    ...(task.pendingContents ? { pending_requests: task.pendingContents } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(task.output !== undefined ? { output: task.output } : {}),
    ...(task.latestRunFailureReason ? { latest_run_failure_reason: task.latestRunFailureReason } : {}),
  };
}

