import type {
  ModelRequestPerformance,
  ModelStreamingPayload,
  SessionEvent,
} from "@orvlet/contracts";
import { SessionEventType } from "../deps.js";

// specs/provider-neutral-models.md "Turn performance": local timing of one model request, derived
// from the streaming events the runtime already appended. Display only; nothing leaves the machine.

const FIRST_TOKEN_KINDS: ReadonlySet<string> = new Set([
  "text_delta",
  "reasoning_delta",
  "tool_input_delta",
]);

/**
 * Output speed needs a stream spread over time. A reply that arrives in one or a few chunks (a
 * non-streaming server, a buffering proxy, or a runtime that sends its whole answer at once) has
 * no measurable generation time, and dividing its tokens by the few milliseconds before the
 * response ends would report thousands of tokens per second.
 */
export const MIN_SPEED_DELTAS = 4;
export const MIN_SPEED_GENERATION_MS = 100;

export function measureModelRequestPerformance(input: {
  completedAt: number;
  events: readonly SessionEvent[];
  startIndex: number;
  startedAt: number;
}): ModelRequestPerformance | undefined {
  const streamed = streamedDeltas(input.events, input.startIndex);
  if (streamed === undefined) return undefined;
  const timeToFirstTokenMs = Math.max(0, streamed.firstAt - input.startedAt);
  const generationMs = Math.max(0, input.completedAt - streamed.firstAt);
  const measurable =
    streamed.count >= MIN_SPEED_DELTAS &&
    streamed.lastAt > streamed.firstAt &&
    generationMs >= MIN_SPEED_GENERATION_MS;
  return measurable ? { timeToFirstTokenMs, generationMs } : { timeToFirstTokenMs };
}

function streamedDeltas(
  events: readonly SessionEvent[],
  startIndex: number,
): { firstAt: number; lastAt: number; count: number } | undefined {
  let firstAt: number | undefined;
  let lastAt = 0;
  let count = 0;
  for (let index = Math.max(0, startIndex); index < events.length; index++) {
    const event = events[index];
    if (event?.type !== SessionEventType.ModelStreaming) continue;
    const payload = event.payload as Partial<ModelStreamingPayload> | undefined;
    if (
      payload?.kind !== undefined &&
      FIRST_TOKEN_KINDS.has(payload.kind) &&
      typeof payload.delta === "string" &&
      payload.delta.length > 0
    ) {
      const at = event.timestamp.getTime();
      firstAt ??= at;
      lastAt = at;
      count += 1;
    }
  }
  return firstAt === undefined ? undefined : { firstAt, lastAt, count };
}

/**
 * Server timings a Chat Completions server reported (llama.cpp's `timings`, read by the provider into
 * `providerMetadata.orvletServerTimings`), as request performance fields. Display only.
 */
export function serverTimingsPerformance(providerMetadata: unknown): Partial<ModelRequestPerformance> {
  const holder = providerMetadata !== null && typeof providerMetadata === "object"
    ? (providerMetadata as Record<string, unknown>).orvletServerTimings
    : undefined;
  if (holder === null || typeof holder !== "object") return {};
  const timings = holder as Record<string, unknown>;
  const figure = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
  const result: Partial<ModelRequestPerformance> = {};
  const promptTokens = figure(timings.promptTokens);
  const promptMs = figure(timings.promptMs);
  const predictedTokens = figure(timings.predictedTokens);
  const predictedMs = figure(timings.predictedMs);
  if (promptTokens !== undefined) result.serverPromptTokens = Math.floor(promptTokens);
  if (promptMs !== undefined) result.serverPromptMs = promptMs;
  if (predictedTokens !== undefined) result.serverPredictedTokens = Math.floor(predictedTokens);
  if (predictedMs !== undefined) result.serverPredictedMs = predictedMs;
  const shifts = figure(timings.contextShifts);
  const discarded = figure(timings.discardedTokens);
  const truncated = figure(timings.truncatedTokens);
  if (shifts !== undefined && shifts > 0) result.serverContextShifts = Math.floor(shifts);
  if (discarded !== undefined && discarded > 0) result.serverDiscardedTokens = Math.floor(discarded);
  if (truncated !== undefined && truncated > 0) result.serverTruncatedTokens = Math.floor(truncated);
  return result;
}
