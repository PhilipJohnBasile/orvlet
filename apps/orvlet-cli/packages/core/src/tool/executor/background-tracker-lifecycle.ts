import type { ExecutionPort } from "@orvlet/contracts";
import { isSubagentDispatchToolName } from "../compat.js";
import type { ExecutableToolCall } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";
import { isDynamicWorkflowRunDispatchToolName, isMcpToolCall } from "./background-task-registry.js";
import type {
  BackgroundTaskSnapshot,
  BackgroundTaskWaiter,
  WorkflowTaskWaiter,
  BackgroundTaskLifecycleProvider,
} from "./background-tracker-contracts.js";

export function hasBackgroundTaskSnapshotProvider(deps: ToolExecutorDeps, toolCall: ExecutableToolCall): boolean {
    return lifecycleProvider(deps, toolCall).getSnapshot !== undefined;
  }

export function hasDirectBackgroundTaskWaiter(deps: ToolExecutorDeps, toolCall: ExecutableToolCall): boolean {
    return lifecycleProvider(deps, toolCall).waitForTerminal !== undefined;
  }

export async function waitForBackgroundTaskSnapshot(deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    taskId: string,
  ): Promise<BackgroundTaskSnapshot | undefined> {
    return lifecycleProvider(deps, toolCall).waitForTerminal?.(taskId);
  }

export async function getBackgroundTaskSnapshot(deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    taskId: string,
  ): Promise<BackgroundTaskSnapshot | undefined> {
    return lifecycleProvider(deps, toolCall).getSnapshot?.(taskId);
  }

  /**
   * Analysis the backdrop life cycle provider according to the tool name. each branch is only described"The four things of this tool are taken by which port, respectively",
   * Five places before the extinction if One corresponds, word meaning by word.
   */
export function lifecycleProvider(deps: ToolExecutorDeps, toolCall: ExecutableToolCall): BackgroundTaskLifecycleProvider {

    if (isMcpToolCall(deps, toolCall)) {
      // An MCP call moved by Send now (Join): the runtime's MCP background registry (row 1661).
      const calls = deps.mcpBackgroundCalls;
      if (!calls) return {};
      return {
        getSnapshot: async (taskId: string) => calls.get(taskId),
        waitForTerminal: (taskId: string) => calls.waitForTerminal(taskId),
        cancellable: true,
      };
    }

    if (isSubagentDispatchToolName(toolCall.name)) {
      const getTask = deps.subagentPort?.getTask;
      return {
        ...(getTask ? { getSnapshot: (taskId: string) => getTask.call(deps.subagentPort, taskId) } : {}),
        // background Agent Stop the entrance subagentPort.stopTask;
        // started payload cannot follow Bash of executionPort The ability to judge.
        cancellable: Boolean(deps.subagentPort?.stopTask),
      };
    }

    if (isDynamicWorkflowRunDispatchToolName(toolCall.name)) {
      // workflow run: Imagine quickly/Waiting/Cancel all from the narrow port DynamicWorkflowRunPort (runId ≡ taskId ≡ workId).
      // Cancel the ability to cancel the method exists on the basis, not hard coding — the port can be cancelled, this is the detailed page
      // Cancel The only condition that the button and the background panel stop sharing is the one path. CreateWorkflow (The new start and
      // ResumeWorkflowRun (Restore the same provider: registry When the arm is heavy existing The fusion
      // Use the original tool parentToolCallId, Two entrances tracker completely homogeneously.
      const port = deps.dynamicWorkflowRunPort;
      if (port === undefined) return {};
      return {
        getSnapshot: (taskId: string) => port.getTask(taskId),
        ...(typeof port.waitForTask === "function"
          ? { waitForTerminal: (taskId: string) => port.waitForTask(taskId) }
          : {}),
        cancellable: typeof port.cancel === "function",
      };
    }

    if (toolCall.name === "Workflow") {
      // legacy workflow: only quick and waiting, no cancellation — stop the entrance never received (be kept before spreading) false).
      const getTask = deps.workflowPort?.getTask;
      const waiter = getWorkflowTaskWaiter(deps.workflowPort);
      return {
        ...(getTask ? { getSnapshot: (taskId: string) => getTask.call(deps.workflowPort, taskId) } : {}),
        ...(waiter ? { waitForTerminal: (taskId: string) => waiter.waitForTask(taskId) } : {}),
        cancellable: false,
      };
    }

    if (toolCall.name === "Bash" || toolCall.name === "TerminalStart") {
      const waiter = getBackgroundTaskWaiter(deps.executionPort);
      const getBackgroundTask = deps.executionPort?.getBackgroundTask;
      return {
        ...(getBackgroundTask
          ? { getSnapshot: (taskId: string) => getBackgroundTask.call(deps.executionPort, taskId) }
          : {}),
        ...(waiter
          ? { waitForTerminal: (taskId: string) => waiter.waitForBackgroundTask(taskId) }
          : {}),
        cancellable: Boolean(deps.executionPort?.cancelBackgroundTask),
      };
    }

    // The rest of the tools executionPort The general background (no direct waiting), consistent with the pre-panchment.
    const getBackgroundTask = deps.executionPort?.getBackgroundTask;
    return {
      ...(getBackgroundTask
        ? { getSnapshot: (taskId: string) => getBackgroundTask.call(deps.executionPort, taskId) }
        : {}),
      cancellable: Boolean(deps.executionPort?.cancelBackgroundTask),
    };
  }
function getBackgroundTaskWaiter(
  executionPort: ExecutionPort | undefined,
): BackgroundTaskWaiter | undefined {
  const candidate = executionPort as Partial<BackgroundTaskWaiter> | undefined;
  return typeof candidate?.waitForBackgroundTask === "function"
    ? (candidate as BackgroundTaskWaiter)
    : undefined;
}

function getWorkflowTaskWaiter(workflowPort: unknown): WorkflowTaskWaiter | undefined {
  const candidate = workflowPort as Partial<WorkflowTaskWaiter> | undefined;
  return typeof candidate?.waitForTask === "function"
    ? (candidate as WorkflowTaskWaiter)
    : undefined;
}

/**
 * The display category of the background tasks (Panel groupings and icons).`taskKind` Just decorated: life cycle meaning has been made by
 * per-tool of lifecycleProvider Division, so here the classification changes will not affect observation/Waiting/to cancel.
 *
 * legacy `Workflow`(script workflow)intentionally returned "bash": It is not cancelled, no detailed page on the panel,
 * and workflow run There are two different things, sharing one category will make the panel mix the two together.
 */
