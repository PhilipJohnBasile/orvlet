// Facts the idle cache compaction and the resume estimate read (specs/prompt-cache-idle.md).
import type { ModelRequestPerformance } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { MainRequestUsageFact } from "../runtime-method-types.js";
export type { MainRequestUsageFact } from "../runtime-method-types.js";

/** A prefill speed is only measured from at least this many prompt tokens processed. */
export const MIN_PREFILL_SPEED_TOKENS = 256;

export function getLastMainRequestUsage(this: AgentRuntimeInternal): MainRequestUsageFact | undefined {
  return this.lastMainRequestUsage ? { ...this.lastMainRequestUsage } : undefined;
}

/**
 * The prefill speed of a request from its server timings (llama.cpp `timings`, the Orvlet Engine):
 * prompt tokens processed per second, when enough tokens were processed to measure it.
 */
export function serverPrefillTokensPerSecond(performance: Partial<ModelRequestPerformance>): number | undefined {
  const tokens = performance.serverPromptTokens;
  const ms = performance.serverPromptMs;
  if (tokens === undefined || ms === undefined || tokens < MIN_PREFILL_SPEED_TOKENS || !(ms > 0)) return undefined;
  const speed = tokens / (ms / 1_000);
  return Number.isFinite(speed) && speed > 0 ? speed : undefined;
}

/** Keeps the task's latest measured prefill speed on the last main-turn request fact. */
export function notePrefillSpeed(runtime: AgentRuntimeInternal, performance: Partial<ModelRequestPerformance>): void {
  const fact = runtime.lastMainRequestUsage;
  if (!fact) return;
  const measured = serverPrefillTokensPerSecond(performance);
  if (measured !== undefined) runtime.lastPrefillTokensPerSecond = measured;
  if (runtime.lastPrefillTokensPerSecond !== undefined) fact.prefillTokensPerSecond = runtime.lastPrefillTokensPerSecond;
}

/**
 * A completed compaction replaced the context: the compacted prompt has never been sent, so no
 * provider prompt cache protects it and nothing is planned or warned until the next request.
 */
export function forgetMainRequestUsageAfterCompaction(runtime: AgentRuntimeInternal): void {
  runtime.lastMainRequestUsage = undefined;
}
