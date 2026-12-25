// Maps Codex `app-server` collaboration / subagent thread items (`collabAgentToolCall`,
// `collabToolCall`, `subagent`, `agentTask`) to read-only child timeline updates (row 3103).
import type {
  ExternalAgentChildState,
  ExternalAgentChildStatus,
  ExternalAgentChildStep,
} from "@orvlet/contracts";
import { MAX_EXTERNAL_AGENT_CHILD_STEPS } from "@orvlet/shared/external-agent-children";
import { asRecord } from "./acp-wire.js";

const CODEX_CHILD_ITEM_TYPES = new Set([
  "collabAgentToolCall",
  "collabToolCall",
  "subagent",
  "agentTask",
]);

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const next = value.trim();
  return next.length > 0 ? next : undefined;
}

function codexChildStatus(value: unknown, fallback: ExternalAgentChildStatus): ExternalAgentChildStatus {
  switch (value) {
    case "pending":
    case "pendingInit":
      return "pending";
    case "inProgress":
    case "in_progress":
    case "running":
      return "in_progress";
    case "completed":
      return "completed";
    case "failed":
    case "errored":
    case "declined":
      return "failed";
    case "incomplete":
    case "interrupted":
    case "shutdown":
    case "notFound":
      return "incomplete";
    default:
      return fallback;
  }
}

function parseCodexSteps(raw: unknown): { steps: ExternalAgentChildStep[]; truncated: boolean } {
  if (!Array.isArray(raw)) return { steps: [], truncated: false };
  const steps: ExternalAgentChildStep[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = asRecord(raw[index]);
    const title = trimmed(entry.title) ?? trimmed(entry.summary) ?? trimmed(entry.command) ?? trimmed(entry.step);
    if (!title) continue;
    const status =
      entry.status === "completed"
        ? "completed"
        : entry.status === "failed" || entry.status === "errored"
          ? "failed"
          : entry.status === "pending"
            ? "pending"
            : "running";
    const detail = trimmed(entry.detail) ?? trimmed(entry.output);
    steps.push({
      id: wireId(entry.id) ?? `step-${index + 1}`,
      title,
      status,
      ...(detail ? { detail } : {}),
    });
  }
  if (steps.length > MAX_EXTERNAL_AGENT_CHILD_STEPS) {
    return { steps: steps.slice(0, MAX_EXTERNAL_AGENT_CHILD_STEPS), truncated: true };
  }
  return { steps, truncated: false };
}

export function codexItemToChildStates(raw: unknown): ExternalAgentChildState[] | null {
  const item = asRecord(raw);
  const id = wireId(item.id);
  const type = trimmed(item.type);
  if (!id || !type || !CODEX_CHILD_ITEM_TYPES.has(type)) return null;

  // Collaboration tool completion is not child completion.
  const baseStatus: ExternalAgentChildStatus = "in_progress";
  const prompt = trimmed(item.prompt) ?? trimmed(asRecord(item.arguments).prompt);
  const role =
    trimmed(item.role) ??
    trimmed(item.agentRole) ??
    trimmed(item.agentType) ??
    trimmed(asRecord(item.arguments).role);
  const title = trimmed(item.title) ?? trimmed(item.tool);
  const receiverIds = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.map(wireId).filter((v): v is string => Boolean(v))
    : [];
  const agentsStates = asRecord(item.agentsStates);

  if (receiverIds.length > 1) {
    return receiverIds.map((threadId, index) => {
      const threadState = asRecord(agentsStates[threadId]);
      const childStatus = codexChildStatus(threadState.status, baseStatus);
      const stepsInfo = parseCodexSteps(threadState.steps ?? item.steps);
      const message = trimmed(threadState.message) ?? trimmed(threadState.result);
      const childRole = trimmed(threadState.role) ?? role;
      return {
        id: threadId,
        rawChildId: threadId,
        nativeSessionId: threadId,
        parentToolCallId: id,
        batchId: id,
        batchIndex: index,
        batchSize: receiverIds.length,
        sourceKind: "batch",
        ...(childRole ? { role: childRole } : {}),
        ...(title ? { title } : {}),
        ...((trimmed(threadState.prompt) ?? prompt) ? { prompt: trimmed(threadState.prompt) ?? prompt } : {}),
        status: childStatus,
        steps: stepsInfo.steps,
        ...(stepsInfo.truncated ? { stepsTruncated: true } : {}),
        ...((childStatus === "completed" || childStatus === "failed") && message ? { result: message } : {}),
      };
    });
  }

  const singleThreadId = receiverIds[0] ?? wireId(item.receiverThreadId) ?? wireId(item.childThreadId);
  const singleState = singleThreadId ? asRecord(agentsStates[singleThreadId]) : {};
  const status = codexChildStatus(singleState.status, baseStatus);
  const stepsInfo = parseCodexSteps(singleState.steps ?? item.steps);
  const result =
    status === "completed" || status === "failed"
      ? trimmed(singleState.message) ?? trimmed(singleState.result) ?? trimmed(item.result) ?? trimmed(item.output)
      : undefined;

  return [
    {
      id: singleThreadId ?? id,
      rawChildId: singleThreadId ?? id,
      ...(singleThreadId ? { nativeSessionId: singleThreadId } : {}),
      parentToolCallId: id,
      sourceKind: singleThreadId ? "native_child_session" : "task_tool",
      ...(trimmed(singleState.role) ?? role ? { role: (trimmed(singleState.role) ?? role)! } : {}),
      ...(title ? { title } : {}),
      ...(prompt ? { prompt } : {}),
      status,
      steps: stepsInfo.steps,
      ...(stepsInfo.truncated ? { stepsTruncated: true } : {}),
      ...(result ? { result } : {}),
    },
  ];
}

/** Opaque protocol IDs are never normalized or derived from display text. */
function wireId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
