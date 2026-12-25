import {
  SessionEventType,
  type BackgroundTaskCancelResult,
  type BackgroundTaskInfoStatus,
  type TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { stopDynamicWorkflowBackgroundTask } from "./background-stop-dynamic-workflow.js";
import type {
  RuntimeBackgroundStopOptions,
  RuntimeBackgroundStopResult,
  RuntimeBackgroundStopTarget,
  TypedRuntimeBackgroundStopTarget,
} from "./background-stop-types.js";
import { isTerminalRuntimeTask } from "../../runtime-task/registry.js";
import { mcpBackgroundCallsFor } from "../../tool/mcp-background-calls.js";
import {
  backgroundInfoFromRuntimeTask,
  commandFromRuntimeTask,
  runtimeTaskTypeFromBackgroundInfo,
  isTerminalBackgroundTaskInfoStatus,
  toBackgroundTaskInfoStatus,
} from "./background-task-projection.js";

export async function cancelBackgroundTask(
  this: AgentRuntimeInternal,
  taskId: string,
  options: { traceContext?: TraceContext } = {},
): Promise<BackgroundTaskCancelResult> {
  // cancelBackgroundTask only switches the GUI back panel (v4 cancelBackgroundWork): this is the user's doing.
  const result = await this.stopBackgroundTask(taskId, {
    initiator: "user",
    traceContext: options.traceContext,
  });
  if (!result.ok) {
    return {
      cancelled: false,
      reason: result.reason,
      status: toBackgroundTaskInfoStatus(result.status) ?? "lost",
      taskId,
    };
  }
  const projection = await this.rebuildProjection();
  const status = toBackgroundTaskInfoStatus(result.status) ?? "lost";
  return {
    cancelled: status === "cancelled",
    reason: result.alreadyTerminal ? "background_task_not_running" : undefined,
    snapshot: projection.backgroundTasks.find((task) => task.taskId === taskId),
    status,
    taskId,
  };
}

export async function stopBackgroundTask(
  this: AgentRuntimeInternal,
  taskId: string,
  options: RuntimeBackgroundStopOptions,
): Promise<RuntimeBackgroundStopResult> {
  const traceContext = options.traceContext ?? this.rootTraceContext;
  const target = await resolveBackgroundStopTarget.call(this, taskId);
  if (!target) {
    return {
      ok: false,
      reason: "background_task_not_found",
      taskId,
    };
  }
  if (!isTypedBackgroundStopTarget(target)) {
    return unsupportedBackgroundStopResult(target);
  }

  if (isTerminalBackgroundStopTarget(target)) {
    if (options.strict) {
      return {
        ok: false,
        reason: "background_task_not_running",
        status: target.currentStatus,
        taskId,
        type: target.taskType,
      };
    }
    return {
      alreadyTerminal: true,
      command: commandFromRuntimeTask(target.registryTask, target.existing),
      ok: true,
      status: target.currentStatus ?? "lost",
      taskId,
      type: target.taskType,
    };
  }

  // Who asked for the stop is kept on the task: a stop by the user does not wake the parent with its completion.
  if (options.initiator !== undefined && target.registryTask !== undefined) {
    const stopInitiator = options.initiator;
    this.runtimeTaskRegistry.update(target.taskId, (current) =>
      isTerminalRuntimeTask(current) ? current : { ...current, stopInitiator },
    );
  }

  if (target.taskType === "local_agent") {
    return stopLocalAgentBackgroundTask.call(this, target);
  }

  if (target.taskType === "local_bash") {
    return stopLocalBashBackgroundTask.call(this, target, traceContext);
  }

  if (target.taskType === "local_mcp") {
    return stopMcpBackgroundCall.call(this, target);
  }

  if (target.taskType === "local_dynamic_workflow") {
    return stopDynamicWorkflowBackgroundTask.call(
      this,
      target,
      unsupportedBackgroundStopResult,
      options.initiator,
    );
  }

  return unsupportedBackgroundStopResult(target);
}

async function resolveBackgroundStopTarget(
  this: AgentRuntimeInternal,
  taskId: string,
): Promise<RuntimeBackgroundStopTarget | undefined> {
  const registryTask = this.runtimeTaskRegistry.get(taskId);
  const projection = await this.rebuildProjection();
  const existing =
    projection.backgroundTasks.find((task) => task.taskId === taskId) ??
    (registryTask ? backgroundInfoFromRuntimeTask(registryTask) : undefined);
  if (!registryTask && !existing) {
    return undefined;
  }

  const taskType = registryTask?.type ?? runtimeTaskTypeFromBackgroundInfo(existing);
  return {
    currentStatus: registryTask?.status ?? existing?.status,
    existing,
    registryTask,
    taskId,
    taskType,
  };
}

function isTerminalBackgroundStopTarget(target: RuntimeBackgroundStopTarget): boolean {
  return (
    (target.registryTask ? isTerminalRuntimeTask(target.registryTask) : false) ||
    isTerminalBackgroundTaskInfoStatus(target.existing?.status)
  );
}

function isTypedBackgroundStopTarget(
  target: RuntimeBackgroundStopTarget,
): target is TypedRuntimeBackgroundStopTarget {
  return target.taskType !== undefined;
}

function unsupportedBackgroundStopResult(
  target: RuntimeBackgroundStopTarget,
): RuntimeBackgroundStopResult {
  return {
    ok: false,
    reason: "background_task_cancel_not_supported",
    status: target.currentStatus,
    taskId: target.taskId,
    ...(target.taskType ? { type: target.taskType } : {}),
  };
}

async function stopLocalAgentBackgroundTask(
  this: AgentRuntimeInternal,
  target: TypedRuntimeBackgroundStopTarget,
): Promise<RuntimeBackgroundStopResult> {
  if (!this.subagentPort?.stopTask) {
    return unsupportedBackgroundStopResult(target);
  }
  const snapshot = await this.subagentPort.stopTask(target.taskId);
  if (!snapshot) {
    return {
      ok: false,
      reason: "background_task_not_found",
      status: "lost",
      taskId: target.taskId,
      ...(target.taskType ? { type: target.taskType } : {}),
    };
  }
  return {
    command: commandFromRuntimeTask(target.registryTask, target.existing),
    ok: true,
    status: snapshot.status,
    taskId: target.taskId,
    type: "local_agent",
  };
}

async function stopLocalBashBackgroundTask(
  this: AgentRuntimeInternal,
  target: TypedRuntimeBackgroundStopTarget,
  traceContext: TraceContext,
): Promise<RuntimeBackgroundStopResult> {
  if (!this.executionPort?.cancelBackgroundTask) {
    return unsupportedBackgroundStopResult(target);
  }

  const cancelRequestedAt = new Date();
  if (target.existing?.status === "running") {
    await this.appendEvent(
      this.createEvent(
        SessionEventType.BackgroundTaskUpdated,
        this.buildBackgroundTaskPayload(target.taskId, target.existing, undefined, {
          cancelRequestedAt,
          cancellable: false,
          status: "running",
        }),
        traceContext,
      ),
      traceContext,
    );
  }

  const snapshot = await this.executionPort.cancelBackgroundTask(target.taskId);
  if (!snapshot) {
    const completedAt = new Date();
    if (target.registryTask) {
      this.runtimeTaskRegistry.update(target.taskId, (current) =>
        isTerminalRuntimeTask(current)
          ? current
          : {
              ...current,
              completedAt,
              isBackgrounded: true,
              status: "lost",
            },
      );
    }
    await this.appendEvent(
      this.createEvent(
        SessionEventType.BackgroundTaskCompleted,
        this.buildBackgroundTaskPayload(target.taskId, target.existing, undefined, {
          cancelRequestedAt,
          cancellable: false,
          completedAt,
          status: "lost",
        }),
        traceContext,
      ),
      traceContext,
    );
    return {
      ok: false,
      reason: "background_task_not_found",
      status: "lost",
      taskId: target.taskId,
      type: "local_bash",
    };
  }

  const status: BackgroundTaskInfoStatus =
    snapshot.status === "running" ? "cancelled" : snapshot.status;
  if (!target.registryTask) {
    await this.appendEvent(
      this.createEvent(
        SessionEventType.BackgroundTaskCompleted,
        this.buildBackgroundTaskPayload(target.taskId, target.existing, snapshot, {
          cancelRequestedAt,
          cancellable: false,
          completedAt: snapshot.completedAt ?? new Date(),
          status,
        }),
        traceContext,
      ),
      traceContext,
    );
  }
  return {
    command: commandFromRuntimeTask(target.registryTask, target.existing),
    ok: true,
    status,
    taskId: target.taskId,
    type: "local_bash",
  };
}

/** Stops an MCP call that Send now (Join) moved to the background (row 1661). */
async function stopMcpBackgroundCall(
  this: AgentRuntimeInternal,
  target: TypedRuntimeBackgroundStopTarget,
): Promise<RuntimeBackgroundStopResult> {
  const calls = mcpBackgroundCallsFor(this);
  if (!calls.has(target.taskId)) {
    return {
      ok: false,
      reason: "background_task_not_found",
      status: "lost",
      taskId: target.taskId,
      type: "local_mcp",
    };
  }
  const snapshot = await calls.cancel(target.taskId);
  return {
    command: commandFromRuntimeTask(target.registryTask, target.existing),
    ok: true,
    status: snapshot?.status ?? "lost",
    taskId: target.taskId,
    type: "local_mcp",
  };
}
