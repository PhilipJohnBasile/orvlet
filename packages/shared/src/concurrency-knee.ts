// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Multi-Agent Concurrency & Latency-Knee Load Profiler domain contract, knee detector, tuning
// advisor, and JSON receipt schema (row 3283, kneebench parity; specs/roofline-and-concurrency-bench.md).
// Pure: zero I/O, zero network calls.
import { z } from "zod";

export const DEFAULT_CONCURRENCY_LEVELS = [1, 2, 4, 8] as const;
export const MAX_CONCURRENCY_LEVEL = 32;
/** Inter-token latency multiplier over single-stream baseline that marks latency saturation. */
export const KNEE_ITL_SPIKE_MULTIPLIER = 2.0;
/** Minimum relative aggregate throughput gain required before a step is flagged as plateaued. */
export const KNEE_MIN_THROUGHPUT_GAIN_RATIO = 0.15;

export interface ConcurrencyStreamSample {
  readonly streamIndex: number;
  readonly ok: boolean;
  readonly ttftMs: number | null;
  readonly interTokenLatenciesMs: readonly number[];
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly error?: string;
}

export interface ConcurrencyLevelSummary {
  readonly concurrency: number;
  readonly completedStreams: number;
  readonly failedStreams: number;
  readonly ttftP50Ms: number | null;
  readonly ttftP95Ms: number | null;
  readonly itlP50Ms: number | null;
  readonly itlP95Ms: number | null;
  readonly meanItlMs: number | null;
  readonly aggregateTokensPerSecond: number;
  readonly perStreamTokensPerSecond: number;
  readonly wallTimeMs: number;
  readonly totalOutputTokens: number;
}

export type SaturationKneeReason = "itl-spike" | "throughput-plateau" | "errors" | "not-reached" | "no-data";

export interface ConcurrencyKneeDetection {
  /** Recommended operating concurrency right before saturation (null when no level succeeded). */
  readonly kneeConcurrency: number | null;
  /** First concurrency level that tripped a saturation rule (null when not reached). */
  readonly saturatedAtConcurrency: number | null;
  readonly reason: SaturationKneeReason;
  readonly baselineMeanItlMs: number | null;
  readonly baselineAggregateTps: number | null;
  readonly peakAggregateTps: number;
  readonly peakConcurrency: number | null;
  readonly summary: string;
}

export interface ConcurrencyTuningRecommendation {
  readonly recommendedParallelSlots: number;
  readonly recommendedKvCacheMode: "fp16" | "q8" | "asymmetric-q8k-q4v";
  readonly rationale: readonly string[];
}

export interface ConcurrencyKneeReceipt {
  readonly object: "orvlet.benchConcurrencyKnee";
  readonly schemaVersion: 1;
  readonly measuredAt: string;
  readonly endpoint: string;
  readonly model: string;
  readonly promptTokens: number;
  readonly maxTokens: number;
  readonly requestedLevels: readonly number[];
  readonly levels: readonly ConcurrencyLevelSummary[];
  readonly knee: ConcurrencyKneeDetection;
  readonly recommendations: ConcurrencyTuningRecommendation;
}

export interface ConcurrencyKneeRunRequest {
  readonly baseUrl: string;
  readonly model?: string;
  readonly levels?: readonly number[];
  readonly promptTokens?: number;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
}

export const concurrencyLevelSummarySchema = z.object({
  concurrency: z.number().int().positive().max(MAX_CONCURRENCY_LEVEL),
  completedStreams: z.number().int().nonnegative(),
  failedStreams: z.number().int().nonnegative(),
  ttftP50Ms: z.number().finite().nonnegative().nullable(),
  ttftP95Ms: z.number().finite().nonnegative().nullable(),
  itlP50Ms: z.number().finite().nonnegative().nullable(),
  itlP95Ms: z.number().finite().nonnegative().nullable(),
  meanItlMs: z.number().finite().nonnegative().nullable(),
  aggregateTokensPerSecond: z.number().finite().nonnegative(),
  perStreamTokensPerSecond: z.number().finite().nonnegative(),
  wallTimeMs: z.number().finite().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
});

export const concurrencyKneeReceiptSchema = z.object({
  object: z.literal("orvlet.benchConcurrencyKnee"),
  schemaVersion: z.literal(1),
  measuredAt: z.string().min(1),
  endpoint: z.string().url(),
  model: z.string().min(1),
  promptTokens: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  requestedLevels: z.array(z.number().int().positive().max(MAX_CONCURRENCY_LEVEL)).min(1),
  levels: z.array(concurrencyLevelSummarySchema),
  knee: z.object({
    kneeConcurrency: z.number().int().positive().nullable(),
    saturatedAtConcurrency: z.number().int().positive().nullable(),
    reason: z.enum(["itl-spike", "throughput-plateau", "errors", "not-reached", "no-data"]),
    baselineMeanItlMs: z.number().finite().nonnegative().nullable(),
    baselineAggregateTps: z.number().finite().nonnegative().nullable(),
    peakAggregateTps: z.number().finite().nonnegative(),
    peakConcurrency: z.number().int().positive().nullable(),
    summary: z.string().min(1),
  }),
  recommendations: z.object({
    recommendedParallelSlots: z.number().int().positive(),
    recommendedKvCacheMode: z.enum(["fp16", "q8", "asymmetric-q8k-q4v"]),
    rationale: z.array(z.string().min(1)).min(1),
  }),
});

/** True for loopback, RFC1918 private LAN, link-local, ULA IPv6, and `.local` / `.localhost` hosts. */
export function isLocalOrLanHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((octet) => octet < 0 || octet > 255)) return false;
    const [a, b] = octets;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b! >= 64 && b! <= 127)
    );
  }
  return host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:");
}

/** Validates and normalizes a user-supplied local or LAN OpenAI-compatible base URL. */
export function normalizeLocalOrLanEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error("Provide a local or LAN OpenAI-compatible URL (for example http://127.0.0.1:8080/v1).");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid endpoint URL "${rawUrl}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Endpoint URL must use http:// or https://, got "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Endpoint URL must not embed credentials; pass a bearer token via environment variable instead.");
  }
  if (!isLocalOrLanHost(parsed.hostname)) {
    throw new Error(
      `Concurrency-knee profiling targets local or LAN servers only; "${parsed.hostname}" is not a loopback or private LAN host.`,
    );
  }
  return parsed.toString().replace(/\/+$/u, "");
}

/** Parses comma-separated or numeric concurrency levels into sorted unique positive integers. */
export function parseConcurrencyLevels(input: string | readonly number[] | undefined): number[] {
  if (input === undefined) return [...DEFAULT_CONCURRENCY_LEVELS];
  const rawValues = typeof input === "string" ? input.split(",").map((part) => part.trim()).filter(Boolean) : input;
  if (rawValues.length === 0) throw new Error("Concurrency levels must include at least one positive integer (for example 1,2,4,8).");
  const parsed = new Set<number>();
  for (const item of rawValues) {
    const num = typeof item === "number" ? item : Number(item);
    if (!Number.isInteger(num) || num < 1 || num > MAX_CONCURRENCY_LEVEL) {
      throw new Error(`Invalid concurrency level "${String(item)}": expected whole numbers from 1 to ${MAX_CONCURRENCY_LEVEL}.`);
    }
    parsed.add(num);
  }
  return [...parsed].sort((a, b) => a - b);
}

/** Nearest-rank / linear-interpolated percentile on finite numbers. */
export function percentile(values: readonly number[], p: number): number | null {
  const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0]!;
  const clamped = Math.max(0, Math.min(100, p));
  const rank = (clamped / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return sorted[low]! + (sorted[high]! - sorted[low]!) * weight;
}

/** Aggregates raw stream timings for one concurrency level. */
export function summarizeConcurrencyLevel(
  concurrency: number,
  samples: readonly ConcurrencyStreamSample[],
  wallTimeMs: number,
): ConcurrencyLevelSummary {
  const succeeded = samples.filter((sample) => sample.ok);
  const failed = samples.length - succeeded.length;
  const ttfts = succeeded.map((sample) => sample.ttftMs).filter((v): v is number => v !== null && Number.isFinite(v));
  const allItls = succeeded.flatMap((sample) => sample.interTokenLatenciesMs);
  const totalOutputTokens = succeeded.reduce((sum, sample) => sum + Math.max(0, sample.outputTokens), 0);
  const safeWallMs = Math.max(1, wallTimeMs);
  const aggregateTokensPerSecond = totalOutputTokens / (safeWallMs / 1000);
  const meanItlMs = allItls.length > 0 ? allItls.reduce((sum, v) => sum + v, 0) / allItls.length : null;
  const perStreamTokensPerSecond = succeeded.length > 0 ? aggregateTokensPerSecond / succeeded.length : 0;

  return {
    concurrency,
    completedStreams: succeeded.length,
    failedStreams: failed,
    ttftP50Ms: percentile(ttfts, 50),
    ttftP95Ms: percentile(ttfts, 95),
    itlP50Ms: percentile(allItls, 50),
    itlP95Ms: percentile(allItls, 95),
    meanItlMs,
    aggregateTokensPerSecond,
    perStreamTokensPerSecond,
    wallTimeMs: safeWallMs,
    totalOutputTokens,
  };
}

/** Detects the latency/throughput saturation knee across ascending concurrency levels. */
export function detectConcurrencyKnee(levels: readonly ConcurrencyLevelSummary[]): ConcurrencyKneeDetection {
  const ordered = [...levels].sort((a, b) => a.concurrency - b.concurrency);
  const baseline = ordered.find((level) => level.completedStreams > 0);
  if (!baseline) {
    return {
      kneeConcurrency: null,
      saturatedAtConcurrency: null,
      reason: "no-data",
      baselineMeanItlMs: null,
      baselineAggregateTps: null,
      peakAggregateTps: 0,
      peakConcurrency: null,
      summary: "No concurrency level completed successfully; verify the server URL and loaded model.",
    };
  }

  let peak = baseline;
  for (const level of ordered) {
    if (level.aggregateTokensPerSecond > peak.aggregateTokensPerSecond) peak = level;
  }

  let kneeConcurrency = baseline.concurrency;
  let saturatedAtConcurrency: number | null = null;
  let reason: SaturationKneeReason = "not-reached";
  let prev = baseline;

  for (const level of ordered) {
    if (level.concurrency <= baseline.concurrency) continue;
    if (level.failedStreams > 0 || level.completedStreams === 0) {
      saturatedAtConcurrency = level.concurrency;
      reason = "errors";
      break;
    }
    const itlRatio =
      baseline.meanItlMs !== null && baseline.meanItlMs > 0 && level.meanItlMs !== null
        ? level.meanItlMs / baseline.meanItlMs
        : null;
    if (itlRatio !== null && itlRatio > KNEE_ITL_SPIKE_MULTIPLIER) {
      saturatedAtConcurrency = level.concurrency;
      reason = "itl-spike";
      break;
    }
    const gainRatio =
      prev.aggregateTokensPerSecond > 0
        ? (level.aggregateTokensPerSecond - prev.aggregateTokensPerSecond) / prev.aggregateTokensPerSecond
        : 0;
    if (gainRatio < KNEE_MIN_THROUGHPUT_GAIN_RATIO) {
      saturatedAtConcurrency = level.concurrency;
      reason = "throughput-plateau";
      break;
    }
    kneeConcurrency = level.concurrency;
    prev = level;
  }

  const summary =
    reason === "itl-spike"
      ? `Saturation knee at ${kneeConcurrency} concurrent stream(s): ITL exceeded ${KNEE_ITL_SPIKE_MULTIPLIER}x baseline at ${saturatedAtConcurrency} streams.`
      : reason === "throughput-plateau"
        ? `Saturation knee at ${kneeConcurrency} concurrent stream(s): aggregate throughput flattened (<${Math.round(KNEE_MIN_THROUGHPUT_GAIN_RATIO * 100)}% gain) at ${saturatedAtConcurrency} streams.`
        : reason === "errors"
          ? `Saturation knee at ${kneeConcurrency} concurrent stream(s): stream failures started at ${saturatedAtConcurrency} streams.`
          : `No saturation knee observed through ${kneeConcurrency} concurrent streams (peak ${peak.aggregateTokensPerSecond.toFixed(1)} tok/s).`;

  return {
    kneeConcurrency,
    saturatedAtConcurrency,
    reason,
    baselineMeanItlMs: baseline.meanItlMs,
    baselineAggregateTps: baseline.aggregateTokensPerSecond,
    peakAggregateTps: peak.aggregateTokensPerSecond,
    peakConcurrency: peak.concurrency,
    summary,
  };
}

/** Builds concrete parallel-slot and KV-cache tuning recommendations from measured levels and knee. */
export function buildConcurrencyRecommendations(
  levels: readonly ConcurrencyLevelSummary[],
  knee: ConcurrencyKneeDetection,
): ConcurrencyTuningRecommendation {
  const slots = Math.max(1, knee.kneeConcurrency ?? 1);
  const rationale: string[] = [];
  const ordered = [...levels].sort((a, b) => a.concurrency - b.concurrency);
  const baseline = ordered.find((l) => l.completedStreams > 0);
  const satLevel =
    knee.saturatedAtConcurrency !== null
      ? ordered.find((l) => l.concurrency === knee.saturatedAtConcurrency)
      : ordered.at(-1);

  rationale.push(
    `Set provider maxParallelRequests and backend parallel slots (--parallel / -np) to ${slots} to stay at or below the detected saturation knee.`,
  );

  const ttftRatio =
    baseline?.ttftP95Ms && satLevel?.ttftP95Ms && baseline.ttftP95Ms > 0
      ? satLevel.ttftP95Ms / baseline.ttftP95Ms
      : 1;
  let recommendedKvCacheMode: ConcurrencyTuningRecommendation["recommendedKvCacheMode"] = "fp16";
  if (slots >= 4 || knee.reason === "itl-spike" || ttftRatio >= 2.5) {
    recommendedKvCacheMode = "asymmetric-q8k-q4v";
    rationale.push(
      `Enable asymmetric Q8 K + Q4 V (or Q8 K + TurboQuant V) KV cache to cut per-slot KV bandwidth and memory pressure across ${slots} concurrent agents without symmetric 4-bit key degradation.`,
    );
  } else if (slots >= 2 || knee.reason === "throughput-plateau") {
    recommendedKvCacheMode = "q8";
    rationale.push(
      `Use Q8 KV cache with ${slots} parallel slots to double KV headroom while keeping per-stream ITL close to single-stream baseline.`,
    );
  } else {
    rationale.push(
      "Single-stream concurrency saturated early; keep parallel slots at 1 (serialized queue) or reduce loaded context length before enabling multi-agent fan-out.",
    );
  }

  return {
    recommendedParallelSlots: slots,
    recommendedKvCacheMode,
    rationale,
  };
}
