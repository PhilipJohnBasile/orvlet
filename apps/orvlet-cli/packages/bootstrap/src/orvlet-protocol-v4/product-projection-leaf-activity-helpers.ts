import type { ModelNetworkStatusPayload, StreamRecoveryStartedPayload } from "@orvlet/contracts";

// There is no old event retryable fields; keep history UI It can be tested again, but the new events must be respected false.
export const LEGACY_TURN_ERROR_RECOVERABLE_FALLBACK = true;

export function modelRetryReasonCode(
  reason: Extract<ModelNetworkStatusPayload, { type: "model_retry_scheduled" }>["reason"],
): string {
  switch (reason) {
    case "rate_limited":
      return "fault.provider.rateLimited";
    case "provider_overloaded":
    case "server_error":
      return "fault.provider.serverError";
    case "timeout":
      return "fault.network.timeout";
    case "stream_idle_timeout":
      return "fault.network.sseStalled";
    case "stale_connection":
      return "fault.network.sseDisconnected";
    case "network_error":
      return "fault.network.unreachable";
    case "auth_refresh":
    case "reasoning_signature_repair":
      return "fault.provider.requestFailed";
  }
}

export function streamRecoveryReasonCode(
  failureKind: StreamRecoveryStartedPayload["failureKind"],
): string {
  switch (failureKind) {
    case "provider_timeout":
      return "fault.network.timeout";
    case "provider_network_error":
      return "fault.network.unreachable";
    case "provider_stream_error":
      return "fault.network.sseDisconnected";
    case "provider_turn_failed":
    case "unknown":
      return "fault.provider.requestFailed";
  }
}

// The deltas that end the first-token wait; the same set time to first token measures
// (core runtime model-request-performance.ts).
export const FIRST_TOKEN_STREAM_KINDS: ReadonlySet<string> = new Set([
  "text_delta",
  "reasoning_delta",
  "tool_input_delta",
]);

// Output that arrives without a delta (a tool call delivered whole, or the end of the response)
// also shows that the model is past the prompt.
export const MODEL_OUTPUT_STREAM_KINDS: ReadonlySet<string> = new Set([
  "tool_input_start",
  "tool_input_end",
  "tool_call",
  "finish",
]);

export function isFirstTokenStreamPayload(stream: { kind?: string; delta: string }): boolean {
  if (stream.kind === undefined) return false;
  if (MODEL_OUTPUT_STREAM_KINDS.has(stream.kind)) return true;
  return (
    FIRST_TOKEN_STREAM_KINDS.has(stream.kind) &&
    typeof stream.delta === "string" &&
    stream.delta.length > 0
  );
}

export function positiveInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function nonNegativeInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}
