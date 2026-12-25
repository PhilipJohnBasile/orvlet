// Why a run ended, as a closed set (specs/sdk-host-control.md, "Row 1785"). Shared by the ACP
// server, `orvlet serve` and the headless CLI so scripts branch on one field, never on message text.
import { CoreErrorType, SessionEventType, type SessionEvent } from "@orvlet/contracts";

export const TERMINAL_REASONS = [
  "completed",
  "interrupted",
  "max_turns",
  "budget_exhausted",
  "api_error",
  "malformed_tool_use",
  "structured_output_retries_exhausted",
  "setup_failure",
] as const;

export type TerminalReason = (typeof TERMINAL_REASONS)[number];

const SETUP_ERROR_TYPES: ReadonlySet<string> = new Set([
  CoreErrorType.ConfigurationError,
  CoreErrorType.SessionNotFound,
  CoreErrorType.SessionAlreadyExists,
  CoreErrorType.SessionCorrupted,
  CoreErrorType.StorageError,
]);

const INVALID_TOOL_CALL = /Model returned an invalid tool call/u;

interface ErrorLike {
  type?: unknown;
  message?: unknown;
  data?: unknown;
  cause?: unknown;
}

/**
 * The reason a turn error ended the run. Every model-path failure (including a missing model, which
 * the runtime reports as a model error) is `api_error` except an invalid tool call from the model
 * (`malformed_tool_use`); unreadable configuration or storage is `setup_failure`. The closed set has
 * no other failure value, so any other runtime failure is reported as `api_error`.
 */
export function terminalReasonOfError(error: ErrorLike | undefined): TerminalReason {
  // The runtime wraps a failure in a generic turn error; the original is its `cause`.
  const chain: ErrorLike[] = [];
  for (let current: unknown = error; current && typeof current === "object" && chain.length < 5; current = (current as ErrorLike).cause)
    chain.push(current as ErrorLike);
  const typeOf = (entry: ErrorLike) => (typeof entry.type === "string" ? entry.type : "");
  const messageOf = (entry: ErrorLike) => (typeof entry.message === "string" ? entry.message : "");
  if (chain.some((entry) => typeOf(entry) === CoreErrorType.TurnCancelled || typeOf(entry) === CoreErrorType.Cancelled)) return "interrupted";
  if (chain.some((entry) => INVALID_TOOL_CALL.test(messageOf(entry)))) return "malformed_tool_use";
  if (SETUP_ERROR_TYPES.has(typeOf(chain[0] ?? {}))) return "setup_failure";
  return "api_error";
}

/** The reason the last turn of `events` ended; `completed` when it shows no failure. */
export function terminalReasonOfEvents(events: readonly SessionEvent[]): TerminalReason {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    const payload = (event.payload ?? {}) as { error?: ErrorLike; resultType?: unknown };
    if (event.type === SessionEventType.TurnError) return terminalReasonOfError(payload.error);
    if (event.type !== SessionEventType.TurnComplete) continue;
    switch (payload.resultType) {
      case "cancelled":
        return "interrupted";
      case "error_max_turns":
      case "error_max_tool_calls":
        return "max_turns";
      case "error_max_budget":
        return "budget_exhausted";
      case "error_during_execution":
        return "api_error";
      default:
        return "completed";
    }
  }
  return "completed";
}
