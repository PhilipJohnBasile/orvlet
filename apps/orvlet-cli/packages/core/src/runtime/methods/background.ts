import { traceContextToLogContext, type TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeBackgroundStopOptions, RuntimeBackgroundStopResult } from "./background-stop-types.js";
import { hasRunningBackgroundRuntimeTask } from "../../runtime-task/registry.js";

// Stop type definitions are centralized in background-stop-types.ts (to share with each branch module); re-exported here
// Keep existing import paths unchanged.
export type {
  RuntimeBackgroundStopOptions,
  RuntimeBackgroundStopResult,
} from "./background-stop-types.js";

/**
 * Session synchronization authority in the persistent pool.
 *
 * The protocol-level activeAbortController only covers the foreground turn. Background Bash/Agent/Workflow
 * are removed from the foreground turn but still need the runtime to receive terminals and wake notifications. Recycling decisions must read the
 * runtime task registry directly and cannot be inferred from the protocol or UI state.
 */
export function hasRunningBackgroundTasks(this: AgentRuntimeInternal): boolean {
  return hasRunningBackgroundRuntimeTask(this.runtimeTaskRegistry);
}

export async function cancelRunningRuntimeBackgroundTasks(
  this: AgentRuntimeInternal,
  input: { reason: "subagent_cancelled"; traceContext?: TraceContext },
): Promise<void> {
  if (this.config.taskType !== "subagent_child") return;
  const traceContext = input.traceContext ?? this.rootTraceContext;
  const tasks = Object.values(this.runtimeTaskRegistry.all()).filter(
    (task) =>
      task.type === "local_bash" &&
      task.isBackgrounded === true &&
      task.status === "running",
  );

  for (const task of tasks) {
    this.logger?.info?.("Cancelling subagent background task during runtime cleanup", {
      ...traceContextToLogContext(traceContext),
      event: "runtime.background_task.cleanup_cancel",
      module: "core.runtime",
      reason: input.reason,
      taskId: task.taskId,
    });
    await this.stopBackgroundTask(task.taskId, {
      traceContext,
    });
  }
}

export { cancelBackgroundTask } from "./background-stop-target.js";
export { stopBackgroundTask } from "./background-stop-target.js";
export { buildBackgroundTaskPayload } from "./background-task-projection.js";
