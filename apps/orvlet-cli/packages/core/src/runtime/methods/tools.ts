import { awaitGitStepCheckpoints } from "../helpers/git-step-checkpoint.js";
import {
  RewindScope,
  SessionEventType,
  getCurrentTraceContext,
  traceContextToLogContext,
} from "../deps.js";
import type {
  MessageId,
  PermissionBrokerResult,
  SessionEvent,
  ToolCallId,
  TraceContext,
  ToolCall,
  ToolDependency,
  ToolSchedule,
  ExecutableToolCall,
  ToolExecutionResult,
} from "../deps.js";
import {
  isResolvablePermissionBroker,
  getFileMutationCheckpointCandidate,
  getMultiFileMutationCheckpointCandidates,
  WORKSPACE_CHECKPOINT_CONTENT_TYPE,
  stringifyWorkspaceCheckpointArtifact,
  throwIfTurnAborted,
  createTurnCancelledError,
  isTurnCancellationError,
  findParallelGroupIndex,
  recordTurnFileChange,
} from "../helpers/index.js";
import { isInsideTaskScratchDirectory, resolveRuntimeTaskScratchDirectory } from "../helpers/task-scratch.js";
import type {
  PermissionDecisionResult,
  ExecuteToolsOptions,
  ExecuteToolsResult,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createMcpToolDisplay } from "../../tool/executor/result-display.js";
import { activeUnattendedTurnOrigin } from "../unattended-mode-latch.js";

export async function scheduleTools(
  this: AgentRuntimeInternal,
  toolCalls: ToolCall[],
): Promise<ToolSchedule> {
  const dependencies: ToolDependency[] = toolCalls.map((tc) => {
    const entry = this.registry.get(tc.name);
    const metadata = entry?.metadata;
    const sideEffectScope = entry?.permission?.sideEffectScope ?? metadata?.sideEffectScope;
    return {
      toolCallId: tc.id as ToolCallId,
      toolName: tc.name,
      dependsOn: [],
      readOnly:
        metadata?.readOnly === undefined
          ? undefined
          : metadata.readOnly && sideEffectScope === "none",
      destructive: metadata?.destructive,
      concurrentSafe: metadata?.concurrentSafe,
      sideEffectScope,
    };
  });

  return this.toolScheduler.schedule(dependencies);
}

export async function executeTools(
  this: AgentRuntimeInternal,
  toolCalls: ToolCall[],
  schedule: ToolSchedule,
  options?: ExecuteToolsOptions,
): Promise<ExecuteToolsResult> {
  const executableCalls: ExecutableToolCall[] = toolCalls.map((tc) => ({
    id: tc.id,
    name: tc.name,
    input: tc.input,
  }));
  const traceContext = options?.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  const events: SessionEvent[] = [];
  // A Git step checkpoint still being written must hold the files before this batch (row 3408).
  await awaitGitStepCheckpoints(this);

  this.logger?.debug("executeTools: executing schedule", {
    toolCalls: executableCalls.length,
    parallelGroups: schedule.parallelGroups.length,
  });

  // The active turn's unattended origin also covers a queued remote message and a remote guide (row #3453).
  const turnOrigin = options?.turnOrigin && options.turnOrigin !== "human-interactive" ? options.turnOrigin : (activeUnattendedTurnOrigin(this) ?? options?.turnOrigin);
  const generator = this.executor.executeSchedule(executableCalls, schedule, {
    automationTurn: options?.automationTurn,
    ...(turnOrigin ? { turnOrigin } : {}),
    signal: options?.signal,
    traceContext,
    subagentModelOverride: options?.subagentModelOverride,
    model: options?.model,
    offeredToolNames: options?.offeredToolNames,
  });
  let results: ToolExecutionResult[] = [];

  while (true) {
    const next = await generator.next();
    if (next.done) {
      results = next.value;
      break;
    }

    if (next.value.type === "batch_start") {
      await options?.onBatchStart?.(next.value.toolCallIds);
      continue;
    }

    if (next.value.type === "batch_complete") {
      const batchResults = next.value.results;
      const batchCompleteEvent = this.createEvent(
        SessionEventType.ToolBatchComplete,
        {
          toolCallIds: batchResults.map((result) => result.toolCallId as ToolCallId),
          successCount: batchResults.filter((result) => result.success).length,
          errorCount: batchResults.filter((result) => !result.success).length,
        },
        traceContext,
      );
      await this.appendEvent(batchCompleteEvent, traceContext);
      events.push(batchCompleteEvent);
    }
  }

  this.logger?.debug("executeTools: completed", { resultCount: results.length });
  return { results, events };
}

export async function emitToolScheduledEvents(
  this: AgentRuntimeInternal,
  toolCalls: ToolCall[],
  schedule: ToolSchedule,
  assistantMessageId: MessageId,
  traceContext: TraceContext,
): Promise<SessionEvent[]> {
  const events: SessionEvent[] = [];
  const toolCallById = new Map(toolCalls.map((toolCall) => [toolCall.id, toolCall]));

  for (const item of schedule.items) {
    const toolCall = toolCallById.get(item.toolCallId as string);
    if (!toolCall) continue;
    if (toolCall.name.trim().length === 0) {
      // Repeat the empty name to a normal string scheduled The incident, will occur identity collision with the legal same name tool.
      // The empty name is needed registry-miss result Complete the model recovery, not creating the product tool life cycle.
      continue;
    }
    const event = this.createEvent(
      SessionEventType.ToolCallScheduled,
      {
        toolCallId: item.toolCallId,
        assistantMessageId,
        toolName: toolCall.name,
        input: toolCall.input,
        dependencies: item.dependencies,
        parallelGroupIndex: findParallelGroupIndex(schedule, item.toolCallId),
        canRunParallel: item.canRunParallel,
        // MCP The name comes from registry discovery, Not synthesized provider tool name.
        // in scheduled Stage of carrying, guaranteed pending/permission/running/stop The entire life cycle can be displayed.
        display: createMcpToolDisplay(this.registry.getMetadata(toolCall.name)?.mcpPresentation),
        schedule: {
          parallelGroups: schedule.parallelGroups,
          executionOrder: schedule.executionOrder,
        },
      },
      traceContext,
    );
    await this.appendEvent(event, traceContext);
    events.push(event);
  }

  return events;
}

export async function emitFileMutationCheckpoint(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    messageId: MessageId;
    result: ToolExecutionResult;
    toolMessageId?: MessageId;
    traceContext: TraceContext;
  },
): Promise<void> {
  if (!this.artifactStore) return;

  const single = getFileMutationCheckpointCandidate(options.result.output);
  const ordinary =
    getMultiFileMutationCheckpointCandidates(options.result.output) ?? (single ? [single] : undefined);
  const explicitHistory = checkpointHistoryForResult(options.result);
  const transactions = explicitHistory?.length
    ? explicitHistory
        .map((entry) => ({
          reason: entry.reason,
          candidates: getMultiFileMutationCheckpointCandidates({ checkpointFiles: entry.checkpointFiles }),
        }))
        .filter((entry): entry is { reason: string; candidates: NonNullable<typeof entry.candidates> } => Boolean(entry.candidates))
    : options.result.success && ordinary
      ? [{ reason: "tool_output", candidates: ordinary }]
      : [];
  if (transactions.length === 0) return;

  try {
    for (const transaction of transactions) {
      throwIfTurnAborted(options.abortSignal);
      const artifact = await this.artifactStore.writeToolResultArtifact(
        {
          sessionId: this.sessionId,
          turnId: options.traceContext.turnId,
          toolCallId: options.result.toolCallId,
          toolName: options.result.toolName,
          content: stringifyWorkspaceCheckpointArtifact(transaction.candidates, options.result),
          contentType: WORKSPACE_CHECKPOINT_CONTENT_TYPE,
          retention: "session",
          trace: options.traceContext,
        },
        { signal: options.abortSignal },
      );
      throwIfTurnAborted(options.abortSignal);

      const event = this.createEvent(
        SessionEventType.CheckpointCreated,
        {
          checkpointId: `checkpoint_${crypto.randomUUID()}`,
          messageId: options.messageId,
          targetMessageId: options.messageId,
          toolMessageId: options.toolMessageId,
          scope: RewindScope.Workspace,
          snapshotRef: artifact.uri,
          diffRef: artifact.uri,
          fileCount: transaction.candidates.length,
        },
        options.traceContext,
      );
      await this.appendEvent(event, options.traceContext);
      options.events.push(event);
      // Scratch writes stay out of the turn's change summary (specs/task-scratch.md, "Changes").
      const scratchDirectory = resolveRuntimeTaskScratchDirectory(this);
      for (const candidate of transaction.candidates) {
        if (isInsideTaskScratchDirectory(candidate.filePath, scratchDirectory)) continue;
        recordTurnFileChange(this.currentTurnFileChanges, {
          afterContent: candidate.content,
          beforeContent: candidate.originalFile,
          path: candidate.filePath,
          structuredPatch: candidate.structuredPatch,
          toolName: options.result.toolName,
        });
      }

      this.logger?.debug("Workspace checkpoint created", {
        ...traceContextToLogContext(options.traceContext),
        event: "checkpoint.created",
        fileCount: transaction.candidates.length,
        module: "core.runtime",
        reason: transaction.reason,
        status: "completed",
        toolCallId: options.result.toolCallId,
        toolName: options.result.toolName,
      });
    }
  } catch (error) {
    if (isTurnCancellationError(error, options.abortSignal)) {
      throw createTurnCancelledError(error);
    }

    this.logger?.warn("Workspace checkpoint creation failed", {
      ...traceContextToLogContext(options.traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "checkpoint.create.failed",
      module: "core.runtime",
      status: "failed",
      toolCallId: options.result.toolCallId,
      toolName: options.result.toolName,
    });
  }
}

function checkpointHistoryForResult(result: ToolExecutionResult): Array<{
  reason: string;
  checkpointFiles: unknown[];
}> | undefined {
  if (result.checkpointHistory?.length) return result.checkpointHistory;
  const output = result.output;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return undefined;
  const history = (output as { checkpointHistory?: unknown }).checkpointHistory;
  if (!Array.isArray(history)) return undefined;
  return history.filter(
    (entry): entry is { reason: string; checkpointFiles: unknown[] } =>
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof (entry as { reason?: unknown }).reason === "string" &&
      Array.isArray((entry as { checkpointFiles?: unknown }).checkpointFiles),
  );
}

export async function emitPermissionRequest(
  this: AgentRuntimeInternal,
  toolCallId: ToolCallId,
  toolName: string,
  riskLevel: string,
): Promise<void> {
  const traceContext = getCurrentTraceContext() ?? this.rootTraceContext;
  const event = this.createEvent(
    SessionEventType.PermissionRequested,
    {
      toolCallId,
      toolName,
      riskLevel: riskLevel as "low" | "medium" | "high" | "critical",
      reason: `Tool ${toolName} requires approval`,
      input: {},
    },
    traceContext,
  );
  await this.appendEvent(event, traceContext);
}

export async function resolvePermission(
  this: AgentRuntimeInternal,
  toolCallId: ToolCallId,
  decision: PermissionDecisionResult,
): Promise<void> {
  const brokerResult: PermissionBrokerResult = {
    decision: decision.allowed ? "allow" : "deny",
    reason: decision.reason,
    modifiedInput: decision.modifiedInput,
    permissionUpdates: decision.permissionUpdates,
    resolvedAt: new Date(),
  };

  if (isResolvablePermissionBroker(this.permissionBroker)) {
    const resolved = this.permissionBroker.resolvePermission(toolCallId, brokerResult);
    if (resolved) return;
  }

  const traceContext = getCurrentTraceContext() ?? this.rootTraceContext;
  const event = this.createEvent(
    SessionEventType.PermissionResolved,
    {
      toolCallId,
      decision: brokerResult.decision,
      reason: brokerResult.reason,
      modifiedInput: brokerResult.modifiedInput,
    },
    traceContext,
  );
  await this.appendEvent(event, traceContext);
}
