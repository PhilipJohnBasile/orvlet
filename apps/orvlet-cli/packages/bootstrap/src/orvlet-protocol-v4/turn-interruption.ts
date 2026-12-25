// Interrupted turns (specs/interrupted-turns.md). Pure detection over the stored transcript and the
// session's interruption entries: the last turn of the history is Interrupted when it ended without
// finishing (process ended, sleep, lost connection) and the user did not stop it, resume it or
// discard it. No I/O here; the owning agent reads the store and applies the result.

import type { AssistantErrorInfo, MessageWithParts } from "@orvlet/contracts";
import type { TurnInterruptionSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import {
  isCancelledToolPartState,
  isPersistedAssistantCancellation,
  isPersistedStreamRecoveryDiscard,
  isTurnBoundaryStarter,
} from "./transcript-hydration.js";

export const SESSION_ENTRY_TURN_INTERRUPTION = "runtime/turn_interruption";
export const TURN_INTERRUPTION_MAX_UNKNOWN_TOOL_CALLS = 20;

export type TurnInterruptionReason = TurnInterruptionSnapshotState["reason"];

/** A marker (the agent stopped a turn stalled by sleep) or a resolution (Resume / Discard). */
export type TurnInterruptionEntryData =
  | {
      kind: "marker";
      anchorMessageId: string;
      reason: TurnInterruptionReason;
      suspendedAtMs?: number;
      resumedAtMs?: number;
      /** Why the turn stopped, in the reporter's words (row 3107: an external agent's limit text). */
      failureDetail?: string;
    }
  | { kind: "resolution"; anchorMessageId: string; resolution: "resumed" | "discarded" };

export const TURN_INTERRUPTION_FAILURE_DETAIL_MAX = 500;

/** A stored failure detail, trimmed and bounded; undefined when absent or blank. */
function parseFailureDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, TURN_INTERRUPTION_FAILURE_DETAIL_MAX) : undefined;
}

// The same words the external-agent adapter treats as a subscription limit
// (`isSubscriptionLimit`, adapters claude-limit-message.ts): the adapter owns the wording and the
// readable reset time; this only decides whether a failed turn's message may be shown as its detail.
const FAILURE_LIMIT_PATTERN = /limit|quota|resets?/iu;

/**
 * The failure detail to carry for a turn that just failed (row 3107): an external agent's
 * `agent_error` whose message names a limit, quota or reset. The message is the adapter's own text
 * (a Unix reset time already made readable there). Anything else — an ordinary agent failure, the
 * built-in agent's provider rate limit, a malformed payload — yields undefined. Pure.
 */
export function failureDetailFromTurnErrorPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const error = (payload as Record<string, unknown>).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
  const record = error as Record<string, unknown>;
  if (record.code !== "agent_error") return undefined;
  const detail = parseFailureDetail(record.message);
  return detail && FAILURE_LIMIT_PATTERN.test(detail) ? detail : undefined;
}

export function parseTurnInterruptionEntryData(data: unknown): TurnInterruptionEntryData | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  const anchorMessageId = typeof record.anchorMessageId === "string" ? record.anchorMessageId : "";
  if (!anchorMessageId) return undefined;
  if (record.kind === "resolution") {
    return record.resolution === "resumed" || record.resolution === "discarded"
      ? { kind: "resolution", anchorMessageId, resolution: record.resolution }
      : undefined;
  }
  if (record.kind === "marker") {
    const reason = record.reason;
    if (reason !== "ended" && reason !== "sleep" && reason !== "network") return undefined;
    const failureDetail = parseFailureDetail(record.failureDetail);
    return {
      kind: "marker",
      anchorMessageId,
      reason,
      ...(typeof record.suspendedAtMs === "number" ? { suspendedAtMs: record.suspendedAtMs } : {}),
      ...(typeof record.resumedAtMs === "number" ? { resumedAtMs: record.resumedAtMs } : {}),
      ...(failureDetail ? { failureDetail } : {}),
    };
  }
  return undefined;
}

const NETWORK_ERROR_REASONS = new Set([
  "network_error",
  "timeout",
  "stream_idle_timeout",
  "stale_connection",
]);
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "model_request_timeout",
]);
const NETWORK_MESSAGE_PATTERN =
  /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETDOWN|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|socket hang up|fetch failed|network (error|connection)|connection (reset|refused|closed|lost|error)|other side closed|terminated|stream idle|timed out)\b/i;

/** A model request that failed because the connection to the model was lost. */
export function isNetworkAssistantError(error: AssistantErrorInfo): boolean {
  const data =
    error.data && typeof error.data === "object" && !Array.isArray(error.data)
      ? (error.data as Record<string, unknown>)
      : {};
  const strings = [data.reason, data.failureReason, data.retryReason, data.code, data.errorCode, data.causeCode]
    .filter((value): value is string => typeof value === "string");
  if (strings.some((value) => NETWORK_ERROR_REASONS.has(value) || NETWORK_ERROR_CODES.has(value))) return true;
  const statusCode = typeof data.statusCode === "number" ? data.statusCode : undefined;
  if (statusCode !== undefined) return false;
  const message = [data.message, data.underlyingErrorMessage, data.cause]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return NETWORK_MESSAGE_PATTERN.test(message);
}

function lastTurnStartIndex(messages: readonly MessageWithParts[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isTurnBoundaryStarter(messages[index]!)) return index;
  }
  return -1;
}

/** The message that started the last turn (the anchor of its interruption state). */
export function lastTurnAnchorMessageId(messages: readonly MessageWithParts[]): string | undefined {
  const start = lastTurnStartIndex(messages);
  return start < 0 ? undefined : String(messages[start]!.info.id);
}

function finiteMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function lastActivityMs(turn: readonly MessageWithParts[]): number {
  let latest = 0;
  for (const message of turn) {
    const time = message.info.time as { created?: number; completed?: number };
    latest = Math.max(latest, finiteMs(time.completed) ?? 0, finiteMs(time.created) ?? 0);
    for (const part of message.parts) {
      if (part.type === "tool" && "time" in part.state) {
        const time = part.state.time as { start?: number; end?: number };
        latest = Math.max(latest, finiteMs(time.end) ?? 0, finiteMs(time.start) ?? 0);
      }
      if (part.type === "reasoning") {
        latest = Math.max(latest, finiteMs(part.time?.end) ?? 0, finiteMs(part.time?.start) ?? 0);
      }
    }
  }
  return latest;
}

function toolTitle(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const key of ["description", "command", "file_path", "path", "url", "query"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      const text = value.trim().replace(/\s+/g, " ");
      return text.length > 120 ? `${text.slice(0, 117)}…` : text;
    }
  }
  return undefined;
}

const MAX_BACKGROUND_COMMANDS = 20;

const HISTORY_BOUNDARY_KINDS = new Set(["compact_summary", "rewind_notice", "fork_notice"]);

/** Index of the last compaction summary, rewind or fork notice; -1 without one. */
function lastHistoryBoundary(messages: readonly MessageWithParts[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const info = messages[index]!.info as { summary?: unknown; semantics?: { kind?: string } };
    if (info.summary === true || HISTORY_BOUNDARY_KINDS.has(info.semantics?.kind ?? "")) return index;
  }
  return -1;
}

/** A prompt the user wrote (not a background notice, reminder or other runtime message). */
function isRealUserPrompt(message: MessageWithParts): boolean {
  if (message.info.role !== "user") return false;
  const semantics = message.info.semantics;
  if (semantics) return semantics.origin === "real_user" && semantics.kind === "user_prompt";
  return message.info.synthetic !== true;
}

/**
 * Background Bash calls (`run_in_background`) started in the interrupted turn (from its anchor
 * message) whose completion notice is not in the transcript, newest first. A missing notice does
 * not prove the command still runs: the caller asks the live registry (specs/interrupted-turns.md).
 * Pure.
 */
export function findUnfinishedBackgroundCommands(
  messages: readonly MessageWithParts[],
  anchorMessageId?: string,
): Array<{ toolCallId: string; title?: string }> {
  const started: Array<{ toolCallId: string; title?: string }> = [];
  const noticeText: string[] = [];
  // Never before the last rewind or compaction point: calls before it belong to history the
  // conversation no longer has.
  const floor = lastHistoryBoundary(messages) + 1;
  let anchor = anchorMessageId ? messages.findIndex((message) => String(message.info.id) === anchorMessageId) : floor;
  // An anchor that is not in the stored messages: everything after that point.
  if (anchor < floor) anchor = floor;
  // A background notice continues the user's turn: start at the user's prompt it continues.
  while (anchor > floor && !isRealUserPrompt(messages[anchor]!)) anchor -= 1;
  for (const message of messages.slice(anchor)) {
    for (const part of message.parts) {
      if (part.type === "text") noticeText.push(part.text);
      if (part.type !== "tool" || part.tool !== "Bash" || part.state.status !== "completed") continue;
      const input = part.state.input as Record<string, unknown> | undefined;
      if (input?.run_in_background !== true) continue;
      const title = toolTitle(input);
      started.push({ toolCallId: part.callID, ...(title ? { title } : {}) });
    }
  }
  const notices = noticeText.join("\n");
  return started
    .filter((call) => !notices.includes(`<tool-use-id>${call.toolCallId}</tool-use-id>`))
    .reverse()
    .slice(0, MAX_BACKGROUND_COMMANDS);
}

export interface DetectTurnInterruptionInput {
  messages: readonly MessageWithParts[];
  entries?: readonly TurnInterruptionEntryData[];
}

/**
 * The Interrupted state of the last turn, or null. Pure; see the detection table in
 * specs/interrupted-turns.md.
 */
export function detectTurnInterruption(
  input: DetectTurnInterruptionInput,
): TurnInterruptionSnapshotState | null {
  const { messages } = input;
  const start = lastTurnStartIndex(messages);
  if (start < 0) return null;
  const anchorMessageId = String(messages[start]!.info.id);
  const entries = input.entries ?? [];
  if (entries.some((entry) => entry.kind === "resolution" && entry.anchorMessageId === anchorMessageId)) {
    return null;
  }
  const marker = [...entries]
    .reverse()
    .find((entry) => entry.kind === "marker" && entry.anchorMessageId === anchorMessageId);

  const turn = messages.slice(start);
  const assistants = turn.filter((message) => message.info.role === "assistant");
  const unknownToolCalls: TurnInterruptionSnapshotState["unknownToolCalls"] = [];
  let cancelledByUser = false;
  for (const assistant of assistants) {
    for (const part of assistant.parts) {
      if (part.type !== "tool") continue;
      const state = part.state;
      if (state.status === "pending" || state.status === "running") {
        const title = toolTitle(state.input);
        unknownToolCalls.push({
          toolCallId: part.callID,
          toolName: part.tool,
          ...(title ? { title } : {}),
        });
      } else if (state.status === "error" && isCancelledToolPartState(state)) {
        cancelledByUser = true;
      }
    }
  }
  const unknown = unknownToolCalls.slice(0, TURN_INTERRUPTION_MAX_UNKNOWN_TOOL_CALLS);
  const result = (
    reason: TurnInterruptionReason,
    pendingModelStep: boolean,
  ): TurnInterruptionSnapshotState => ({
    anchorMessageId,
    reason,
    interruptedAt: lastActivityMs(turn),
    unknownToolCalls: unknown,
    pendingModelStep,
  });

  if (marker?.kind === "marker") {
    const detected = result(marker.reason, unknown.length === 0);
    return marker.failureDetail ? { ...detected, failureDetail: marker.failureDetail } : detected;
  }

  const last = assistants.at(-1);
  const lastError = last?.info.role === "assistant" ? last.info.error : undefined;
  if (lastError && isPersistedAssistantCancellation(lastError)) return null;
  if (cancelledByUser) return null;
  if (unknown.length > 0) return result("ended", false);
  if (!last || last.info.role !== "assistant") return result("ended", true);
  const completed = finiteMs((last.info.time as { completed?: number }).completed);
  if (lastError) {
    if (isPersistedStreamRecoveryDiscard(lastError)) return result("ended", true);
    return isNetworkAssistantError(lastError) ? result("network", true) : null;
  }
  if (completed === undefined) return result("ended", true);
  // Finished with tool calls whose results are stored, but the next model request never ran.
  const finish = last.info.finish ?? "";
  const hasToolParts = last.parts.some((part) => part.type === "tool");
  if (hasToolParts && /tool/i.test(finish)) return result("ended", true);
  return null;
}
