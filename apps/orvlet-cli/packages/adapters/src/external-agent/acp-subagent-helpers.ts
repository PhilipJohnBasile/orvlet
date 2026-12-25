// Pure field, status, step, and state-merging helpers for ACP child task extraction
// (specs/external-agents.md, "Provider-reported child tasks (row 3103)").
import type {
  ExternalAgentChildState,
  ExternalAgentChildStatus,
  ExternalAgentChildStep,
  ExternalAgentChildStepStatus,
  ExternalAgentToolCallState,
} from "@orvlet/contracts";
import { MAX_EXTERNAL_AGENT_CHILD_STEPS } from "@orvlet/shared/external-agent-children";
import { asRecord, contentBlockText } from "./acp-wire.js";

export const CHILD_UPDATE_TYPES = new Set([
  "subagent_update",
  "subagent_session",
  "child_session_update",
  "child_session",
  "task_update",
  "subagent",
]);

const TASK_RAW_KINDS = new Set(["task", "subagent", "agent", "batch", "delegate"]);

export const TASK_TOOL_NAMES = new Set([
  "agent",
  "task",
  "subagent",
  "invoke_subagent",
  "delegate_task",
  "spawn_agent",
  "spawn_agents",
  "run_subagent",
  "dispatch_agent",
  "batch_tasks",
]);

export function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function childStatusOf(value: unknown, fallback: ExternalAgentChildStatus): ExternalAgentChildStatus {
  switch (value) {
    case "pending":
    case "queued":
    case "waiting":
      return "pending";
    case "in_progress":
    case "running":
    case "working":
    case "active":
      return "in_progress";
    case "completed":
    case "succeeded":
    case "success":
    case "done":
      return "completed";
    case "failed":
    case "error":
    case "errored":
    case "rejected":
      return "failed";
    case "incomplete":
    case "partial":
    case "interrupted":
    case "abandoned":
    case "timed_out":
    case "cancelled":
    case "canceled":
      return "incomplete";
    default:
      return fallback;
  }
}

export function stepStatusOf(value: unknown): ExternalAgentChildStepStatus {
  switch (value) {
    case "pending":
    case "queued":
    case "waiting":
      return "pending";
    case "completed":
    case "succeeded":
    case "success":
    case "done":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "incomplete":
    case "partial":
      return "incomplete";
    default:
      return "incomplete";
  }
}

export function parseReportedSteps(rawSteps: unknown): { steps: ExternalAgentChildStep[]; truncated: boolean } {
  if (!Array.isArray(rawSteps)) return { steps: [], truncated: false };
  const parsed: ExternalAgentChildStep[] = [];
  for (let index = 0; index < rawSteps.length; index += 1) {
    const item = rawSteps[index];
    if (typeof item === "string" && item.trim()) {
      parsed.push({ id: `step-${index + 1}`, title: item.trim(), status: "incomplete" });
      continue;
    }
    if (!isObjectRecord(item)) continue;
    const title =
      trimmedString(item.title) ??
      trimmedString(item.summary) ??
      trimmedString(item.description) ??
      trimmedString(item.tool) ??
      trimmedString(item.name) ??
      trimmedString(item.step);
    if (!title) continue;
    const id =
      wireId(item.id) ??
      wireId(item.stepId) ??
      wireId(item.toolCallId) ??
      `step-${index + 1}`;
    const detail = trimmedString(item.detail) ?? trimmedString(item.output) ?? trimmedString(item.text);
    parsed.push({
      id,
      title,
      status: stepStatusOf(item.status),
      ...(detail ? { detail } : {}),
    });
  }
  if (parsed.length > MAX_EXTERNAL_AGENT_CHILD_STEPS) {
    return { steps: parsed.slice(0, MAX_EXTERNAL_AGENT_CHILD_STEPS), truncated: true };
  }
  return { steps: parsed, truncated: false };
}

function mergeStepLists(
  existing: readonly ExternalAgentChildStep[],
  incoming: readonly ExternalAgentChildStep[],
): { steps: ExternalAgentChildStep[]; truncated: boolean } {
  const byId = new Map<string, ExternalAgentChildStep>();
  for (const step of existing) byId.set(step.id, step);
  for (const step of incoming) {
    const prev = byId.get(step.id);
    byId.set(step.id, prev ? { ...prev, ...step } : step);
  }
  const merged = [...byId.values()];
  if (merged.length > MAX_EXTERNAL_AGENT_CHILD_STEPS) {
    return { steps: merged.slice(0, MAX_EXTERNAL_AGENT_CHILD_STEPS), truncated: true };
  }
  return { steps: merged, truncated: false };
}

export function pickRole(record: Record<string, unknown>, meta?: Record<string, unknown>): string | undefined {
  return (
    trimmedString(record.role) ??
    trimmedString(record.Role) ??
    trimmedString(record.subagent_type) ??
    trimmedString(record.subagentType) ??
    trimmedString(record.agentType) ??
    trimmedString(record.agent_type) ??
    trimmedString(record.agent) ??
    trimmedString(record.typeName) ??
    trimmedString(record.TypeName) ??
    (meta
      ? trimmedString(meta.role) ?? trimmedString(meta.subagentType) ?? trimmedString(meta.agentType)
      : undefined)
  );
}

export function pickPrompt(record: Record<string, unknown>, meta?: Record<string, unknown>): string | undefined {
  return (
    trimmedString(record.prompt) ??
    trimmedString(record.Prompt) ??
    trimmedString(record.task) ??
    trimmedString(record.instructions) ??
    (meta ? trimmedString(meta.prompt) ?? trimmedString(meta.task) : undefined)
  );
}

export function pickNativeSessionId(
  record: Record<string, unknown>,
  output: Record<string, unknown>,
  meta?: Record<string, unknown>,
): string | undefined {
  return (
    wireId(output.childSessionId) ??
    wireId(output.subagentSessionId) ??
    wireId(output.sessionId) ??
    wireId(output.threadId) ??
    wireId(record.childSessionId) ??
    wireId(record.subagentSessionId) ??
    wireId(record.threadId) ??
    (meta
      ? wireId(meta.childSessionId) ??
        wireId(meta.subagentSessionId) ??
        wireId(meta.sessionId) ??
        wireId(meta.threadId)
      : undefined)
  );
}

export function pickExplicitResult(
  outputRaw: unknown,
  contentTexts: readonly string[],
): string | undefined {
  if (typeof outputRaw === "string" && outputRaw.trim()) return outputRaw.trim();
  if (isObjectRecord(outputRaw)) {
    const direct =
      trimmedString(outputRaw.result) ??
      trimmedString(outputRaw.finalResult) ??
      trimmedString(outputRaw.output) ??
      trimmedString(outputRaw.summary) ??
      trimmedString(outputRaw.response) ??
      trimmedString(outputRaw.message);
    if (direct) return direct;
    if (Array.isArray(outputRaw.content)) {
      const blocks = outputRaw.content.map(contentBlockText).filter((t) => t.trim().length > 0);
      if (blocks.length > 0) return blocks.join("\n").trim();
    }
  }
  const joined = contentTexts.map((t) => t.trim()).filter(Boolean).join("\n").trim();
  return joined || undefined;
}

export function findBatchEntries(
  input: Record<string, unknown>,
  output: Record<string, unknown>,
  meta?: Record<string, unknown>,
): unknown[] | undefined {
  for (const source of [output, input, meta ?? {}]) {
    for (const key of ["Subagents", "subagents", "children", "tasks", "agents"]) {
      if (Array.isArray(source[key]) && source[key].length > 0) {
        return source[key] as unknown[];
      }
    }
  }
  return undefined;
}

export function isTaskLikeToolCall(toolCall: ExternalAgentToolCallState): boolean {
  if (toolCall.rawKind && TASK_RAW_KINDS.has(toolCall.rawKind.toLowerCase())) return true;
  const normalizedTitle = toolCall.title.trim().toLowerCase();
  if (TASK_TOOL_NAMES.has(normalizedTitle)) return true;
  for (const prefix of ["task:", "subagent:", "agent:", "delegate:"]) {
    if (normalizedTitle.startsWith(prefix)) return true;
  }
  const input = asRecord(toolCall.rawInput);
  const output = asRecord(toolCall.rawOutput);
  const meta = toolCall.meta;
  const toolField = (
    trimmedString(input.tool) ??
    trimmedString(input.toolName) ??
    trimmedString(meta?.toolName) ??
    trimmedString(meta?.kind) ??
    ""
  ).toLowerCase();
  if (TASK_TOOL_NAMES.has(toolField) || TASK_RAW_KINDS.has(toolField)) return true;
  if (meta && (isObjectRecord(meta.subagent) || isObjectRecord(meta.childSession) || meta.isSubagent === true)) {
    return true;
  }
  if (
    pickNativeSessionId(input, output, meta) &&
    (pickRole(input, meta) !== undefined || pickPrompt(input, meta) !== undefined)
  ) {
    return true;
  }
  return findBatchEntries(input, output, meta) !== undefined;
}

export function mergeChildState(
  previous: ExternalAgentChildState | undefined,
  next: ExternalAgentChildState,
): ExternalAgentChildState {
  if (previous && ["completed", "failed", "incomplete"].includes(previous.status)) return previous;
  const mergedSteps = mergeStepLists(previous?.steps ?? [], next.steps);
  const truncated = Boolean(previous?.stepsTruncated || next.stepsTruncated || mergedSteps.truncated);
  return {
    id: next.id,
    rawChildId: next.rawChildId || previous?.rawChildId || next.id,
    sourceKind: next.sourceKind,
    ...((next.nativeSessionId ?? previous?.nativeSessionId)
      ? { nativeSessionId: next.nativeSessionId ?? previous?.nativeSessionId }
      : {}),
    ...((next.parentToolCallId ?? previous?.parentToolCallId)
      ? { parentToolCallId: next.parentToolCallId ?? previous?.parentToolCallId }
      : {}),
    ...((next.batchId ?? previous?.batchId) ? { batchId: next.batchId ?? previous?.batchId } : {}),
    ...(next.batchIndex !== undefined
      ? { batchIndex: next.batchIndex }
      : previous?.batchIndex !== undefined
        ? { batchIndex: previous.batchIndex }
        : {}),
    ...(next.batchSize !== undefined
      ? { batchSize: next.batchSize }
      : previous?.batchSize !== undefined
        ? { batchSize: previous.batchSize }
        : {}),
    ...((next.role ?? previous?.role) ? { role: next.role ?? previous?.role } : {}),
    ...((next.title ?? previous?.title) ? { title: next.title ?? previous?.title } : {}),
    ...((next.prompt ?? previous?.prompt) ? { prompt: next.prompt ?? previous?.prompt } : {}),
    status: next.status,
    steps: mergedSteps.steps,
    ...(truncated ? { stepsTruncated: true } : {}),
    ...((next.result ?? previous?.result) ? { result: next.result ?? previous?.result } : {}),
    ...((next.incompleteReason ?? previous?.incompleteReason)
      ? { incompleteReason: next.incompleteReason ?? previous?.incompleteReason }
      : {}),
  };
}

/** Opaque protocol IDs are never normalized or derived from display text. */
function wireId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
