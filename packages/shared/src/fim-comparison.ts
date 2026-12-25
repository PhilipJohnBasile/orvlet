import { seededRandom } from "./seeded-random.js";
// Preregistered inline-completion model comparison (row 1716; specs/inline-completion-comparison.md):
// deterministic fill-in-the-middle holes from the user's repository at one commit, the registered
// contract, oracle-length exact-match scoring, a paired file-cluster bootstrap and the registered
// decision. Pure: hashing is passed in by the caller; no I/O, clock or randomness.
//
// The design follows the Wisp project's `scripts/fim_competitive_*.py` (Apache-2.0): boundary-aligned holes in four length bins,
// a hash-ordered candidate rule, one harness and prompt format for every model, greedy decoding,
// an oracle target-length budget, a paired cluster bootstrap with a fixed seed and a decision rule
// frozen before any completion is seen. The code is Orvlet's; see the spec for the differences.
import { z } from "zod";
import type { FimModelFormat } from "./inlineCompletions.js";

export const FIM_COMPARISON_BINS = [
  { name: "8_token_ish", targetChars: 32, minChars: 24, maxChars: 40 },
  { name: "16_token_ish", targetChars: 64, minChars: 48, maxChars: 80 },
  { name: "32_token_ish", targetChars: 128, minChars: 96, maxChars: 160 },
  { name: "64_token_ish", targetChars: 256, minChars: 192, maxChars: 320 },
] as const;
export type FimComparisonBinName = (typeof FIM_COMPARISON_BINS)[number]["name"];

/** Code points of context kept on each side of a hole (the prompt is cut at these). */
export const FIM_COMPARISON_PREFIX_CHARS = 2_000;
export const FIM_COMPARISON_SUFFIX_CHARS = 1_000;
/** A hole needs at least this much original text on each side. */
export const FIM_COMPARISON_MIN_CONTEXT_CHARS = 256;
export const FIM_COMPARISON_MAX_FILES = 1_000;
export const FIM_COMPARISON_MAX_FILE_CHARS = 100_000;
export const FIM_COMPARISON_BOOTSTRAP_SAMPLES = 2_000;
export const FIM_COMPARISON_CONTRACT_ID = "orvlet-fim-comparison-v1";

export interface FimSourceFile {
  /** Repository-relative path at the registered commit. */
  path: string;
  text: string;
}

export interface FimHole {
  id: string;
  path: string;
  bin: FimComparisonBinName;
  /** Code-point offsets in the file text. */
  start: number;
  end: number;
  prefix: string;
  suffix: string;
  target: string;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

const isBoundaryChar = (char: string): boolean => /\s/u.test(char) || /[\p{P}\p{S}]/u.test(char);

/**
 * Holes per bin: for each file, the boundary-aligned span closest to the bin's target length with
 * enough context on both sides, ties broken by its id hash; then the first `perBin` holes of the bin
 * in id-hash order. Deterministic for the same files and contract id.
 */
export function materializeFimHoles(
  files: readonly FimSourceFile[],
  options: { perBin: number; contractId: string; hash: (text: string) => string },
): FimHole[] {
  const holes: FimHole[] = [];
  const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  for (const bin of FIM_COMPARISON_BINS) {
    const perFile: FimHole[] = [];
    for (const file of sorted) {
      const chars = [...file.text];
      if (chars.length < 2 * FIM_COMPARISON_MIN_CONTEXT_CHARS + bin.minChars) continue;
      const boundaries: number[] = [];
      for (let index = FIM_COMPARISON_MIN_CONTEXT_CHARS; index <= chars.length - FIM_COMPARISON_MIN_CONTEXT_CHARS; index += 1) {
        if (isBoundaryChar(chars[index - 1]!) || isBoundaryChar(chars[index]!)) boundaries.push(index);
      }
      let best: { start: number; end: number; distance: number; tie: number } | undefined;
      // Boundaries are sorted; a two-pointer walk keeps this linear in the number of boundaries times
      // the bin width, not quadratic in the file.
      let right = 0;
      for (let left = 0; left < boundaries.length; left += 1) {
        const start = boundaries[left]!;
        if (right < left) right = left;
        while (right < boundaries.length && boundaries[right]! - start < bin.minChars) right += 1;
        for (let candidate = right; candidate < boundaries.length && boundaries[candidate]! - start <= bin.maxChars; candidate += 1) {
          const end = boundaries[candidate]!;
          const distance = Math.abs(end - start - bin.targetChars);
          if (best && distance > best.distance) continue;
          // Ties: a cheap deterministic hash of the span; the hole id (SHA-256) is computed once.
          const tie = fnv1a(`${options.contractId}\u0000${file.path}\u0000${bin.name}\u0000${start}\u0000${end}`);
          if (!best || distance < best.distance || tie < best.tie) best = { start, end, distance, tie };
        }
      }
      if (!best) continue;
      perFile.push({
        id: options.hash(`${options.contractId}\u0000${file.path}\u0000${bin.name}\u0000${best.start}\u0000${best.end}`),
        path: file.path,
        bin: bin.name,
        start: best.start,
        end: best.end,
        prefix: chars.slice(Math.max(0, best.start - FIM_COMPARISON_PREFIX_CHARS), best.start).join(""),
        suffix: chars.slice(best.end, best.end + FIM_COMPARISON_SUFFIX_CHARS).join(""),
        target: chars.slice(best.start, best.end).join(""),
      });
    }
    perFile.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    holes.push(...perFile.slice(0, options.perBin));
  }
  return holes;
}

const modelRefSchema = z.object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(400) }).strict();

export const FIM_COMPARISON_DECISION_RULE =
  "Adopt the candidate with the highest bin-averaged exact match whose paired 95% bootstrap lower bound of the bin-averaged exact-match difference against the baseline is above 0; otherwise keep the baseline.";
export const FIM_COMPARISON_METRIC =
  "Oracle-length exact match: the completion's first N code points equal the N code points of the hole, and the completion is at least N code points long. Bins weigh equally.";

/** The registered comparison. Frozen by its SHA-256 before any completion is requested. */
export const fimComparisonContractSchema = z
  .object({
    version: z.literal(1),
    contractId: z.literal(FIM_COMPARISON_CONTRACT_ID),
    registeredAt: z.number().int().nonnegative(),
    workspaceKey: z.string().min(1).max(4_096),
    commit: z.string().regex(/^[0-9a-f]{40,64}$/u),
    /** SHA-256 of the canonical hole list (ids, paths, offsets and the texts). */
    holeSetHash: z.string().regex(/^[0-9a-f]{64}$/u),
    holes: z.number().int().min(4),
    perBin: z.number().int().min(1).max(200),
    holesPerBin: z.record(z.string(), z.number().int().nonnegative()),
    files: z.number().int().nonnegative(),
    format: z.enum(["qwen", "deepseek", "starcoder"]),
    /** The first model is the baseline; the others are candidates. */
    models: z.array(modelRefSchema).min(2).max(6),
    decoding: z
      .object({ temperature: z.literal(0), topP: z.literal(1), maxTokens: z.literal("ceil(chars / 2) + 16, at most 512"), stop: z.array(z.string()) })
      .strict(),
    metric: z.literal(FIM_COMPARISON_METRIC),
    bootstrap: z.object({ cluster: z.literal("file"), samples: z.number().int().min(200).max(20_000), seed: z.number().int().min(0).max(2 ** 31 - 1), interval: z.literal("percentile 2.5% to 97.5%") }).strict(),
    decision: z.literal(FIM_COMPARISON_DECISION_RULE),
  })
  .strict();
export type FimComparisonContract = z.infer<typeof fimComparisonContractSchema>;

export interface FimInterval {
  estimate: number;
  low: number;
  high: number;
}

export interface FimModelScore {
  model: { providerId: string; modelId: string };
  /** Exact-match share per bin with its bootstrap interval. */
  bins: Record<string, FimInterval & { holes: number; exact: number }>;
  overall: FimInterval;
  failedRequests: number;
  meanLatencyMs: number;
}

export interface FimComparisonResults {
  version: 1;
  contractHash: string;
  finishedAt: number;
  models: FimModelScore[];
  /** Paired difference of each candidate against the baseline (bin-averaged exact match). */
  deltas: Array<{ model: { providerId: string; modelId: string }; delta: FimInterval }>;
  decision: { adopt: { providerId: string; modelId: string }; changed: boolean; reason: string };
  /** SHA-256 of the generations file. */
  generationsHash: string;
}

/** The registered metric for one hole. */
export function fimExactMatch(completion: string, target: string): boolean {
  const produced = [...completion];
  const wanted = [...target];
  if (produced.length < wanted.length) return false;
  for (let index = 0; index < wanted.length; index += 1) if (produced[index] !== wanted[index]) return false;
  return true;
}

export function fimMaxTokens(target: string): number {
  return Math.min(512, Math.ceil([...target].length / 2) + 16);
}

/** mulberry32: the registered seed gives the same resamples on every machine. */


function percentile(sorted: readonly number[], share: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(share * sorted.length)));
  return sorted[index]!;
}

/**
 * Scores every model on the same holes and decides with the registered rule. `exact[m][h]` is model
 * m's metric on hole h. The bootstrap resamples files (clusters) with replacement; one resample
 * matrix is shared by every model and every paired difference. A resample with no hole in a bin
 * reuses the full-sample bin mean for that bin (disclosed in the spec).
 */
export function scoreFimComparison(input: {
  contract: FimComparisonContract;
  contractHash: string;
  holes: readonly Pick<FimHole, "id" | "path" | "bin">[];
  exact: readonly (readonly boolean[])[];
  failed: readonly number[];
  latencyMs: readonly number[];
  generationsHash: string;
  at: number;
}): FimComparisonResults {
  const { contract, holes } = input;
  const bins = FIM_COMPARISON_BINS.map((bin) => bin.name);
  const files = [...new Set(holes.map((hole) => hole.path))].sort();
  const holesOfFile = files.map((path) => holes.map((hole, index) => (hole.path === path ? index : -1)).filter((index) => index >= 0));
  const binOf = holes.map((hole) => hole.bin as string);
  const macro = (model: number, holeIndexes: readonly number[], fallback?: Record<string, number>): number => {
    const perBin = bins.map((bin) => {
      const inBin = holeIndexes.filter((index) => binOf[index] === bin);
      if (inBin.length === 0) return fallback?.[bin] ?? 0;
      return inBin.filter((index) => input.exact[model]![index]).length / inBin.length;
    });
    return perBin.reduce((sum, value) => sum + value, 0) / bins.length;
  };
  const allIndexes = holes.map((_, index) => index);
  const fullBin = (model: number): Record<string, number> =>
    Object.fromEntries(bins.map((bin) => {
      const inBin = allIndexes.filter((index) => binOf[index] === bin);
      return [bin, inBin.length ? inBin.filter((index) => input.exact[model]![index]).length / inBin.length : 0];
    }));
  const next = seededRandom(contract.bootstrap.seed);
  const resamples: number[][] = [];
  for (let sample = 0; sample < contract.bootstrap.samples; sample += 1) {
    const picked: number[] = [];
    for (let draw = 0; draw < files.length; draw += 1) picked.push(...holesOfFile[Math.floor(next() * files.length)]!);
    resamples.push(picked);
  }
  const interval = (estimate: number, values: number[]): FimInterval => {
    const sorted = [...values].sort((left, right) => left - right);
    return { estimate, low: percentile(sorted, 0.025), high: percentile(sorted, 0.975) };
  };
  const models: FimModelScore[] = contract.models.map((model, modelIndex) => {
    const full = fullBin(modelIndex);
    const perBin: FimModelScore["bins"] = {};
    for (const bin of bins) {
      const inBin = allIndexes.filter((index) => binOf[index] === bin);
      const values = resamples.map((picked) => {
        const chosen = picked.filter((index) => binOf[index] === bin);
        return chosen.length ? chosen.filter((index) => input.exact[modelIndex]![index]).length / chosen.length : full[bin]!;
      });
      perBin[bin] = { ...interval(full[bin]!, values), holes: inBin.length, exact: inBin.filter((index) => input.exact[modelIndex]![index]).length };
    }
    return {
      model,
      bins: perBin,
      overall: interval(macro(modelIndex, allIndexes), resamples.map((picked) => macro(modelIndex, picked, full))),
      failedRequests: input.failed[modelIndex] ?? 0,
      meanLatencyMs: input.latencyMs[modelIndex] ?? 0,
    };
  });
  const baselineFull = fullBin(0);
  const deltas = contract.models.slice(1).map((model, offset) => {
    const modelIndex = offset + 1;
    const full = fullBin(modelIndex);
    return {
      model,
      delta: interval(
        macro(modelIndex, allIndexes) - macro(0, allIndexes),
        resamples.map((picked) => macro(modelIndex, picked, full) - macro(0, picked, baselineFull)),
      ),
    };
  });
  const qualifying = deltas
    .map((entry, offset) => ({ entry, score: models[offset + 1]!.overall.estimate }))
    .filter(({ entry }) => entry.delta.low > 0)
    .sort((left, right) => right.score - left.score);
  const winner = qualifying[0];
  const decision = winner
    ? {
        adopt: winner.entry.model,
        changed: true,
        reason: `${winner.entry.model.modelId} beats the baseline: bin-averaged exact match ${(winner.score * 100).toFixed(1)}% vs ${(models[0]!.overall.estimate * 100).toFixed(1)}%, paired 95% interval of the difference ${(winner.entry.delta.low * 100).toFixed(1)} to ${(winner.entry.delta.high * 100).toFixed(1)} points.`,
      }
    : {
        adopt: contract.models[0]!,
        changed: false,
        reason: `No candidate's paired 95% lower bound against ${contract.models[0]!.modelId} is above 0; keep the baseline.`,
      };
  return { version: 1, contractHash: input.contractHash, finishedAt: input.at, models, deltas, decision, generationsHash: input.generationsHash };
}

/** Whether every model would get the same prompt format (the comparison refuses otherwise). */
export function sameFimFormat(formats: readonly (FimModelFormat | null)[]): FimModelFormat | null {
  const first = formats[0];
  if (!first) return null;
  return formats.every((format) => format === first) ? first : null;
}

// ---- Wire types (IEditorCompletionService) ----

export interface FimComparisonModelOption {
  providerId: string;
  providerName: string;
  modelId: string;
  /** The FIM format this model would use, or why it cannot take part. */
  format?: FimModelFormat;
  unavailableReason?: string;
}

export interface FimComparisonRegisterRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  models: Array<{ providerId: string; modelId: string }>;
  perBin: number;
  seed?: number;
  /** Start a new comparison although the registered one has results (they are kept). */
  startNew?: boolean;
}

export interface FimComparisonState {
  contract?: FimComparisonContract;
  contractHash?: string;
  results?: FimComparisonResults;
  running?: { done: number; total: number };
  error?: string;
}

export const fimComparisonRegisterRequestSchema = z
  .object({
    workspacePath: z.string().min(1).max(4_096),
    workspaceIdentity: z.string().max(4_096).optional(),
    models: z.array(modelRefSchema).min(2).max(6),
    perBin: z.number().int().min(1).max(200),
    seed: z.number().int().min(0).max(2 ** 31 - 1).optional(),
    startNew: z.boolean().optional(),
  })
  .strict();
