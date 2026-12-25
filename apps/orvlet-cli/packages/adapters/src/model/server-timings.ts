// Server timings in llama.cpp's shape (`timings` on a Chat Completions answer or its last stream
// chunk), reported by llama.cpp's server and the Orvlet Engine (specs/provider-neutral-models.md,
// "Turn performance"). Read into provider metadata for display only; nothing leaves the machine.
import type { MetadataExtractor } from "@ai-sdk/openai-compatible";

/** The four figures a turn's footer uses; each is a finite non-negative number when present. */
export interface ServerTimings {
  promptTokens?: number;
  promptMs?: number;
  predictedTokens?: number;
  predictedMs?: number;
  /** Context shift (the Orvlet Engine, specs/orvlet-engine-context-shift.md): shifts, the tokens
   * they discarded, and prompt tokens truncated. */
  contextShifts?: number;
  discardedTokens?: number;
  truncatedTokens?: number;
}

/** The provider-metadata key the runtime reads (`providerMetadata.orvletServerTimings`). */
export const SERVER_TIMINGS_METADATA_KEY = "orvletServerTimings";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function figure(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** llama.cpp's `timings` object as the four figures; anything else is ignored. */
export function readServerTimings(value: unknown): ServerTimings | undefined {
  const timings = record(value);
  if (!timings) return undefined;
  const result: ServerTimings = {};
  const promptTokens = figure(timings.prompt_n);
  const promptMs = figure(timings.prompt_ms);
  const predictedTokens = figure(timings.predicted_n);
  const predictedMs = figure(timings.predicted_ms);
  if (promptTokens !== undefined) result.promptTokens = Math.floor(promptTokens);
  if (promptMs !== undefined) result.promptMs = promptMs;
  if (predictedTokens !== undefined) result.predictedTokens = Math.floor(predictedTokens);
  if (predictedMs !== undefined) result.predictedMs = predictedMs;
  const shifts = figure(timings.context_shifts);
  const discarded = figure(timings.n_discarded);
  const truncated = figure(timings.n_truncated);
  if (shifts !== undefined && shifts > 0) result.contextShifts = Math.floor(shifts);
  if (discarded !== undefined && discarded > 0) result.discardedTokens = Math.floor(discarded);
  if (truncated !== undefined && truncated > 0) result.truncatedTokens = Math.floor(truncated);
  return Object.keys(result).length > 0 ? result : undefined;
}

function metadata(timings: ServerTimings | undefined) {
  return timings ? { [SERVER_TIMINGS_METADATA_KEY]: { ...timings } } : undefined;
}

/** Reads `timings` from a whole answer, or from the last stream chunk that carries it. */
export const serverTimingsMetadataExtractor: MetadataExtractor = {
  extractMetadata: async ({ parsedBody }) => metadata(readServerTimings(record(parsedBody)?.timings)),
  createStreamExtractor: () => {
    let latest: ServerTimings | undefined;
    return {
      processChunk(parsedChunk: unknown) {
        const timings = readServerTimings(record(parsedChunk)?.timings);
        if (timings) latest = timings;
      },
      buildMetadata: () => metadata(latest),
    };
  },
};
