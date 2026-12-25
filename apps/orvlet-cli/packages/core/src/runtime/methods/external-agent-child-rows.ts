// Runtime-owned lifecycle for provider-reported subagents, task tool kinds, native child sessions,
// and child batches on the parent task's timeline (specs/external-agents.md, row 3103).
// Never synthesizes an Orvlet child session or SubagentSpawned event; settles incomplete records
// explicitly and ignores stale updates after terminal settlement.
import type { ExternalAgentChildState } from "@orvlet/contracts";
import {
  boundedExternalChildText,
  externalAgentChildRecordSchema,
  EXTERNAL_AGENT_CHILD_TOOL_NAME,
  MAX_EXTERNAL_AGENT_CHILD_ID_CHARS,
  MAX_EXTERNAL_AGENT_CHILD_ROLE_CHARS,
  MAX_EXTERNAL_AGENT_CHILD_STEPS,
  type ExternalAgentChildRecord,
  type ExternalAgentChildRecordStatus,
} from "@orvlet/shared/external-agent-children";
import { SessionEventType, createPartId } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type {
  AssistantStep,
  ExternalAgentTimelineContext,
  ToolRow,
} from "./external-agent-timeline-types.js";
import { externalAgentToolCallId, type ExternalAgentToolOutcome } from "./external-agent-tool-mapping.js";

export interface TrackedExternalChildRow {
  row: ToolRow;
  record: ExternalAgentChildRecord;
  terminal: boolean;
}

export interface ExternalChildRowCallbacks {
  ensureStep(): Promise<AssistantStep>;
  closeLane(): Promise<void>;
  startRow(row: ToolRow): Promise<void>;
  completeRow(row: ToolRow, outcome: ExternalAgentToolOutcome): Promise<void>;
  persistRow(row: ToolRow, outcome: ExternalAgentToolOutcome): Promise<void>;
  emit(type: SessionEventType, payload: unknown): Promise<void>;
  incrementToolCallCount(): void;
}

function recordStatusFromState(status: ExternalAgentChildState["status"]): ExternalAgentChildRecordStatus {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "incomplete":
      return "incomplete";
  }
}

function isTerminalStatus(status: ExternalAgentChildRecordStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "incomplete" ||
    status === "cancelled"
  );
}

function normalizeChildRecord(
  child: ExternalAgentChildState,
  context: ExternalAgentTimelineContext,
): ExternalAgentChildRecord | null {
  if (!child || typeof child !== "object") return null;
  const childId = typeof child.id === "string" ? child.id : "";
  const rawChildId =
    typeof child.rawChildId === "string" && child.rawChildId.trim()
      ? child.rawChildId
      : childId;
  if (!childId || !rawChildId) return null;

  let status = recordStatusFromState(child.status);
  const rawSteps = Array.isArray(child.steps) ? child.steps : [];
  const validSteps = rawSteps
    .filter((s) => s && typeof s.id === "string" && s.id.trim() && typeof s.title === "string" && s.title.trim())
    .map((s) => ({
      id: s.id,
      title: boundedExternalChildText(s.title),
      status: s.status,
      ...(typeof s.detail === "string" && s.detail.trim() ? { detail: boundedExternalChildText(s.detail) } : {}),
    }));
  const stepsTruncated = child.stepsTruncated === true || validSteps.length > MAX_EXTERNAL_AGENT_CHILD_STEPS;
  const steps = validSteps.slice(0, MAX_EXTERNAL_AGENT_CHILD_STEPS);

  const explicitResult =
    (status === "completed" || status === "failed") &&
    typeof child.result === "string" &&
    child.result.trim().length > 0
      ? boundedExternalChildText(child.result)
      : undefined;

  if (status === "completed" && !explicitResult) status = "incomplete";

  const incompleteReason =
    typeof child.incompleteReason === "string" && child.incompleteReason.trim()
      ? boundedExternalChildText(child.incompleteReason)
      : status === "incomplete"
        ? `${context.agentTitle} ended this child task without reporting a final result.`
        : undefined;

  const parsed = externalAgentChildRecordSchema.safeParse({
    externalChild: true,
    childId,
    rawChildId,
    ...(typeof child.nativeSessionId === "string" && child.nativeSessionId.trim()
      ? { nativeSessionId: child.nativeSessionId }
      : {}),
    ...(typeof child.parentToolCallId === "string" && child.parentToolCallId.trim()
      ? { parentToolCallId: child.parentToolCallId }
      : {}),
    ...(typeof child.batchId === "string" && child.batchId.trim()
      ? { batchId: child.batchId }
      : {}),
    ...(typeof child.batchIndex === "number" && Number.isInteger(child.batchIndex) && child.batchIndex >= 0
      ? { batchIndex: child.batchIndex }
      : {}),
    ...(typeof child.batchSize === "number" && Number.isInteger(child.batchSize) && child.batchSize > 0
      ? { batchSize: child.batchSize }
      : {}),
    sourceKind:
      child.sourceKind === "native_child_session" || child.sourceKind === "batch"
        ? child.sourceKind
        : "task_tool",
    provenance: {
      agentId: boundedExternalChildText(context.ai.id, MAX_EXTERNAL_AGENT_CHILD_ID_CHARS),
      agentTitle: boundedExternalChildText(context.agentTitle, MAX_EXTERNAL_AGENT_CHILD_ROLE_CHARS),
      ...(context.ai.integration
        ? { integration: boundedExternalChildText(context.ai.integration, MAX_EXTERNAL_AGENT_CHILD_ID_CHARS) }
        : {}),
      ...(context.ai.modelId
        ? { model: boundedExternalChildText(context.ai.modelId, MAX_EXTERNAL_AGENT_CHILD_ID_CHARS) }
        : {}),
    },
    ...(typeof child.role === "string" && child.role.trim()
      ? { role: boundedExternalChildText(child.role, MAX_EXTERNAL_AGENT_CHILD_ROLE_CHARS) }
      : {}),
    ...(typeof child.title === "string" && child.title.trim()
      ? { title: boundedExternalChildText(child.title) }
      : {}),
    ...(typeof child.prompt === "string" && child.prompt.trim()
      ? { prompt: boundedExternalChildText(child.prompt) }
      : {}),
    status,
    steps,
    ...(stepsTruncated ? { stepsTruncated: true } : {}),
    ...(explicitResult ? { result: explicitResult } : {}),
    ...(incompleteReason ? { incompleteReason } : {}),
  });
  return parsed.success ? parsed.data : null;
}

function toInputRecord(record: ExternalAgentChildRecord): Record<string, unknown> {
  return { ...record };
}

async function upsertScheduledInput(
  row: ToolRow,
  callbacks: ExternalChildRowCallbacks,
): Promise<void> {
  await callbacks.emit(SessionEventType.ToolCallScheduled, {
    toolCallId: row.id,
    assistantMessageId: row.messageId,
    toolName: row.toolName,
    input: row.input,
    schedule: { parallelGroups: [[row.id]], executionOrder: [row.id] },
  });
}

export async function applyExternalAgentChildUpdate(
  runtime: AgentRuntimeInternal,
  context: ExternalAgentTimelineContext,
  children: Map<string, TrackedExternalChildRow>,
  child: ExternalAgentChildState,
  callbacks: ExternalChildRowCallbacks,
): Promise<void> {
  let normalized = normalizeChildRecord(child, context);
  if (!normalized) return;

  const existing = children.get(normalized.childId);
  // Stale fence: once settled in a terminal state, late updates cannot overwrite the child record.
  if (existing?.terminal) return;
  if (existing) {
    const steps = new Map(existing.record.steps.map((step) => [step.id, step]));
    for (const step of normalized.steps) steps.set(step.id, step);
    normalized = { ...existing.record, ...normalized,
      steps: [...steps.values()].slice(0, MAX_EXTERNAL_AGENT_CHILD_STEPS),
      ...(steps.size > MAX_EXTERNAL_AGENT_CHILD_STEPS ? { stepsTruncated: true } : {}),
    };
  }


  let tracked = existing;
  if (!tracked) {
    const step = await callbacks.ensureStep();
    await callbacks.closeLane();
    step.hasTools = true;
    const row: ToolRow = {
      id: externalAgentToolCallId(String(context.turnId), `child:${normalized.childId}`),
      partId: createPartId(),
      messageId: step.messageId,
      declarationIndex: step.declarationIndex++,
      toolName: EXTERNAL_AGENT_CHILD_TOOL_NAME,
      input: toInputRecord(normalized),
      done: false,
    };
    callbacks.incrementToolCallCount();
    await runtime.persistPart(
      {
        id: row.partId,
        sessionID: runtime.sessionId,
        messageID: row.messageId,
        type: "tool",
        callID: row.id,
        declarationIndex: row.declarationIndex,
        tool: row.toolName,
        state: { status: "pending", input: row.input, raw: "" },
      },
      context.traceContext,
    );
    await upsertScheduledInput(row, callbacks);
    tracked = { row, record: normalized, terminal: false };
    children.set(normalized.childId, tracked);
  } else {
    tracked.record = normalized;
    tracked.row.input = toInputRecord(normalized);
  }

  if (normalized.status === "running" || normalized.status === "pending") {
    await callbacks.startRow(tracked.row);
    if (existing) {
      await runtime.persistPart(
        {
          id: tracked.row.partId,
          sessionID: runtime.sessionId,
          messageID: tracked.row.messageId,
          type: "tool",
          callID: tracked.row.id,
          declarationIndex: tracked.row.declarationIndex,
          tool: tracked.row.toolName,
          state: {
            status: "running",
            input: tracked.row.input,
            title: tracked.row.toolName,
            metadata: {},
            time: { start: tracked.row.startedAt ?? Date.now() },
          },
        },
        context.traceContext,
      );
      await upsertScheduledInput(tracked.row, callbacks);
    }
    return;
  }

  if (isTerminalStatus(normalized.status)) {
    tracked.terminal = true;
    if (existing) {
      await upsertScheduledInput(tracked.row, callbacks);
    }
    await callbacks.completeRow(tracked.row, {
      success: normalized.status === "completed",
      output: JSON.stringify(normalized),
    });
  }
}

export async function settleOpenExternalAgentChildren(
  context: ExternalAgentTimelineContext,
  children: Map<string, TrackedExternalChildRow>,
  outcome: "success" | "cancelled" | "error",
  callbacks: ExternalChildRowCallbacks,
): Promise<void> {
  for (const tracked of children.values()) {
    if (tracked.terminal || tracked.row.done) continue;
    tracked.terminal = true;
    if (outcome === "cancelled") {
      const settled: ExternalAgentChildRecord = {
        ...tracked.record,
        status: "cancelled",
        incompleteReason: "Stopped.",
      };
      tracked.record = settled;
      tracked.row.input = toInputRecord(settled);
      tracked.row.done = true;
      await upsertScheduledInput(tracked.row, callbacks);
      await callbacks.emit(SessionEventType.ToolCallError, {
        toolCallId: tracked.row.id,
        error: { type: "tool_cancelled", code: "TOOL_CANCELLED", message: "Stopped." },
      });
      await callbacks.persistRow(tracked.row, { success: false, output: JSON.stringify(settled) });
    } else {
      const settled: ExternalAgentChildRecord = {
        ...tracked.record,
        status: "incomplete",
        incompleteReason:
          tracked.record.incompleteReason ??
          `${context.agentTitle} did not report a final result before the turn ended.`,
      };
      tracked.record = settled;
      tracked.row.input = toInputRecord(settled);
      await upsertScheduledInput(tracked.row, callbacks);
      await callbacks.completeRow(tracked.row, {
        success: false,
        output: JSON.stringify(settled),
      });
    }
  }
}
