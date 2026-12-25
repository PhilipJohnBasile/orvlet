// Pure fold of main-session model_complete facts into the turn header's local performance summary
// (specs/provider-neutral-models.md "Turn performance"). Display only; nothing leaves the machine.
import type { ModelCompletePayload } from "@orvlet/contracts";
import type { TurnPerformance, TurnPrivacy } from "@orvlet/shared/orvlet-protocol-v4";

export function accumulateTurnPerformance(
  previous: TurnPerformance | undefined,
  payload: Pick<ModelCompletePayload, "performance" | "usage">,
): TurnPerformance {
  const usage = (payload.usage ?? {}) as {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
  };
  const outputTokens = count(usage.outputTokens);
  const promptTokens = count(usage.inputTokens);
  const cachedPromptTokens = count(usage.cacheReadTokens);
  const timeToFirstTokenMs = duration(payload.performance?.timeToFirstTokenMs);
  const generationMs = duration(payload.performance?.generationMs);
  // The first token arrives at the end of the time to first token, so speed counts the tokens
  // after it over the time they took. A single-token response carries no speed information.
  const measuredDecode =
    outputTokens !== undefined &&
    outputTokens >= 2 &&
    generationMs !== undefined &&
    generationMs > 0
      ? { tokens: outputTokens - 1, ms: generationMs }
      : undefined;

  const next: TurnPerformance = {
    modelRequestCount: (previous?.modelRequestCount ?? 0) + 1,
  };
  const firstTokenMs = previous?.timeToFirstTokenMs ?? timeToFirstTokenMs;
  if (firstTokenMs !== undefined) next.timeToFirstTokenMs = firstTokenMs;
  assignSum(next, "outputTokens", previous?.outputTokens, outputTokens);
  assignSum(next, "promptTokens", previous?.promptTokens, promptTokens);
  assignSum(next, "cachedPromptTokens", previous?.cachedPromptTokens, cachedPromptTokens);
  assignSum(next, "decodeTokens", previous?.decodeTokens, measuredDecode?.tokens);
  assignSum(next, "decodeMs", previous?.decodeMs, measuredDecode?.ms);
  // Server timings count only as a pair (tokens with the time they took).
  const serverPromptTokens = count(payload.performance?.serverPromptTokens);
  const serverPromptMs = duration(payload.performance?.serverPromptMs);
  const serverPredictedTokens = count(payload.performance?.serverPredictedTokens);
  const serverPredictedMs = duration(payload.performance?.serverPredictedMs);
  const prompt = serverPromptTokens !== undefined && serverPromptMs !== undefined && serverPromptMs > 0;
  // Rates are n / ms, as llama.cpp computes them (its predicted_ms covers all predicted_n tokens).
  const predicted =
    serverPredictedTokens !== undefined && serverPredictedTokens >= 1 && serverPredictedMs !== undefined && serverPredictedMs > 0
      ? serverPredictedTokens
      : undefined;
  assignSum(next, "serverPromptTokens", previous?.serverPromptTokens, prompt ? serverPromptTokens : undefined);
  assignSum(next, "serverPromptMs", previous?.serverPromptMs, prompt ? serverPromptMs : undefined);
  assignSum(next, "serverDecodeTokens", previous?.serverDecodeTokens, predicted);
  assignSum(next, "serverDecodeMs", previous?.serverDecodeMs, predicted !== undefined ? serverPredictedMs : undefined);
  // Context shift the server made (specs/orvlet-engine-context-shift.md): shown as a notice.
  assignSum(next, "serverContextShifts", previous?.serverContextShifts, positive(payload.performance?.serverContextShifts));
  assignSum(next, "serverDiscardedTokens", previous?.serverDiscardedTokens, positive(payload.performance?.serverDiscardedTokens));
  assignSum(next, "serverTruncatedTokens", previous?.serverTruncatedTokens, positive(payload.performance?.serverTruncatedTokens));
  return next;
}

function assignSum(
  target: TurnPerformance,
  key:
    | "outputTokens"
    | "promptTokens"
    | "cachedPromptTokens"
    | "decodeTokens"
    | "decodeMs"
    | "serverPromptTokens"
    | "serverPromptMs"
    | "serverDecodeTokens"
    | "serverDecodeMs"
    | "serverContextShifts"
    | "serverDiscardedTokens"
    | "serverTruncatedTokens",
  previous: number | undefined,
  current: number | undefined,
): void {
  if (previous === undefined && current === undefined) return;
  target[key] = (previous ?? 0) + (current ?? 0);
}

function positive(value: unknown): number | undefined {
  const counted = count(value);
  return counted !== undefined && counted > 0 ? counted : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function duration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

const MAX_TURN_PLACEHOLDERS = 500;

/** Union of the privacy filter's placeholders over the turn's requests (specs/privacy-filter.md). */
export function accumulateTurnPrivacy(
  previous: TurnPrivacy | undefined,
  payload: Pick<ModelCompletePayload, "privacyRedactions">,
): TurnPrivacy | undefined {
  const incoming = payload.privacyRedactions?.placeholders ?? [];
  const incomingNeural = payload.privacyRedactions?.neural;
  if (incoming.length === 0 && !incomingNeural) return previous;
  const placeholders = new Set(previous?.placeholders ?? []);
  for (const placeholder of incoming) {
    if (placeholders.size >= MAX_TURN_PLACEHOLDERS) break;
    if (typeof placeholder === "string" && placeholder.length <= 32) placeholders.add(placeholder);
  }
  // "unavailable" in any request of the turn stays visible for the whole turn.
  const neural =
    previous?.neural?.status === "unavailable"
      ? previous.neural
      : incomingNeural
        ? {
            status: incomingNeural.status === "unavailable" ? ("unavailable" as const) : ("ran" as const),
            ...(typeof incomingNeural.reason === "string" ? { reason: incomingNeural.reason.slice(0, 300) } : {}),
          }
        : previous?.neural;
  return { placeholders: [...placeholders], ...(neural ? { neural } : {}) };
}
