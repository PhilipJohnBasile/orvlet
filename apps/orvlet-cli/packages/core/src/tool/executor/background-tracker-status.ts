import type { DynamicWorkflowRunStopReason } from "@orvlet/contracts";
import { isSubagentDispatchToolName } from "../compat.js";
import type { ExecutableToolCall } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";
import type { BackgroundTaskSnapshot } from "./background-tracker-contracts.js";
import { isRecord } from "./utils.js";
import { isDynamicWorkflowRunDispatchToolName, isMcpToolCall } from "./background-task-registry.js";
import { backgroundTaskOutputMetadata } from "./background-task-output.js";
import { lifecycleProvider } from "./background-tracker-lifecycle.js";
import type { WorkflowTerminalRunStatus } from "./background-workflow-projection.js";

function stoppedByInitiator(initiator: "user" | "model" | undefined): "user" | "agent" | undefined {
  return initiator === undefined ? undefined : initiator === "model" ? "agent" : "user";
}

export function backgroundTaskPayload(deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    taskId: string,
    status: string,
    snapshot?: BackgroundTaskSnapshot,
    output?: Record<string, unknown>,
  ): Record<string, unknown> {
    const input = isRecord(toolCall.input) ? toolCall.input : {};
    const outputMetadata = backgroundTaskOutputMetadata(snapshot, output);

    return {
      taskId,
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      // V4 projection The past from toolName Handwriting assumption type, missing the real Agent
      // The name of the tool subagent to put bash/process. runtime A judgment is made in fact.
      // Life cycle behavior is not affected — it has been by per-tool of lifecycleProvider the division.
      taskKind: backgroundTaskKind(toolCall.name),
      childSessionId: outputMetadata.childSessionId,
      cancellable: status === "running" && canCancelBackgroundTask(deps, toolCall),
      command: typeof input.command === "string" ? input.command : undefined,
      // CreateWorkflow of entry schema No in `description`(only `{name?, script}`,
      // contracts/src/tools/create-workflow.ts), Go to General input.description → snapshot.description
      // The chain will be tied up in the absence of Field Workflows The name of the area is returned toolName, each of run All showed
      // "CreateWorkflow". Showing the name and completion notification share the same underchain (including input.name), Repeat directly
      // workflowTaskSubject. The last part is taskId (≡ runId): The project will take it as the original title, with the absence
      // Returning toolName not the same — UI side agreement title ≡ workId “Unknown” and replaced fallbackName,
      // So this ring cannot reach the user's eyes, while keeping it: the "Hungry" description's simplicity.
      // dwf The name extends ResumeWorkflowRun: The same chain (and it is only run_id, none description).
      description: isDynamicWorkflowRunDispatchToolName(toolCall.name)
        ? workflowTaskSubject(toolCall, taskId, snapshot, output)
        : isMcpToolCall(deps, toolCall)
          ? mcpCallDescription(deps, toolCall)
        : typeof input.description === "string"
          ? input.description
          : snapshot && "description" in snapshot
            ? snapshot.description
            : undefined,
      status,
      stoppedBy: status === "cancelled" ? stoppedByInitiator(deps.runtimeTaskRegistry?.get(taskId)?.stopInitiator) : undefined,
      pid: snapshot && "pid" in snapshot ? snapshot.pid : undefined,
      startedAt: snapshot?.startedAt,
      completedAt: snapshot?.completedAt,
      outputPath: outputMetadata.outputFile,
      stderrPersistedOutputPath: outputMetadata.stderrFile,
      stdoutPersistedOutputPath: outputMetadata.stdoutFile,
      outputBytes: outputMetadata.outputBytes,
      outputTruncated: outputMetadata.outputTruncated,
      outputTail: outputMetadata.outputTail,
      stderrBytes: outputMetadata.stderrBytes,
      stderrTail: outputMetadata.stderrTail,
      stdoutBytes: outputMetadata.stdoutBytes,
      stdoutTail: outputMetadata.stdoutTail,
      terminalId: taskId,
    };
  }

export function backgroundSnapshotSignature(_deps: ToolExecutorDeps, snapshot: BackgroundTaskSnapshot): string {
    return JSON.stringify({
      pid: snapshot && "pid" in snapshot ? snapshot.pid : undefined,
      stderrBytes: snapshot && "stderrBytes" in snapshot ? snapshot.stderrBytes : undefined,
      stderrTail: snapshot && "stderrTail" in snapshot ? snapshot.stderrTail : undefined,
      stdoutBytes: snapshot && "stdoutBytes" in snapshot ? snapshot.stdoutBytes : undefined,
      stdoutTail: snapshot && "stdoutTail" in snapshot ? snapshot.stdoutTail : undefined,
    });
  }

function canCancelBackgroundTask(deps: ToolExecutorDeps, toolCall: ExecutableToolCall): boolean {
    return lifecycleProvider(deps, toolCall).cancellable === true;
  }

export function isNotifiedLocalAgentSnapshot(_deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    snapshot: BackgroundTaskSnapshot,
  ): boolean {
    const record = snapshot as unknown as Record<string, unknown>;
    return (
      isSubagentDispatchToolName(toolCall.name) &&
      record.type === "local_agent" &&
      record.notified === true
    );
  }

export function isBackgroundTaskLaunch(
  toolCall: ExecutableToolCall,
  output: Record<string, unknown>,
): boolean {
  if (output.status === "backgrounded") return true;
  return isSubagentDispatchToolName(toolCall.name) && output.status === "async_launched";
}

type BashTaskNotificationStatus = "completed" | "failed" | "killed";

export function normalizeBashTaskNotificationStatus(status: string): BashTaskNotificationStatus {
  return normalizeBackgroundTaskNotificationStatus(status);
}

export function normalizeBackgroundTaskNotificationStatus(status: string): BashTaskNotificationStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
    case "timed_out":
    case "killed":
    case "stopped":
      return "killed";
    default:
      return "failed";
  }
}

export function resolveBashBackgroundResultTitle(
  toolCall: ExecutableToolCall,
  taskId: string,
): string {
  const input = isRecord(toolCall.input) ? toolCall.input : {};
  const description = stringField(input, "description")?.trim();
  const command = stringField(input, "command")?.trim();
  return description || command || toolCall.name || taskId;
}

export function buildBackgroundTaskSummary(input: {
  command?: string;
  description?: string;
  exitCode?: number;
  lost?: boolean;
  /** Why Orvlet stopped it (memory limit or memory pressure), shown in the transcript. */
  notice?: string;
  status: BashTaskNotificationStatus;
}): string {
  const subject = input.description ?? input.command ?? "Bash background command";
  const prefix = `Background command "${subject}"`;
  // Provider-visible summary Keep short; the full output route task-notification of output-file The field is carried.
  if (input.lost) return `${prefix} failed because its in-process state was lost`;
  if (input.notice) return `${prefix} was stopped. ${input.notice}`;
  switch (input.status) {
    case "completed":
      return `${prefix} completed${input.exitCode !== undefined ? ` (exit code ${input.exitCode})` : ""}`;
    case "failed":
      return `${prefix} failed${input.exitCode !== undefined ? ` with exit code ${input.exitCode}` : ""}`;
    case "killed":
      return `${prefix} was stopped`;
  }
}

export function buildWorkflowTaskSummary(input: {
  lost?: boolean;
  status: BashTaskNotificationStatus;
  runStatus?: WorkflowTerminalRunStatus;
  stopReason?: DynamicWorkflowRunStopReason | undefined;
  subject: string;
}): string {
  const prefix = `Workflow "${input.subject}"`;
  if (input.lost) return `${prefix} failed because its in-process state was lost.`;
  // One word to explain “how it ends”: model reading summary More than reading XML fields earlier. dwf Three final words are priority;
  // legacy `Workflow` not carrying runStatus, Returns to the tracker.
  if (input.runStatus === "errored") return `${prefix} errored: the script failed.`;
  if (input.runStatus === "stopped" || input.status === "killed") {
    switch (input.stopReason) {
      case "user":
        return `${prefix} was stopped by the user.`;
      case "model":
        return `${prefix} was stopped by you (TaskStop).`;
      case "provider":
        return `${prefix} was stopped on a provider error.`;
      case "interrupted":
        return `${prefix} was stopped: the process that owned it exited.`;
      case "superseded":
        return `${prefix} was stopped and superseded by an amended run.`;
      default:
        return `${prefix} was stopped.`;
    }
  }
  return input.status === "completed" ? `${prefix} completed.` : `${prefix} failed.`;
}

export function workflowTaskSubject(
  toolCall: ExecutableToolCall,
  taskId: string,
  snapshot: BackgroundTaskSnapshot | undefined,
  output: Record<string, unknown> | undefined,
): string {
  const input = isRecord(toolCall.input) ? toolCall.input : {};
  return (
    stringField(input, "description") ??
    (snapshot && "description" in snapshot ? runtimeString(snapshot.description) : undefined) ??
    (snapshot && "name" in snapshot ? runtimeString(snapshot.name) : undefined) ??
    stringField(output, "name") ??
    stringField(input, "name") ??
    stringField(input, "scriptPath") ??
    taskId
  );
}

export function runtimeString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** manifest the load (`WorkflowNotificationMeta`) the fields of the fields. shut down on the launch side — the cargo turnHeader
 *  row Go to agreement + snapshot, shared of `workflowNotificationMetaSchema` With the same group `.max()` to close,
 *  The superworld will let the whole line fall zod Rejected, so it is**Before construction**Discipline is not an end. */
export function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function backgroundTaskKind(toolName: string): "bash" | "subagent" | "workflow" {
  if (isSubagentDispatchToolName(toolName)) return "subagent";
  // dwf the two entry points ( CreateWorkflow / ResumeWorkflowRun)with return "workflow": The same run of
  // The life cycle continues, the panel grouping and the icons should not be changed by different input.
  return isDynamicWorkflowRunDispatchToolName(toolName) ? "workflow" : "bash";
}

/** "server/tool" of a backgrounded MCP call (row 1661). */
function mcpCallDescription(deps: ToolExecutorDeps, toolCall: ExecutableToolCall): string {
  const presentation = deps.registry.getMetadata(toolCall.name)?.mcpPresentation;
  return presentation ? `MCP ${presentation.serverName}/${presentation.toolName}` : toolCall.name;
}
