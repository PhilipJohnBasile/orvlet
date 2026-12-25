import {
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
} from "@orvlet/contracts";
import type {
  ExecutionPort,
  DynamicWorkflowRunSnapshot,
  SubagentTaskSnapshot,
  WorkflowTaskSnapshot,
} from "@orvlet/contracts";
import {
  isTerminalRuntimeTask,
  type RuntimeTaskSnapshot,
  type RuntimeTaskType,
} from "../../runtime-task/registry.js";
import type { ExecutableToolCall } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";
import { isRecord } from "./utils.js";
import { backgroundTaskOutputMetadata } from "./background-task-output.js";
import { serializeWorkflowArtifact } from "./workflow-artifact.js";

type BackgroundTaskSnapshot =
  | NonNullable<Awaited<ReturnType<NonNullable<ExecutionPort["getBackgroundTask"]>>>>
  | SubagentTaskSnapshot
  | WorkflowTaskSnapshot
  // A workflow run snapshot in WorkflowTaskSnapshot's form, but the output is widened to unknown (produced by a script
  // whose return value is determined at the top), so it need not be a WorkflowTaskSnapshot subtype.
  | DynamicWorkflowRunSnapshot
  // An MCP call moved to the background by Send now (Join) (row 1661).
  | import("../mcp-background-calls.js").McpBackgroundCallSnapshot;

/**
 * dwf run names are split by word: CreateWorkflow = new startup / ResumeWorkflowRun = resume the same run
 * Two lifecycle entry points; snapshots/waiting/cancel/notification/registry are all composite.
 *
 * Note: CreateWorkflow confirms the window refinement judgment (product-projection.ts / turn-control.ts)
 * intentionally does **not** replace the word — ResumeWorkflowRun has no confirmation window causalityGraph, no curriculum, falls
 * back to the default ask; adding the names to those specialties would make the confirmation window grow an untouched refinement option.
 */
export function isDynamicWorkflowRunDispatchToolName(name: string): boolean {
  return (
    name === CREATE_WORKFLOW_TOOL_NAME ||
    name === AMEND_WORKFLOW_TOOL_NAME ||
    name === RESUME_WORKFLOW_RUN_TOOL_NAME
  );
}

export function registerRuntimeBackgroundTask(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  taskId: string,
  output: Record<string, unknown>,
  turnId?: RuntimeTaskSnapshot["turnId"],
): void {
  const taskType = runtimeTaskTypeForToolCall(toolCall, deps);
  if (!taskType || !deps.runtimeTaskRegistry) return;
  const existing = deps.runtimeTaskRegistry.get(taskId);
  const description = runtimeTaskDescription(toolCall, output) ?? defaultRuntimeTaskDescription(taskType);
  const outputMetadata = backgroundTaskOutputMetadata(output);
  const outputFile = outputMetadata.outputFile;
  // ends with the process cancel → resume is not reopened (dwf resume with heavy arms,
  // v4 command routes and tools routes trackBackgroundTask; on contract violation, both paths carry a round claim of
  // notified:true, rebuilt as preserved, claimRuntimeBackgroundTaskNotification will be rejected —
  // Resume run: the end-to-end model notification was transmitted; the error/completedAt/resultText remainders are given at running time
  // Items chained via updateRuntimeBackgroundTask's `?? current.*` expose the old failure / old completedAt / old product.
  // The entire arm is settled as **the settlement** (notified/completedAt/error/exitCode/resultText/pid);
  // **Identity face** keeps existing ?? new immutable ( agentId/agentType/parentToolCallId/turnId/description/
  // startedAt) — parentToolCallId the tool card → detail page link resume
  // "Stay" and change the cost
  // The description of the heavy-arm id set joins to interrupt.
  //
  // Restoration must be **heavy-arm bounded**: only the dwf name will be passed to resume to repeat the same
  // runId at the last item: the new lifecycle (heavy arm) is restarted; at this point the last round's lifecycle notified the old lifecycle,
  // which must be abolished. Bash/Agent: one lifecycle task, the task id rounds are done, but tracker mounted later
  // register it will also be the result of the recognition (notified:true)
  // the final article — that is **the same** recognition of the life cycle
  // Signs: repositioning without a difference would cause the same terminal model notification to be added twice. "the defect name is not related" indicates the route can be reached
  // (v4 Command the same path CreateWorkflow The arm, not any register Everything should be repaid.
  //
  // outputFile intentionally**No**reset when the settlement view resets: workflow run Never write outputFile, existing Only for products
  // The externalization reserves are transmitted; the externalization land should be re-discussed in accordance with its vocabulary (no hand-to-hand, nor hand-to‐hand extending vocabularity).
  const rearm = isDynamicWorkflowRunDispatchToolName(toolCall.name);
  // New life = in**The final**It has to go. it has to go register() and not update(): register Use the present
  // activeBranchGeneration The rear branchGeneration, while update of {...existing} It will take the last life
  // The branch of the cycle brings a new life — cancel → rewind (the branch
  // +1) → resume the new life task event will be
  // runtime-command-generation of stale-branch fencing When the old branch remains completely thrown away (final notification disappears again).
  // Still in running The existing article is not a new life, a preservation update The combination of the word with its own branch.
  const newLife = rearm && existing !== undefined && isTerminalRuntimeTask(existing);
  const next: RuntimeTaskSnapshot = {
    ...existing,
    agentId: existing?.agentId ?? taskId,
    agentType: existing?.agentType ?? taskType,
    description: existing?.description ?? description,
    isBackgrounded: true,
    outputFile: outputFile ?? existing?.outputFile,
    ...(outputMetadata.outputSanitized
      ? { outputSanitized: true as const }
      : existing?.outputSanitized
        ? { outputSanitized: true as const }
        : {}),
    ...(outputMetadata.outputSanitizationGeneration
      ? { outputSanitizationGeneration: outputMetadata.outputSanitizationGeneration }
      : existing?.outputSanitizationGeneration
        ? { outputSanitizationGeneration: existing.outputSanitizationGeneration }
        : {}),
    parentToolCallId: existing?.parentToolCallId ?? toolCall.id,
    startedAt: existing?.startedAt ?? new Date(),
    status: "running",
    taskId,
    taskType,
    type: taskType,
    turnId: existing?.turnId ?? turnId,
    // — Refunding of the arms (only heavy arms) = a new life cycle;
    // non-heavy arms loading retains both the settlement surface) —
    notified: rearm ? false : (existing?.notified ?? false),
    completedAt: rearm ? undefined : existing?.completedAt,
    error: rearm ? undefined : existing?.error,
    exitCode: rearm ? undefined : existing?.exitCode,
    resultText: rearm ? undefined : existing?.resultText,
    pid: rearm ? undefined : existing?.pid,
    // The last round is who stops, it has nothing to do with the new life.
    stopInitiator: rearm ? undefined : existing?.stopInitiator,
  };
  if (existing && !newLife) {
    deps.runtimeTaskRegistry.update(taskId, () => next);
    return;
  }
  // First registration or new life: removing the inherited branchGeneration, given to register according to the current active The branch cover.
  const { branchGeneration: _previousLife, ...fresh } = next;
  deps.runtimeTaskRegistry.register(fresh);
}

export function updateRuntimeBackgroundTask(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  taskId: string,
  status: string,
  snapshot?: BackgroundTaskSnapshot,
): void {
  const taskType = runtimeTaskTypeForToolCall(toolCall, deps);
  if (!taskType || !deps.runtimeTaskRegistry) return;
  deps.runtimeTaskRegistry.update(taskId, (current) => {
    const outputMetadata = backgroundTaskOutputMetadata(snapshot);
    return {
      ...(isTerminalRuntimeTask(current)
        ? current
        : {
            ...current,
            completedAt: runtimeTaskCompletedAt(status, snapshot) ?? current.completedAt,
            description:
              runtimeTaskDescription(toolCall, undefined, snapshot) ?? current.description,
            error: runtimeTaskError(snapshot) ?? current.error,
            exitCode: runtimeTaskExitCode(snapshot) ?? current.exitCode,
            isBackgrounded: true,
            outputFile: outputMetadata.outputFile ?? current.outputFile,
            ...(outputMetadata.outputSanitized
              ? { outputSanitized: true as const }
              : {}),
            ...(outputMetadata.outputSanitizationGeneration
              ? { outputSanitizationGeneration: outputMetadata.outputSanitizationGeneration }
              : {}),
            pid: runtimeTaskPid(snapshot) ?? current.pid,
            // `?? current.resultText`: undefined And they will not be able to make any of the products that are left running Imagine quickly
            // The end of the absence of the product will come here).
            resultText: runtimeTaskResultText(toolCall, status, snapshot) ?? current.resultText,
            status: normalizeRuntimeTaskStatus(status),
            taskType,
            type: taskType,
          }),
    };
  });
}

/**
 * workflow run The product text. only in dwf The name ( CreateWorkflow / ResumeWorkflowRun)of**The final**
 * Take the picture: TaskOutput Read-only got registry The article ( dwf Never write outputFile), The product does not exist
 * the entry becomes completely unreachable after restarting.
 *
 * Legacy `Workflow` I’m not taking part — the result is `output.response`
 * there is notification path, the contract is unchanged.
 */
function runtimeTaskResultText(
  toolCall: ExecutableToolCall,
  status: string,
  snapshot: BackgroundTaskSnapshot | undefined,
): string | undefined {
  if (!isDynamicWorkflowRunDispatchToolName(toolCall.name)) return undefined;
  if (status === "running") return undefined;
  if (!snapshot || !("output" in snapshot)) return undefined;
  return serializeWorkflowArtifact(snapshot.output);
}

export function claimRuntimeBackgroundTaskNotification(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  taskId: string,
): boolean {
  if (!runtimeTaskTypeForToolCall(toolCall, deps) || !deps.runtimeTaskRegistry) return true;
  let claimed = false;
  const task = deps.runtimeTaskRegistry.update(taskId, (current) => {
    if (current.notified) return current;
    claimed = true;
    return { ...current, notified: true };
  });
  return task === undefined ? true : claimed;
}

export function releaseRuntimeBackgroundTaskNotification(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  taskId: string,
): void {
  if (!runtimeTaskTypeForToolCall(toolCall, deps) || !deps.runtimeTaskRegistry) return;
  deps.runtimeTaskRegistry.update(taskId, (current) =>
    current.notified ? { ...current, notified: false } : current,
  );
}

export function removeRuntimeBackgroundTask(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  taskId: string,
): void {
  if (!runtimeTaskTypeForToolCall(toolCall, deps) || !deps.runtimeTaskRegistry) return;
  deps.runtimeTaskRegistry.remove(taskId);
}

/** Whether the call is a registered MCP tool (its registry entry carries the MCP presentation). */
export function isMcpToolCall(deps: Pick<ToolExecutorDeps, "registry">, toolCall: ExecutableToolCall): boolean {
  return deps.registry.getMetadata(toolCall.name)?.mcpPresentation !== undefined;
}

function runtimeTaskTypeForToolCall(
  toolCall: ExecutableToolCall,
  deps: Pick<ToolExecutorDeps, "registry">,
): RuntimeTaskType | undefined {
  if (isMcpToolCall(deps, toolCall)) return "local_mcp";
  switch (toolCall.name) {
    case "Bash":
    // A running interactive terminal session is a background command (specs/interactive-terminals.md).
    case "TerminalStart":
      return "local_bash";
    case "Workflow":
      return "local_workflow";
    default:
      // dwf the two entry points ( CreateWorkflow / ResumeWorkflowRun)Sharing one taskType: The absence
      // registerRuntimeBackgroundTask directly return — session recovery bar
      // with TaskOutput visibility is completely lost.
      return isDynamicWorkflowRunDispatchToolName(toolCall.name)
        ? "local_dynamic_workflow"
        : undefined;
  }
}

function defaultRuntimeTaskDescription(taskType: RuntimeTaskType): string {
  switch (taskType) {
    case "local_bash":
      return "Bash background command";
    case "local_workflow":
      return "Workflow background task";
    case "local_dynamic_workflow":
      return "Dynamic workflow run";
    case "local_agent":
      return "Agent background task";
    case "monitor_mcp":
      return "Monitor background task";
    case "local_mcp":
      return "MCP call";
  }
}

function normalizeRuntimeTaskStatus(status: string): RuntimeTaskSnapshot["status"] {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "cancelled":
    case "timed_out":
      return "killed";
    case "lost":
      return "lost";
    default:
      return "failed";
  }
}

function runtimeTaskDescription(
  toolCall: ExecutableToolCall,
  output?: Record<string, unknown>,
  snapshot?: BackgroundTaskSnapshot,
): string | undefined {
  const input = isRecord(toolCall.input) ? toolCall.input : {};
  if (snapshot && "description" in snapshot && typeof snapshot.description === "string") {
    return snapshot.description;
  }
  if (snapshot && "name" in snapshot && typeof snapshot.name === "string") return snapshot.name;
  if (output && typeof output.name === "string") return output.name;
  if (typeof input.description === "string") return input.description;
  if (typeof input.command === "string") return input.command;
  if (typeof input.name === "string") return input.name;
  if (typeof input.scriptPath === "string") return input.scriptPath;
  return undefined;
}

function runtimeTaskCompletedAt(
  status: string,
  snapshot: BackgroundTaskSnapshot | undefined,
): Date | undefined {
  if (status === "running") return undefined;
  return snapshot?.completedAt ?? new Date();
}

function runtimeTaskError(snapshot: BackgroundTaskSnapshot | undefined): string | undefined {
  if (!snapshot || !("error" in snapshot)) return undefined;
  const error = snapshot.error;
  return typeof error === "string" ? error : error?.message;
}

function runtimeTaskExitCode(snapshot: BackgroundTaskSnapshot | undefined): number | undefined {
  if (!snapshot || !("result" in snapshot)) return undefined;
  return snapshot.result?.exitCode;
}

function runtimeTaskPid(snapshot: BackgroundTaskSnapshot | undefined): number | undefined {
  if (!snapshot || !("pid" in snapshot)) return undefined;
  return snapshot.pid;
}
