/**
 * Frozen-state paired A/B gate for engine optimizations (specs/engine-optimization-matrix.md, row 2656).
 * Idea and thresholds from an earlier engine project's paired-matrix script (MIT, Philip John Basile): a single prompt is
 * never enough, outputs must hash equal to the baseline, and the verdict is the paired median change.
 * Pure: the caller supplies measurements taken with a frozen cache state, baseline and candidate paired
 * per prompt.
 */
export const MATRIX_MIN_PROMPTS = 3;
export const MATRIX_DEFAULT_MAX_SWAP_DELTA_BYTES = 64 * 1024 * 1024;
export const MATRIX_DEFAULT_MAX_GPU_TO_CPU_COPY_BYTES = 64 * 1024;

export interface MatrixProvenance {
  readonly buildConfiguration: "release" | "debug" | (string & {});
  readonly gitCommit?: string;
  readonly gitDirty: boolean;
  readonly debugAssertions?: boolean;
  readonly binarySha256?: string;
  readonly modelPackSha256?: string;
  readonly chip?: string;
  readonly thermalState?: string;
}

export interface MatrixCell {
  readonly tokensPerSecond: readonly number[];
  /** Hash of the generated token ids. */
  readonly outputHash: string;
  /** Any sleep nanoseconds injected inside a measured span (must be 0; > 0 marks synthetic). */
  readonly sleepNs?: number;
  /** Peak vm.swapusage growth during the measured cell, in bytes. */
  readonly swapDeltaBytes?: number;
  /** Maximum GPU->CPU bytes copied per speculative round (<= 64 KiB expected). */
  readonly gpuToCpuCopyBytes?: number;
  /** Optional per-cell provenance seal overriding run-level provenance. */
  readonly provenance?: MatrixProvenance;
}

export interface MatrixPrompt {
  readonly id: string;
  readonly baseline: MatrixCell;
  readonly candidate: MatrixCell;
}

export interface MatrixVerdict {
  readonly verdict: "accept" | "reject" | "invalid";
  readonly reasons: readonly string[];
  /** Median over prompts of the per-prompt change of median tokens per second, in percent. */
  readonly pairedMedianChangePercent: number | null;
  readonly perPromptChangePercent: Readonly<Record<string, number>>;
}

export interface MatrixOptions {
  /** Smallest accepted median gain in percent; default 2. */
  readonly minGainPercent?: number;
  /** Largest tolerated loss on any single prompt in percent; default 5. */
  readonly maxPromptLossPercent?: number;
  /** Run-level provenance seal. Validated whenever supplied or when strictProvenance is true. */
  readonly provenance?: MatrixProvenance;
  /** Require a complete release-build, clean-tree provenance seal with non-empty hashes. */
  readonly strictProvenance?: boolean;
  /** Maximum tolerated candidate swap growth in bytes; default 64 MiB. */
  readonly maxSwapDeltaBytes?: number;
  /** Maximum tolerated candidate GPU->CPU transfer per round in bytes; default 64 KiB. */
  readonly maxGpuToCpuCopyBytes?: number;
  /** Expected [min, max] baseline median tok/s envelope; baselines outside invalidate ratios. */
  readonly baselinePlausibilityRange?: readonly [number, number];
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function validateProvenance(
  label: string,
  provenance: MatrixProvenance | undefined,
  strict: boolean,
  invalidReasons: string[],
): void {
  if (!provenance) {
    if (strict) invalidReasons.push(`${label}: missing release provenance seal.`);
    return;
  }
  if (provenance.buildConfiguration !== "release") {
    invalidReasons.push(
      `${label}: buildConfiguration must be "release" (got "${provenance.buildConfiguration}"); debug builds are not admissible.`,
    );
  }
  if (provenance.debugAssertions === true) {
    invalidReasons.push(`${label}: debugAssertions must be false for admissible release measurements.`);
  }
  if (provenance.gitDirty) {
    invalidReasons.push(`${label}: git working tree is dirty; commit or clean before sealing a receipt.`);
  }
  if (strict) {
    if (!provenance.binarySha256?.trim()) {
      invalidReasons.push(`${label}: binarySha256 is required under strict provenance.`);
    }
    if (!provenance.modelPackSha256?.trim()) {
      invalidReasons.push(`${label}: modelPackSha256 is required under strict provenance.`);
    }
  }
}

export function formatMatrixVerdictStatus(
  verdict: MatrixVerdict,
  counts?: { readonly totalCells: number; readonly errorCells: number },
): string {
  if (verdict.verdict === "invalid") {
    const cellNote =
      counts && counts.totalCells > 0
        ? ` (${counts.errorCells}/${counts.totalCells} cells failed)`
        : "";
    const detail = verdict.reasons[0] ? ` — ${verdict.reasons[0]}` : "";
    return `invalid${cellNote}${detail}`;
  }
  const change =
    verdict.pairedMedianChangePercent === null
      ? "n/a"
      : `${verdict.pairedMedianChangePercent >= 0 ? "+" : ""}${verdict.pairedMedianChangePercent.toFixed(2)}%`;
  return `${verdict.verdict} (paired median ${change})`;
}

export function evaluateOptimizationMatrix(prompts: readonly MatrixPrompt[], options: MatrixOptions = {}): MatrixVerdict {
  const minGain = options.minGainPercent ?? 2;
  const maxLoss = options.maxPromptLossPercent ?? 5;
  const maxSwapDelta = options.maxSwapDeltaBytes ?? MATRIX_DEFAULT_MAX_SWAP_DELTA_BYTES;
  const maxGpuToCpuCopy = options.maxGpuToCpuCopyBytes ?? MATRIX_DEFAULT_MAX_GPU_TO_CPU_COPY_BYTES;
  const strictProvenance = options.strictProvenance ?? false;
  const invalidReasons: string[] = [];

  if (options.provenance || strictProvenance) {
    validateProvenance("run", options.provenance, strictProvenance, invalidReasons);
  }
  const ids = new Set(prompts.map((prompt) => prompt.id));
  if (ids.size !== prompts.length) invalidReasons.push("Prompt ids must be unique.");
  if (prompts.length < MATRIX_MIN_PROMPTS) {
    invalidReasons.push(`A matrix needs at least ${MATRIX_MIN_PROMPTS} held-out prompts; got ${prompts.length}.`);
  }
  for (const prompt of prompts) {
    if (prompt.baseline.provenance) {
      validateProvenance(`${prompt.id}.baseline`, prompt.baseline.provenance, strictProvenance, invalidReasons);
    }
    if (prompt.candidate.provenance) {
      validateProvenance(`${prompt.id}.candidate`, prompt.candidate.provenance, strictProvenance, invalidReasons);
    }
    if (prompt.baseline.tokensPerSecond.length === 0 || prompt.candidate.tokensPerSecond.length === 0) {
      invalidReasons.push(`${prompt.id}: both arms need at least one measurement.`);
    }
    if (prompt.baseline.tokensPerSecond.concat(prompt.candidate.tokensPerSecond).some((value) => !(value > 0) || !Number.isFinite(value))) {
      invalidReasons.push(`${prompt.id}: rates must be positive numbers.`);
    }
    if ((prompt.baseline.sleepNs ?? 0) > 0 || (prompt.candidate.sleepNs ?? 0) > 0) {
      invalidReasons.push(`${prompt.id}: nonzero sleepNs inside measured span marks this receipt synthetic and uncitable.`);
    }
    if (prompt.baseline.outputHash !== prompt.candidate.outputHash) {
      invalidReasons.push(`${prompt.id}: output hash differs from the baseline, so the candidate changed what the model says.`);
    }
  }
  if (invalidReasons.length > 0) {
    return { verdict: "invalid", reasons: invalidReasons, pairedMedianChangePercent: null, perPromptChangePercent: {} };
  }

  const perPrompt: Record<string, number> = {};
  const rejectReasons: string[] = [];
  for (const prompt of prompts) {
    const base = median(prompt.baseline.tokensPerSecond);
    if (options.baselinePlausibilityRange) {
      const [minExpected, maxExpected] = options.baselinePlausibilityRange;
      if (base < minExpected || base > maxExpected) {
        invalidReasons.push(
          `${prompt.id}: suspect baseline median ${base.toFixed(2)} tok/s falls outside calibrated envelope [${minExpected}, ${maxExpected}]; ratio claims refused.`,
        );
      }
    }
    if (prompt.candidate.swapDeltaBytes !== undefined && prompt.candidate.swapDeltaBytes > maxSwapDelta) {
      rejectReasons.push(
        `${prompt.id}: candidate swap growth ${prompt.candidate.swapDeltaBytes} bytes exceeds ${maxSwapDelta} bytes limit.`,
      );
    }
    if (prompt.candidate.gpuToCpuCopyBytes !== undefined && prompt.candidate.gpuToCpuCopyBytes > maxGpuToCpuCopy) {
      rejectReasons.push(
        `${prompt.id}: candidate GPU->CPU transfer ${prompt.candidate.gpuToCpuCopyBytes} bytes exceeds ${maxGpuToCpuCopy} bytes limit.`,
      );
    }
    perPrompt[prompt.id] = ((median(prompt.candidate.tokensPerSecond) - base) / base) * 100;
  }
  if (invalidReasons.length > 0) {
    return { verdict: "invalid", reasons: invalidReasons, pairedMedianChangePercent: null, perPromptChangePercent: {} };
  }

  const change = median(Object.values(perPrompt));
  const worst = Math.min(...Object.values(perPrompt));
  if (change < minGain) rejectReasons.push(`Paired median change ${change.toFixed(2)}% is below the ${minGain}% bar.`);
  if (worst < -maxLoss) rejectReasons.push(`The worst prompt lost ${(-worst).toFixed(2)}% (limit ${maxLoss}%).`);
  return {
    verdict: rejectReasons.length === 0 ? "accept" : "reject",
    reasons: rejectReasons,
    pairedMedianChangePercent: change,
    perPromptChangePercent: perPrompt,
  };
}
