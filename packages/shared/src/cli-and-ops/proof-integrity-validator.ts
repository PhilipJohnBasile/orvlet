// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Proof-integrity paired-bootstrap CI + exact McNemar recomputer and per-component receipt
// validator (`Partial #3362`, specs/council-cpu-cli-proof-and-owner-preflight.md). Pure: zero I/O.
import { z } from "zod";
import { seededRandom } from "../seeded-random.js";

const SHA256_HEX = /^[0-9a-f]{64}$/u;

export interface PairedBootstrapOptions {
  readonly resamples?: number;
  readonly alpha?: number;
  readonly seed?: number;
}

export interface PairedBootstrapSummary {
  readonly n: number;
  readonly resamples: number;
  readonly alpha: number;
  readonly seed: number;
  readonly baselineMean: number;
  readonly candidateMean: number;
  readonly pointDelta: number;
  readonly ciLow: number;
  readonly ciHigh: number;
  readonly discordantPairs: { readonly wins: number; readonly losses: number } | null;
  readonly mcnemarPValue: number | null;
}

export interface ClaimedPairedBootstrapCI {
  readonly pointDelta: number;
  readonly ciLow: number;
  readonly ciHigh: number;
  readonly mcnemarPValue?: number | null;
}

export interface ClaimedCICheckResult {
  readonly valid: boolean;
  readonly recomputed: PairedBootstrapSummary;
  readonly mismatches: readonly string[];
}

function logFactorial(n: number): number {
  let acc = 0;
  for (let i = 2; i <= n; i += 1) acc += Math.log(i);
  return acc;
}

/** Exact two-sided McNemar binomial p-value on discordant binary pairs `(wins, losses)`. */
export function computeExactMcNemarPValue(wins: number, losses: number): number {
  const n = wins + losses;
  if (n === 0) return 1;
  const kMax = Math.min(wins, losses);
  const logN = logFactorial(n);
  const logHalfN = n * Math.log(0.5);
  let tail = 0;
  for (let k = 0; k <= kMax; k += 1) {
    const logProb = logN - logFactorial(k) - logFactorial(n - k) + logHalfN;
    tail += Math.exp(logProb);
  }
  return Math.min(1, 2 * tail);
}

/**
 * Deterministically recomputes point delta, percentile paired-bootstrap `[ciLow, ciHigh]`, and
 * exact McNemar p-value (for binary `{0, 1}` outcomes) using `seededRandom(seed)`.
 */
export function recomputePairedBootstrapCI(
  baseline: readonly number[],
  candidate: readonly number[],
  options: PairedBootstrapOptions = {},
): PairedBootstrapSummary {
  if (baseline.length === 0 || baseline.length !== candidate.length) {
    throw new Error("baseline and candidate arrays must be non-empty and equal length.");
  }
  const n = baseline.length;
  const resamples = options.resamples ?? 2_000;
  const alpha = options.alpha ?? 0.05;
  const seed = options.seed ?? 3362;

  if (!Number.isInteger(resamples) || resamples < 100 || resamples > 100_000) {
    throw new Error("resamples must be an integer between 100 and 100,000.");
  }
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error("alpha must be strictly between 0 and 1.");
  }

  const diffs: number[] = [];
  let baseSum = 0;
  let candSum = 0;
  let allBinary = true;
  let wins = 0;
  let losses = 0;

  for (let i = 0; i < n; i += 1) {
    const b = baseline[i]!;
    const c = candidate[i]!;
    if (!Number.isFinite(b) || !Number.isFinite(c)) {
      throw new Error(`Non-finite observation at index ${i}.`);
    }
    baseSum += b;
    candSum += c;
    diffs.push(c - b);
    if ((b === 0 || b === 1) && (c === 0 || c === 1)) {
      if (c === 1 && b === 0) wins += 1;
      else if (c === 0 && b === 1) losses += 1;
    } else {
      allBinary = false;
    }
  }

  const next = seededRandom(seed);
  const bootMeans: number[] = [];
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += diffs[Math.floor(next() * n)]!;
    }
    bootMeans.push(sum / n);
  }
  bootMeans.sort((a, b) => a - b);

  const lowIndex = Math.max(0, Math.min(resamples - 1, Math.floor((alpha / 2) * (resamples - 1))));
  const highIndex = Math.max(0, Math.min(resamples - 1, Math.ceil((1 - alpha / 2) * (resamples - 1))));

  return {
    n,
    resamples,
    alpha,
    seed,
    baselineMean: baseSum / n,
    candidateMean: candSum / n,
    pointDelta: (candSum - baseSum) / n,
    ciLow: bootMeans[lowIndex]!,
    ciHigh: bootMeans[highIndex]!,
    discordantPairs: allBinary ? { wins, losses } : null,
    mcnemarPValue: allBinary ? computeExactMcNemarPValue(wins, losses) : null,
  };
}

/** Flags stale or tampered claimed paired-bootstrap CIs fail-closed when bounds disagree beyond tolerance. */
export function verifyClaimedPairedBootstrapCI(
  claimed: ClaimedPairedBootstrapCI,
  baseline: readonly number[],
  candidate: readonly number[],
  options: PairedBootstrapOptions & { readonly tolerance?: number } = {},
): ClaimedCICheckResult {
  const tolerance = options.tolerance ?? 1e-6;
  const recomputed = recomputePairedBootstrapCI(baseline, candidate, options);
  const mismatches: string[] = [];

  if (!Number.isFinite(claimed.pointDelta) || Math.abs(claimed.pointDelta - recomputed.pointDelta) > tolerance) {
    mismatches.push(`pointDelta mismatch: claimed ${claimed.pointDelta}, recomputed ${recomputed.pointDelta}`);
  }
  if (!Number.isFinite(claimed.ciLow) || Math.abs(claimed.ciLow - recomputed.ciLow) > tolerance) {
    mismatches.push(`ciLow mismatch: claimed ${claimed.ciLow}, recomputed ${recomputed.ciLow}`);
  }
  if (!Number.isFinite(claimed.ciHigh) || Math.abs(claimed.ciHigh - recomputed.ciHigh) > tolerance) {
    mismatches.push(`ciHigh mismatch: claimed ${claimed.ciHigh}, recomputed ${recomputed.ciHigh}`);
  }
  if (claimed.mcnemarPValue !== undefined && claimed.mcnemarPValue !== null) {
    if (recomputed.mcnemarPValue === null) {
      mismatches.push("Claimed mcnemarPValue provided for non-binary paired observations.");
    } else if (!Number.isFinite(claimed.mcnemarPValue) || Math.abs(claimed.mcnemarPValue - recomputed.mcnemarPValue) > tolerance) {
      mismatches.push(`mcnemarPValue mismatch: claimed ${claimed.mcnemarPValue}, recomputed ${recomputed.mcnemarPValue}`);
    }
  }
  return { valid: mismatches.length === 0, recomputed, mismatches };
}

export const COMPONENT_LOADERS = ["mlx", "llama.cpp", "coreml", "ane", "ort", "native-swift"] as const;
export type ComponentLoader = (typeof COMPONENT_LOADERS)[number];

export const COMPONENT_FORMATS = ["mlx-safetensors", "safetensors", "gguf", "mlpackage", "onnx", "binary"] as const;
export type ComponentFormat = (typeof COMPONENT_FORMATS)[number];

export const componentReceiptSchema = z
  .object({
    componentId: z.string().trim().min(1).max(160),
    loader: z.enum(COMPONENT_LOADERS),
    format: z.enum(COMPONENT_FORMATS),
    codePath: z.string().trim().min(1).max(512),
    sha256: z.string().regex(SHA256_HEX),
  })
  .strict();

export type ComponentReceipt = z.infer<typeof componentReceiptSchema>;

const ALLOWED_FORMATS_BY_LOADER: Record<ComponentLoader, ReadonlySet<ComponentFormat>> = {
  mlx: new Set(["mlx-safetensors", "safetensors"]),
  "llama.cpp": new Set(["gguf"]),
  coreml: new Set(["mlpackage"]),
  ane: new Set(["mlpackage"]),
  ort: new Set(["onnx"]),
  "native-swift": new Set(["mlx-safetensors", "safetensors", "binary"]),
};

export interface ComponentReceiptValidationResult {
  readonly valid: boolean;
  readonly validatedCount: number;
  readonly errors: readonly string[];
}

/**
 * Validates per-component runtime receipts (`loader`, `format`, `codePath`, `sha256`) fail-closed,
 * catching `#3285`-style loader/format substitutions (e.g. GGUF claimed under MLX loader).
 */
export function validateComponentReceipts(rawReceipts: unknown): ComponentReceiptValidationResult {
  if (!Array.isArray(rawReceipts) || rawReceipts.length === 0) {
    return { valid: false, validatedCount: 0, errors: ["Component receipts must be a non-empty array."] };
  }
  const errors: string[] = [];
  const seenIds = new Set<string>();
  let validatedCount = 0;

  for (let i = 0; i < rawReceipts.length; i += 1) {
    const parsed = componentReceiptSchema.safeParse(rawReceipts[i]);
    if (!parsed.success) {
      errors.push(`Component[${i}] invalid schema: ${parsed.error.issues.map((iss) => iss.message).join("; ")}`);
      continue;
    }
    const item = parsed.data;
    if (seenIds.has(item.componentId)) {
      errors.push(`Duplicate componentId '${item.componentId}'.`);
      continue;
    }
    seenIds.add(item.componentId);

    const allowedFormats = ALLOWED_FORMATS_BY_LOADER[item.loader];
    if (!allowedFormats.has(item.format)) {
      errors.push(`Component '${item.componentId}': format '${item.format}' is incompatible with loader '${item.loader}'.`);
      continue;
    }

    const lowerPath = item.codePath.toLowerCase();
    if (item.loader === "mlx" && (lowerPath.includes("gguf") || lowerPath.includes("llama"))) {
      errors.push(`Component '${item.componentId}': codePath '${item.codePath}' contradicts loader 'mlx'.`);
      continue;
    }
    if (item.loader === "llama.cpp" && (lowerPath.includes("mlx") || lowerPath.endsWith(".safetensors"))) {
      errors.push(`Component '${item.componentId}': codePath '${item.codePath}' contradicts loader 'llama.cpp'.`);
      continue;
    }
    validatedCount += 1;
  }

  return { valid: errors.length === 0, validatedCount, errors };
}
