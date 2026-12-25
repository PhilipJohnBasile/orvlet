// Activity log grouping for orchestration actions (row 3216, specs/activity-log.md).
// Consecutive app-control calls fold into one expandable row whose summary counts what the agent did:
// orchestration commands, messages to N threads and threads it created. A call that failed or was
// stopped is reported separately and never counted as an action that happened.

const ORCHESTRATION_TOOLS = new Set([
  "app_list_tasks",
  "app_open_task",
  "app_create_task",
  "app_update_task",
  "app_start_task",
  "app_delegate_task",
  "app_list_worker_models",
  "app_list_workers",
  "app_start_worker",
  "app_read_worker",
  "app_message_worker",
  "app_stop_worker",
  "app_record_worker_gate",
  "app_complete_worker",
  "app_archive_worker",
  "app_message_task",
  "app_set_inbound_message_policy",
  "app_list_pending_messages",
  "app_resolve_pending_message",
  "app_wait_task_idle",
  "app_interrupt_task",
  "app_search_tasks",
  "app_set_task_config",
]);

const CREATE_TOOLS = new Set(["app_create_task", "app_start_task", "app_delegate_task", "app_start_worker"]);
const MESSAGE_TOOLS = new Set(["app_message_task", "app_message_worker"]);

export interface OrchestrationCallFact {
  toolName: string;
  status: string;
  input?: unknown;
}

export interface OrchestrationGroupSummary {
  /** Calls that happened (not failed, not stopped). */
  commands: number;
  /** Message calls that happened. */
  messages: number;
  /** Distinct threads those messages addressed; 0 when no call named one. */
  messageThreads: number;
  /** Threads, workers and delegated tasks created or started. */
  threadsCreated: number;
  failed: number;
  stopped: number;
}

/** Whether a tool call belongs in the orchestrator group. */
export function isOrchestrationToolName(toolName: string | undefined): boolean {
  return toolName !== undefined && ORCHESTRATION_TOOLS.has(toolName);
}

function targetThread(input: unknown): string | undefined {
  const record = typeof input === "string" ? safeJson(input) : input;
  if (!record || typeof record !== "object") return undefined;
  const source = record as Record<string, unknown>;
  for (const key of ["taskId", "task_id", "targetTaskId", "target_task_id", "threadId", "thread_id", "workerId", "worker_id"]) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Pure summary of a run of orchestration calls. Failed and stopped calls are counted but never as commands. */
export function summarizeOrchestrationCalls(calls: readonly OrchestrationCallFact[]): OrchestrationGroupSummary {
  let commands = 0;
  let messages = 0;
  let threadsCreated = 0;
  let failed = 0;
  let stopped = 0;
  const addressed = new Set<string>();
  for (const call of calls) {
    const isFailed = call.status === "error" || call.status === "failed";
    const isStopped = call.status === "cancelled" || call.status === "stopped";
    if (isFailed) {
      failed += 1;
      continue;
    }
    if (isStopped) {
      stopped += 1;
      continue;
    }
    commands += 1;
    if (MESSAGE_TOOLS.has(call.toolName)) {
      messages += 1;
      const thread = targetThread(call.input);
      if (thread) addressed.add(thread);
    }
    if (CREATE_TOOLS.has(call.toolName)) threadsCreated += 1;
  }
  return { commands, messages, messageThreads: addressed.size, threadsCreated, failed, stopped };
}

/** Whether the next row continues the same orchestration group. */
export function continuesOrchestrationGroup(previous: OrchestrationCallFact | undefined, next: OrchestrationCallFact): boolean {
  return previous !== undefined && isOrchestrationToolName(previous.toolName) && isOrchestrationToolName(next.toolName);
}
