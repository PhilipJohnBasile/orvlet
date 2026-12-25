import {
  traceContextToLogContext,
  type SessionEvent,
  type TraceContext,
  type TurnId,
} from "@orvlet/contracts";
import type { ExecutableToolCall } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";
import type { BackgroundTaskSnapshot } from "./background-tracker-contracts.js";
import { isRecord } from "./utils.js";
import { formatTaskNotification } from "../../runtime-task/notification.js";
import { describeWorkflowScriptPath } from "../handlers/workflow-script-path.js";
import {
  claimRuntimeBackgroundTaskNotification,
  isDynamicWorkflowRunDispatchToolName,
  isMcpToolCall,
  releaseRuntimeBackgroundTaskNotification,
} from "./background-task-registry.js";
import { backgroundTaskOutputMetadata } from "./background-task-output.js";
import { buildWorkflowReportsNotificationSection, serializeWorkflowArtifact } from "./workflow-artifact.js";
import { buildWorkflowArtifactsNotificationSection, WORKFLOW_ARTIFACTS_NOTIFICATION_MAX_LINES } from "./workflow-published-artifacts.js";
import {
  normalizeBashTaskNotificationStatus,
  normalizeBackgroundTaskNotificationStatus,
  resolveBashBackgroundResultTitle,
  buildBackgroundTaskSummary,
  buildWorkflowTaskSummary,
  workflowTaskSubject,
  runtimeString,
  stringField,
} from "./background-tracker-status.js";
import {
  workflowSnapshotTerminal,
  buildWorkflowNotificationOriginMeta,
  workflowSnapshotScriptPath,
  workflowSnapshotReports,
  workflowSnapshotArtifacts,
} from "./background-workflow-projection.js";

export async function emitBackgroundTaskEvent(deps: ToolExecutorDeps,
    type: SessionEvent["type"],
    payload: Record<string, unknown>,
    traceContext: TraceContext,
    turnId: TurnId | undefined,
  ): Promise<void> {
    await deps.emitEvent({
      id: crypto.randomUUID() as any,
      sessionId: deps.sessionId,
      turnId,
      type,
      timestamp: new Date(),
      traceId: traceContext.traceId,
      sequenceNumber: 0,
      payload,
    });
  }

export function maybeEnqueueBackgroundTaskNotification(deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    taskId: string,
    status: string,
    snapshot: BackgroundTaskSnapshot | undefined,
    traceContext: TraceContext,
    output?: Record<string, unknown>,
  ): void {
    if (!deps.enqueueBackgroundTaskNotification) {
      deps.logger?.debug?.("Background task notification queue unavailable", {
        ...traceContextToLogContext(traceContext),
        event: "background_task.notification.queue_unavailable",
        module: "core.tool.executor",
        taskId,
        taskStatus: status,
        toolName: toolCall.name,
      });
      return;
    }

    // Replaced replaced run do not emit a terminal notification:
    // The time to stop it AmendWorkflow The result of the tool is the model to stop this time
    // All you know, another one, you’re stopping run A, Now go to repair it” will send the model to the cycle claim: Let it later
    // TaskOutput Reading does not consider it as an untold notification.
    if (workflowSnapshotTerminal(status, snapshot)?.stopReason === "superseded") {
      claimRuntimeBackgroundTaskNotification(deps, toolCall, taskId);
      deps.logger?.info?.("Background task notification suppressed: run superseded", {
        ...traceContextToLogContext(traceContext),
        event: "background_task.notification.suppressed",
        module: "core.tool.executor",
        reason: "workflow_run_superseded",
        taskId,
        taskStatus: status,
        toolName: toolCall.name,
      });
      return;
    }

    if (
      deps.shouldEnqueueBackgroundTaskNotification?.({
        runtimeScope: deps.runtimeScope,
        status,
        taskId,
        toolName: toolCall.name,
        traceContext,
      }) === false
    ) {
      deps.logger?.info?.("Background task notification suppressed by runtime policy", {
        ...traceContextToLogContext(traceContext),
        event: "background_task.notification.suppressed",
        module: "core.tool.executor",
        taskId,
        taskStatus: status,
        toolName: toolCall.name,
      });
      return;
    }

    const text = formatBackgroundTaskNotification(deps, toolCall, taskId, status, snapshot, output);
    if (!text) {
      deps.logger?.debug?.("Background task notification skipped without formatted message", {
        ...traceContextToLogContext(traceContext),
        event: "background_task.notification.skipped",
        module: "core.tool.executor",
        reason: "empty_message",
        taskId,
        taskStatus: status,
        toolName: toolCall.name,
      });
      return;
    }
    // TaskOutput Reading the end will first be the same registry task Tagged as notified;
    // completion Only success claim You can then get into the team, avoid the model being received simultaneously tool result and repeated notifications.
    if (!claimRuntimeBackgroundTaskNotification(deps, toolCall, taskId)) {
      deps.logger?.debug?.("Background task notification already claimed", {
        ...traceContextToLogContext(traceContext),
        event: "background_task.tracking.notification_already_handled",
        module: "core.tool.executor",
        taskId,
        taskStatus: status,
        toolName: toolCall.name,
      });
      return;
    }
    try {
      deps.enqueueBackgroundTaskNotification({
        ...(toolCall.name === "Bash" || toolCall.name === "TerminalStart"
          ? {
              originMeta: {
                backgroundSource: "bash" as const,
                title: resolveBashBackgroundResultTitle(toolCall, taskId),
                workId: taskId,
              },
            }
          : {}),
        // workflow run The final round will be rendered backstage instead of a naked one model-only The news,
        // therefore originMeta It must be brought ( workId ≡ runId). CreateWorkflow and ResumeWorkflowRun
        // Two entrance shares (see section) isDynamicWorkflowRunDispatchToolName). manifest The load
        // (workflowNotification)Here is the launch side casting: GUI The only source of data is rendering originMeta Go the whole line.
        ...(isDynamicWorkflowRunDispatchToolName(toolCall.name)
          ? {
              originMeta: buildWorkflowNotificationOriginMeta(toolCall, taskId, status, snapshot, output),
            }
          : {}),
        taskId,
        text,
        toolName: toolCall.name,
        traceContext,
      });
    } catch (error) {
      releaseRuntimeBackgroundTaskNotification(deps, toolCall, taskId);
      deps.logger?.warn("Background task notification enqueue failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        module: "core.tool.executor",
        taskId,
      });
      return;
    }
    deps.logger?.info?.("Background task notification enqueued", {
      ...traceContextToLogContext(traceContext),
      event: "background_task.notification.enqueued",
      module: "core.tool.executor",
      taskId,
      taskStatus: status,
      toolName: toolCall.name,
    });
  }

function formatBackgroundTaskNotification(deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    taskId: string,
    status: string,
    snapshot: BackgroundTaskSnapshot | undefined,
    output?: Record<string, unknown>,
  ): string | undefined {
    // workflow run Recycled legacy Workflow Form of notification (re-use) formatWorkflowTaskNotification).
    // legacy "Workflow" Stay independent: it does not dwf The product/reports Only in a shared format
    // Go to your own output.response Return to branch.
    if (toolCall.name === "Workflow" || isDynamicWorkflowRunDispatchToolName(toolCall.name)) {
      return formatWorkflowTaskNotification(deps, toolCall, taskId, status, snapshot, output);
    }
    if (toolCall.name === "TerminalStart") {
      return formatTerminalTaskNotification(deps, toolCall, taskId, status, snapshot, output);
    }
    if (isMcpToolCall(deps, toolCall)) {
      return formatMcpCallTaskNotification(toolCall, taskId, status, snapshot);
    }
    if (toolCall.name !== "Bash") return undefined;

    const input = isRecord(toolCall.input) ? toolCall.input : {};
    const command = typeof input.command === "string" ? input.command : undefined;
    const description = typeof input.description === "string" ? input.description : undefined;
    const result = snapshot && "result" in snapshot ? snapshot.result : undefined;
    const outputMetadata = backgroundTaskOutputMetadata(snapshot, output);
    const notificationStatus = normalizeBashTaskNotificationStatus(status);
    const summary = buildBackgroundTaskSummary({
      command,
      description,
      exitCode: result?.exitCode,
      lost: status === "lost",
      ...(result?.error?.type === "memory_limit" ? { notice: result.error.message } : {}),
      status: notificationStatus,
    });
    return formatTaskNotification({
      description,
      outputFile: outputMetadata.outputFile,
      status: notificationStatus,
      summary,
      taskId,
      taskType: "local_bash",
      toolUseId: toolCall.id,
    });
  }

/** The result of an MCP call that Send now (Join) moved to the background (row 1661). */
function formatMcpCallTaskNotification(
    toolCall: ExecutableToolCall,
    taskId: string,
    status: string,
    snapshot: BackgroundTaskSnapshot | undefined,
  ): string {
    const notificationStatus = normalizeBackgroundTaskNotificationStatus(status);
    const description =
      snapshot && "description" in snapshot && typeof snapshot.description === "string"
        ? snapshot.description
        : toolCall.name;
    const resultText = snapshot && "resultText" in snapshot ? runtimeString(snapshot.resultText) : undefined;
    const error = snapshot && "error" in snapshot ? runtimeString(snapshot.error) : undefined;
    const summary =
      status === "lost"
        ? `The MCP call ${description} (background task ${taskId}) was lost before it finished.`
        : notificationStatus === "completed"
          ? `The MCP call ${description} (background task ${taskId}) finished.`
          : notificationStatus === "killed"
            ? `The MCP call ${description} (background task ${taskId}) was stopped.`
            : `The MCP call ${description} (background task ${taskId}) failed.`;
    return formatTaskNotification({
      description,
      ...(resultText !== undefined ? { result: resultText } : {}),
      ...(error !== undefined && notificationStatus !== "completed" ? { error } : {}),
      status: notificationStatus,
      summary,
      taskId,
      taskType: "local_mcp",
      toolUseId: toolCall.id,
    });
  }

  /**
   * An interactive terminal that ended while no tool call was waiting on it
   * (specs/interactive-terminals.md). When a TerminalRead/Write/Close result already carried the
   * exit, the model knows and nothing is sent.
   */
function formatTerminalTaskNotification(_deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    taskId: string,
    status: string,
    snapshot: BackgroundTaskSnapshot | undefined,
    output?: Record<string, unknown>,
  ): string | undefined {
    if (snapshot && "interactiveExitReported" in snapshot && snapshot.interactiveExitReported) {
      return undefined;
    }
    const input = isRecord(toolCall.input) ? toolCall.input : {};
    const command = typeof input.command === "string" ? input.command : undefined;
    const description = typeof input.description === "string" ? input.description : undefined;
    const result = snapshot && "result" in snapshot ? snapshot.result : undefined;
    const outputMetadata = backgroundTaskOutputMetadata(snapshot, output);
    const notificationStatus = normalizeBashTaskNotificationStatus(status);
    const summary = `Terminal ${taskId}${command ? ` (${command.length > 80 ? `${command.slice(0, 79)}…` : command})` : ""} ${
      notificationStatus === "killed"
        ? "was stopped"
        : `exited${result?.exitCode === undefined ? "" : ` with code ${result.exitCode}`}`
    }. TerminalRead returns its last output.`;
    return formatTaskNotification({
      description,
      outputFile: outputMetadata.outputFile,
      status: notificationStatus,
      summary,
      taskId,
      taskType: "local_bash",
      toolUseId: toolCall.id,
    });
  }

function formatWorkflowTaskNotification(deps: ToolExecutorDeps,
    toolCall: ExecutableToolCall,
    taskId: string,
    status: string,
    snapshot: BackgroundTaskSnapshot | undefined,
    launchOutput?: Record<string, unknown>,
  ): string {
    const output =
      snapshot && "output" in snapshot && isRecord(snapshot.output)
        ? snapshot.output
        : launchOutput;
    const subject = workflowTaskSubject(toolCall, taskId, snapshot, output);
    const notificationStatus = normalizeBackgroundTaskNotificationStatus(status);
    // dwf The three final words and the stop reasons from read quickly: run service the
    // journal in `stopReason` projected to `snapshot.stopReason`, “Who stops” is no longer alive registry.
    // registry of stopInitiator Only the old port (Old port) / stub not to stopReason and time).
    const terminal = workflowSnapshotTerminal(status, snapshot);
    const stopReason =
      terminal?.stopReason ??
      (status === "cancelled"
        ? deps.runtimeTaskRegistry?.get(taskId)?.stopInitiator
        : undefined);
    const summary = buildWorkflowTaskSummary({
      lost: status === "lost",
      status: notificationStatus,
      runStatus: terminal?.runStatus,
      stopReason,
      subject,
    });
    // dwf and legacy `Workflow` in**Results**This is divided:
    //   - dwf The product is the arbitrary upper layer of the script returning value, taking `snapshot.output` the original value and the unified sequence, and**never**
    //     Returning to launch output — the latter `response` "Yes" run; the old story is behind.
    //     Returning to the past is worse than absent bug The second manifestation).
    //   - legacy `Workflow` of `output.response` The real existence, launchOutput Return is his own contract
    //     by byte retained.
    // subject Continue to go that above record The door controlled output (The display name does not include the form of the product).
    // dwf The name extends ResumeWorkflowRun: Recovered run With the new launch run in the form of notification.
    const result = isDynamicWorkflowRunDispatchToolName(toolCall.name)
      ? serializeWorkflowArtifact(snapshot && "output" in snapshot ? snapshot.output : undefined)
      : stringField(output, "response");
    // The progressive product (`report(item)`)It belongs only dwf: legacy `Workflow` Without this concept, its notification by bits is unchanged.
    // **Three ends are all carried**(completed / failed / cancelled): One is dead 12 one ask on run
    // Still finished 11 one ask the life, only saying one “failure” is like throwing it all — that is exactly report reasons for existence.
    // Articles are from journal of kind="report" The ( run service put on the picture, no memory-only The project.
    const isDynamicWorkflow = isDynamicWorkflowRunDispatchToolName(toolCall.name);
    const reports = isDynamicWorkflow
      ? buildWorkflowReportsNotificationSection(workflowSnapshotReports(snapshot))
      : undefined;
    // The user’s product is also only dwf (legacy `Workflow` Without this concept, the notification by byte is unchanged.)
    // All of them: a failure run The already published product is still placed in front of the user, the notification does not mention it, the model will be repeated again.
    const artifacts = isDynamicWorkflow
      ? buildWorkflowArtifactsNotificationSection(
          workflowSnapshotArtifacts(snapshot),
          WORKFLOW_ARTIFACTS_NOTIFICATION_MAX_LINES,
        )
      : undefined;
    // Screenshots also belong only to dwf: The instructions that it gives
    // The next step is to “edit the file on the site”. journal absolute path saved, model to workspace relative —
    // It is next to Edit This document, and that’s exactly the way it uses when reading the document elsewhere.
    const scriptPath = isDynamicWorkflow ? workflowSnapshotScriptPath(snapshot) : undefined;
    return formatTaskNotification({
      description: subject,
      // Delivery presented guidelines are also only dwf.
      ...(isDynamicWorkflow ? { deliveryGuidance: true } : {}),
      ...(scriptPath === undefined
        ? {}
        : { scriptPath: describeWorkflowScriptPath(scriptPath, deps.getWorkingDirectory()) }),
      error: snapshot && "error" in snapshot ? runtimeString(snapshot.error) : undefined,
      ...(reports === undefined ? {} : { reports }),
      ...(artifacts === undefined ? {} : { artifacts }),
      result,
      status: notificationStatus,
      ...(terminal?.runStatus === undefined ? {} : { runStatus: terminal.runStatus }),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(terminal?.failure === undefined ? {} : { failure: terminal.failure }),
      summary,
      taskId,
      taskType: "local_workflow",
      toolUseId: toolCall.id,
    });
  }
