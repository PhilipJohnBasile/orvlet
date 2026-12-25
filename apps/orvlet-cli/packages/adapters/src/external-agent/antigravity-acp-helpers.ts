// Capability-driven ACP helpers for Antigravity and other ACP agents that advertise
// native rewind, native goals, or Auto review (specs/external-agents.md, WS-2F).
// Strictly protocol-driven: never fabricates credentials or skips permission approvals.
import type {
  ExternalAgentGoalEventKind,
  ExternalAgentGoalState,
  ExternalAgentGoalStatus,
  ExternalAgentRollbackTarget,
  ExternalAgentSessionBranch,
} from "@orvlet/contracts";
import { JsonRpcResponseError, type JsonRpcPeer } from "./json-rpc-peer.js";

const MAX_GOAL_TEXT_CHARS = 500;
const MAX_TRACKED_GOALS = 128;

function asObj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function trimmedString(value: unknown, max = MAX_GOAL_TEXT_CHARS): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export interface AcpDepthCapabilities {
  canRewindSession: boolean;
  supportsNativeGoals: boolean;
  autoReviewSupported: boolean;
}

/** Reads rewind, native-goal, and Auto review capabilities from ACP `initialize` results. */
export function parseAcpDepthCapabilities(capabilitiesRecord: Record<string, unknown>): AcpDepthCapabilities {
  const sessionCapabilities = asObj(capabilitiesRecord.sessionCapabilities);
  const meta = asObj(capabilitiesRecord._meta);
  const antigravity = asObj(meta.antigravity);
  const canRewindSession =
    ("rewind" in sessionCapabilities &&
      sessionCapabilities.rewind !== null &&
      sessionCapabilities.rewind !== false) ||
    antigravity.rewind === true ||
    capabilitiesRecord.rewindSession === true;
  const supportsNativeGoals =
    antigravity.nativeGoals === true ||
    antigravity.goals === true ||
    capabilitiesRecord.nativeGoals === true;
  const autoReviewSupported =
    antigravity.autoReview === true ||
    antigravity.auto_review === true ||
    capabilitiesRecord.autoReview === true;
  return { canRewindSession, supportsNativeGoals, autoReviewSupported };
}

export function isAutoReviewOptionId(optionId: string): boolean {
  const normalized = optionId.trim().toLowerCase();
  return (
    normalized === "autoreview" ||
    normalized === "auto_review" ||
    normalized === "auto-review" ||
    normalized === "review.auto"
  );
}

export function isBooleanConfigOption(record: Record<string, unknown>): boolean {
  return record.type === "boolean" || typeof record.currentValue === "boolean";
}

export function normalizeBooleanOptionValue(raw: unknown): "on" | "off" {
  if (raw === true || raw === 1) return "on";
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "on" || lower === "1" || lower === "enabled" || lower === "yes") {
      return "on";
    }
  }
  return "off";
}

export function resolveBooleanWireValue(isBooleanWire: boolean, value: string): string | boolean {
  if (!isBooleanWire) return value;
  return normalizeBooleanOptionValue(value) === "on";
}

/**
 * Builds optional `session/new` `_meta` forwarding an explicitly selected Auto review choice
 * only when the connected ACP agent advertised Auto review capability.
 */
export function buildSessionMetaForOptions(
  capabilities: Pick<AcpDepthCapabilities, "autoReviewSupported">,
  selectedOptions?: Record<string, string>,
): Record<string, unknown> | undefined {
  if (!capabilities.autoReviewSupported || !selectedOptions) return undefined;
  for (const [optionId, rawValue] of Object.entries(selectedOptions)) {
    if (!isAutoReviewOptionId(optionId)) continue;
    const trimmed = rawValue.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    const wireValue =
      lower === "on" || lower === "true" || lower === "enabled"
        ? true
        : lower === "off" || lower === "false" || lower === "disabled"
          ? false
          : trimmed;
    return { antigravity: { autoReview: wireValue } };
  }
  return undefined;
}

const GOAL_UPDATE_KINDS = new Set([
  "goal_started",
  "goal_updated",
  "goal_completed",
  "goal_progress",
]);

function normalizeGoalStatus(
  raw: unknown,
  updateKind: string,
): ExternalAgentGoalStatus {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (lower === "completed" || lower === "done" || lower === "succeeded" || lower === "achieved") {
    return "completed";
  }
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "stopped" || lower === "cancelled" || lower === "canceled" || lower === "aborted") {
    return "stopped";
  }
  if (lower === "in_progress" || lower === "running" || lower === "working") return "in_progress";
  if (lower === "active" || lower === "started" || lower === "pending") return "active";
  if (updateKind === "goal_completed") return "completed";
  if (updateKind === "goal_updated" || updateKind === "goal_progress") return "in_progress";
  return "active";
}

/**
 * Extracts a bounded native goal progress event from an ACP `session/update`
 * (`goal_started`, `goal_updated`, `goal_completed`, `goal_progress`, or `_meta.antigravity.goal`).
 */
export function extractAcpGoalUpdate(
  update: Record<string, unknown>,
  seenGoalIds: Set<string>,
): ExternalAgentGoalState | undefined {
  const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  const metaGoal = asObj(asObj(asObj(update._meta).antigravity).goal);
  const hasMetaGoal = Object.keys(metaGoal).length > 0;
  if (!GOAL_UPDATE_KINDS.has(kind) && !hasMetaGoal) return undefined;

  const source = GOAL_UPDATE_KINDS.has(kind) ? update : metaGoal;
  const nestedGoal = asObj(source.goal);
  const objective =
    trimmedString(source.objective) ??
    trimmedString(nestedGoal.objective) ??
    trimmedString(source.title) ??
    trimmedString(nestedGoal.title) ??
    trimmedString(source.description) ??
    trimmedString(source.goal);
  if (!objective) return undefined;

  const goalId =
    trimmedString(source.goalId, 128) ??
    trimmedString(nestedGoal.goalId, 128) ??
    trimmedString(source.id, 128) ??
    trimmedString(nestedGoal.id, 128);
  const status = normalizeGoalStatus(source.status ?? nestedGoal.status, kind);
  const rawRounds = source.rounds ?? source.round ?? nestedGoal.rounds ?? nestedGoal.round;
  const rounds =
    typeof rawRounds === "number" && Number.isInteger(rawRounds) && rawRounds >= 0
      ? rawRounds
      : undefined;
  const reason =
    trimmedString(source.reason) ??
    trimmedString(nestedGoal.reason) ??
    trimmedString(source.summary);

  const trackKey = goalId ?? objective.slice(0, 128);
  const isTerminal = status === "completed" || status === "failed" || status === "stopped";
  let event: ExternalAgentGoalEventKind;
  if (kind === "goal_completed" || isTerminal) {
    event = "goal_completed";
  } else if (kind === "goal_started" || !seenGoalIds.has(trackKey)) {
    event = "goal_started";
  } else {
    event = "goal_updated";
  }
  if (seenGoalIds.size < MAX_TRACKED_GOALS) seenGoalIds.add(trackKey);

  return {
    event,
    ...(goalId ? { goalId } : {}),
    objective,
    status,
    ...(rounds !== undefined ? { rounds } : {}),
    ...(reason ? { reason } : {}),
  };
}

/** Executes a capability-gated ACP `session/rewind` with structured unsupported fallback. */
export async function executeAcpRewind(input: {
  peer: JsonRpcPeer;
  sessionId: string;
  capabilities: Pick<AcpDepthCapabilities, "canRewindSession">;
  target?: ExternalAgentRollbackTarget;
  title: string;
  hasActivePrompt: boolean;
  timeoutMs: number;
}): Promise<ExternalAgentSessionBranch> {
  const { peer, sessionId, capabilities, target, title, hasActivePrompt, timeoutMs } = input;
  if (hasActivePrompt) {
    return {
      native: false,
      reasonCode: "turn_active",
      message: `${title} cannot rewind while a turn is still running.`,
    };
  }
  if (!sessionId || !capabilities.canRewindSession) {
    return {
      native: false,
      reasonCode: "rewind_unsupported",
      message: `${title} does not support native rewind; it starts a fresh session.`,
    };
  }
  const params: Record<string, unknown> = {
    sessionId,
    ...(target?.checkpointId ? { checkpointId: target.checkpointId } : {}),
    ...(target?.keptMessageCount !== undefined ? { keptMessageCount: target.keptMessageCount } : {}),
    ...(target?.targetMessageId ? { targetMessageId: target.targetMessageId } : {}),
  };
  try {
    const result = asObj(await peer.request("session/rewind", params, { timeoutMs }));
    if (result.supported === false) {
      return {
        native: false,
        reasonCode: "rewind_unsupported",
        message: `${title} does not support native rewind; it starts a fresh session.`,
      };
    }
    const nextSessionId = trimmedString(result.sessionId, 256) ?? sessionId;
    return {
      native: true,
      acpSessionId: nextSessionId,
      message: `${title} rewound its native session.`,
    };
  } catch (error) {
    if (error instanceof JsonRpcResponseError) {
      if (error.code === -32601) {
        return {
          native: false,
          reasonCode: "rewind_unsupported",
          message: `${title} does not support native rewind; it starts a fresh session.`,
        };
      }
      if (
        error.code === -32602 ||
        /checkpoint.*not\s+found|unknown\s+checkpoint|invalid\s+checkpoint/iu.test(error.message)
      ) {
        return {
          native: false,
          reasonCode: "checkpoint_not_found",
          message: `${title} could not find the requested rewind checkpoint; it starts a fresh session.`,
        };
      }
      return {
        native: false,
        reasonCode: "protocol_error",
        message: `${title} could not rewind its session (${error.message}); it starts a fresh session.`,
      };
    }
    return {
      native: false,
      reasonCode: "protocol_error",
      message: `${title} could not rewind its session; it starts a fresh session.`,
    };
  }
}
