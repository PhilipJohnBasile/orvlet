// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure percentile and FM #79 (#3430) conservative p99 latency resolution helpers.

export interface PercentileTriple {
  p05: number;
  p50: number;
  p95: number;
}

export interface LatencySamples {
  samples_ms: number[];
  p99_ms: number | null;
}

export interface ConservativeLatencyP99Input {
  readonly samples_ms?: readonly number[];
  readonly max_ms?: number | null;
  readonly p95_ms?: number | null;
  readonly claimed_p99_ms?: number | null;
}

export interface ConservativeLatencyP99Result {
  readonly samples_ms: number[];
  readonly p99_ms: number | null;
  readonly max_ms: number | null;
  readonly source: "samples" | "conservative_max_fallback" | "none";
  readonly rejectedP95Alias: boolean;
}

export function computePercentiles(values: number[]): PercentileTriple {
  if (values.length === 0) return { p05: 0, p50: 0, p95: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
    return sorted[idx] ?? 0;
  };
  return { p05: pick(0.05), p50: pick(0.5), p95: pick(0.95) };
}

/**
 * FM #79 (#3430): computes true nearest-rank p99_ms from raw samples_ms when available,
 * falls back strictly to conservative max_ms when raw samples are omitted, and rejects
 * aliasing p95_ms under p99_ms.
 */
export function resolveConservativeLatencyP99(
  input: ConservativeLatencyP99Input,
): ConservativeLatencyP99Result {
  const cleanSamples = (input.samples_ms ?? []).filter(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  if (cleanSamples.length > 0) {
    const sorted = [...cleanSamples].sort((a, b) => a - b);
    return {
      samples_ms: cleanSamples,
      p99_ms: sorted[Math.ceil(sorted.length * 0.99) - 1] ?? null,
      max_ms: sorted[sorted.length - 1] ?? null,
      source: "samples",
      rejectedP95Alias: false,
    };
  }
  const maxMs =
    typeof input.max_ms === "number" && Number.isFinite(input.max_ms) && input.max_ms >= 0
      ? input.max_ms
      : null;
  const p95Ms =
    typeof input.p95_ms === "number" && Number.isFinite(input.p95_ms) && input.p95_ms >= 0
      ? input.p95_ms
      : null;
  const claimedP99 =
    typeof input.claimed_p99_ms === "number" && Number.isFinite(input.claimed_p99_ms) && input.claimed_p99_ms >= 0
      ? input.claimed_p99_ms
      : null;
  const rejectedP95Alias =
    claimedP99 !== null && p95Ms !== null && claimedP99 === p95Ms && (maxMs === null || maxMs > p95Ms);
  return {
    samples_ms: [],
    p99_ms: maxMs,
    max_ms: maxMs,
    source: maxMs !== null ? "conservative_max_fallback" : "none",
    rejectedP95Alias,
  };
}

export function summarizeLatencyWithFallback(
  samples: number[],
  fallback?: {
    samples_ms?: readonly number[];
    max_ms?: number | null;
    p95_ms?: number | null;
    claimed_p99_ms?: number | null;
  },
): { summary: LatencySamples; resolution: ConservativeLatencyP99Result } {
  const effectiveSamples = samples.length > 0 ? samples : [...(fallback?.samples_ms ?? [])];
  const resolution = resolveConservativeLatencyP99({
    ...(effectiveSamples.length > 0 ? { samples_ms: effectiveSamples } : {}),
    ...(fallback?.max_ms !== undefined ? { max_ms: fallback.max_ms } : {}),
    ...(fallback?.p95_ms !== undefined ? { p95_ms: fallback.p95_ms } : {}),
    ...(fallback?.claimed_p99_ms !== undefined ? { claimed_p99_ms: fallback.claimed_p99_ms } : {}),
  });
  return {
    summary: { samples_ms: resolution.samples_ms, p99_ms: resolution.p99_ms },
    resolution,
  };
}
