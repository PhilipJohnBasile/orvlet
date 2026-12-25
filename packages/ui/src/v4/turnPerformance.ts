import { MIN_OUTPUT_TPS_DURATION_MS } from "@orvlet/shared";
import type { TurnCost, TurnPerformance } from "@orvlet/shared/orvlet-protocol-v4";
import { formatCostUsd } from "@orvlet/shared/model-cost";

// specs/provider-neutral-models.md "Turn performance": the turn footer's local model speed line.
// Values the runtime did not measure or the server did not report are left out, never shown as 0.

export interface FormattedTurnPerformance {
  /** Short footer label, e.g. "38.2 tok/s". */
  summary: string;
  /** Full tooltip line, e.g. "First token 2.4 s · 38.2 tok/s · 1,234 prompt tokens (1,100 cached)". */
  detail: string;
}

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const oneDecimalFormat = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

// specs/model-cost-and-budgets.md "Showing cost": the turn's cost joins the footer only when a
// request of the turn had a price; unpriced turns show no cost, never $0.00.
function formatTurnCost(cost: TurnCost | undefined): string | undefined {
  if (!cost || cost.costUsd === undefined) return undefined;
  return formatCostUsd(cost.costUsd, { partial: cost.unpricedTokens > 0 });
}

/** "Server: prompt 1,234 tok/s · 45.1 tok/s" from llama.cpp-style server timings, when reported. */
function formatServerTimings(performance: TurnPerformance): string | undefined {
  const rate = (tokens: number | undefined, ms: number | undefined) =>
    tokens !== undefined && ms !== undefined && ms > 0 && tokens > 0 ? (tokens * 1000) / ms : undefined;
  const prompt = rate(performance.serverPromptTokens, performance.serverPromptMs);
  const decode = rate(performance.serverDecodeTokens, performance.serverDecodeMs);
  const parts = [
    prompt !== undefined ? `prompt ${integerFormat.format(prompt)} tok/s` : undefined,
    decode !== undefined ? `${oneDecimalFormat.format(decode)} tok/s` : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? `Server: ${parts.join(" · ")}` : undefined;
}

/** "Context trimmed: 1 shift (255 tokens dropped), 510 prompt tokens cut" when the server shifted. */
function formatContextShift(performance: TurnPerformance): string | undefined {
  const shifts = performance.serverContextShifts ?? 0;
  const truncated = performance.serverTruncatedTokens ?? 0;
  if (shifts <= 0 && truncated <= 0) return undefined;
  const parts = [
    shifts > 0
      ? `${formatCount(shifts, "shift")}${performance.serverDiscardedTokens ? ` (${formatCount(performance.serverDiscardedTokens, "token")} dropped)` : ""}`
      : undefined,
    truncated > 0 ? `${formatCount(truncated, "prompt token")} cut` : undefined,
  ].filter(Boolean);
  return `Context trimmed: ${parts.join(", ")}`;
}

export function formatTurnPerformance(
  performance: TurnPerformance | undefined,
  cost?: TurnCost,
): FormattedTurnPerformance | null {
  const costText = formatTurnCost(cost);
  if (!performance) {
    return costText ? { summary: costText, detail: `Cost ${costText}` } : null;
  }
  const firstToken =
    performance.timeToFirstTokenMs !== undefined
      ? `First token ${formatSeconds(performance.timeToFirstTokenMs)}`
      : undefined;
  const speed = formatSpeed(performance.decodeTokens, performance.decodeMs);
  const prompt =
    performance.promptTokens !== undefined && performance.promptTokens > 0
      ? `${formatCount(performance.promptTokens, "prompt token")}${
          performance.cachedPromptTokens !== undefined && performance.cachedPromptTokens > 0
            ? ` (${integerFormat.format(performance.cachedPromptTokens)} cached)`
            : ""
        }`
      : undefined;
  const requests =
    performance.modelRequestCount > 1
      ? formatCount(performance.modelRequestCount, "request")
      : undefined;

  const speedSummary = speed ?? firstToken;
  const contextShift = formatContextShift(performance);
  const summary = [speedSummary, contextShift ? "context trimmed" : undefined, costText].filter(Boolean).join(" · ");
  if (!summary) return null;
  const detail = [firstToken, speed, prompt, formatServerTimings(performance), contextShift, requests, costText ? `Cost ${costText}` : undefined]
    .filter(Boolean)
    .join(" · ");
  return { summary, detail };
}

export function formatTokensPerSecondRate(perSecond: number): string {
  return `${perSecond >= 100 ? integerFormat.format(Math.round(perSecond)) : oneDecimalFormat.format(perSecond)} tok/s`;
}

function formatSpeed(tokens: number | undefined, ms: number | undefined): string | undefined {
  if (tokens === undefined || ms === undefined || tokens <= 0 || ms < MIN_OUTPUT_TPS_DURATION_MS) return undefined;
  const perSecond = (tokens * 1000) / ms;
  if (!Number.isFinite(perSecond)) return undefined;
  return formatTokensPerSecondRate(perSecond);
}

function formatSeconds(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 1_000) return `${integerFormat.format(Math.round(clamped))} ms`;
  const seconds = clamped / 1000;
  if (seconds < 10) return `${oneDecimalFormat.format(seconds)} s`;
  if (seconds < 60) return `${integerFormat.format(Math.round(seconds))} s`;
  const totalSeconds = Math.round(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const rest = totalSeconds % 60;
  return rest > 0 ? `${minutes} min ${rest} s` : `${minutes} min`;
}

function formatCount(value: number, noun: string): string {
  return `${integerFormat.format(value)} ${noun}${value === 1 ? "" : "s"}`;
}
