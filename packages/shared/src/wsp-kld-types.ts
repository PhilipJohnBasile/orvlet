// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Types, exact KL-divergence math, bits-per-weight accounting, and metadata/shape integrity
// verification for Weight-Space Programming KLD quantization search (row 3273).
import { z } from "zod";
import { canonicalJson } from "./weight-space/edits.js";
import { isFloatDtype, weightDtypeBytes, type WeightDtype } from "./weight-space/safetensors.js";

export const WSP_KLD_CALIBRATION_SETS = ["text-code-mixed", "code-heavy", "text-general"] as const;
export type WspKldCalibrationSet = (typeof WSP_KLD_CALIBRATION_SETS)[number];
export const wspKldCalibrationSetSchema = z.enum(WSP_KLD_CALIBRATION_SETS);

export const WSP_KLD_ALLOWED_BITS = [2, 3, 4, 5, 6, 8] as const;
export type WspKldBits = (typeof WSP_KLD_ALLOWED_BITS)[number];

export const WSP_KLD_ALLOWED_GROUP_SIZES = [32, 64, 128] as const;
export type WspKldGroupSize = (typeof WSP_KLD_ALLOWED_GROUP_SIZES)[number];

export const WSP_KLD_BPW_TOLERANCE = 0.02;
export const WSP_KLD_MIN_IMPROVEMENT = 1e-9;
export const WSP_KLD_MIN_REBALANCE = 0.5;
export const WSP_KLD_MAX_REBALANCE = 2.0;

export class WspKldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WspKldError";
  }
}

export interface WspKldTensorDescriptor {
  readonly name: string;
  readonly dtype: WeightDtype;
  readonly shape: readonly number[];
  readonly elements: number;
  readonly absMean?: number;
  readonly maxAbs?: number;
  readonly variance?: number;
}

export interface WspKldTensorAllocation {
  readonly name: string;
  readonly dtype: WeightDtype;
  readonly shape: readonly number[];
  readonly elements: number;
  readonly quantizable: boolean;
  readonly keep: boolean;
  readonly bits?: WspKldBits;
  readonly groupSize?: WspKldGroupSize;
  readonly rebalanceScale: number;
  readonly effectiveBpw: number;
  readonly sensitivity: number;
}

export interface WspKldRecipe {
  readonly version: 1;
  readonly targetBpw: number;
  readonly defaultBits: WspKldBits;
  readonly defaultGroupSize: WspKldGroupSize;
  readonly averageBpw: number;
  readonly totalParameters: number;
  readonly quantizableParameters: number;
  readonly allocations: readonly WspKldTensorAllocation[];
}

export interface WspKldIntegrityMismatch {
  readonly tensor: string;
  readonly code:
    | "unknown-tensor"
    | "missing-tensor"
    | "shape-mismatch"
    | "dtype-mismatch"
    | "non-quantizable-mutated"
    | "invalid-bits"
    | "invalid-group-size"
    | "group-indivisible"
    | "packed-width-mismatch"
    | "invalid-rebalance"
    | "bpw-budget-exceeded";
  readonly message: string;
}

export interface WspKldIntegrityReport {
  readonly ok: boolean;
  readonly checkedTensors: number;
  readonly quantizedTensors: number;
  readonly keptTensors: number;
  readonly mismatches: readonly WspKldIntegrityMismatch[];
}

export interface WspKldEvaluationMetrics {
  readonly kld: number;
  readonly maxPositionKld: number;
  readonly top1Agreement: number;
  readonly positions: number;
}

export interface WspKldLogitBatch {
  readonly referenceLogits: readonly ArrayLike<number>[];
  readonly candidateLogits: readonly ArrayLike<number>[];
  readonly reportedShapes?: Readonly<Record<string, readonly number[]>>;
}

export type WspKldEvaluator = (recipe: WspKldRecipe) => Promise<WspKldLogitBatch> | WspKldLogitBatch;

export interface WspKldStepRecord {
  readonly step: number;
  readonly action: "baseline" | "bit-rebalance" | "bit-upgrade" | "outlier-scale";
  readonly description: string;
  readonly candidateKld: number | null;
  readonly bestKldAfter: number;
  readonly averageBpw: number;
  readonly accepted: boolean;
  readonly reason: string;
}

export interface WspKldReceiptSource {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly tensorCount: number;
  readonly parameterCount: number;
}

export interface WspKldEvaluatorProvenance {
  readonly kind: "offline-calibration-projection" | "custom-evaluator" | "orvlet-engine-forward";
  readonly label: string;
  readonly note: string;
}

export interface WspKldReceipt {
  readonly version: 1;
  readonly kind: "wsp-kld-quantization";
  readonly createdAt: string;
  readonly source: WspKldReceiptSource;
  readonly evaluator?: WspKldEvaluatorProvenance;
  readonly calibrationSet: WspKldCalibrationSet;
  readonly targetBpw: number;
  readonly stepCap: number;
  readonly stepsExecuted: number;
  readonly acceptedSteps: number;
  readonly baseline: WspKldEvaluationMetrics & { readonly averageBpw: number };
  readonly best: WspKldEvaluationMetrics & {
    readonly averageBpw: number;
    readonly kldImprovement: number;
    readonly kldReductionPct: number;
  };
  readonly beatUniformBaseline: boolean;
  readonly integrity: WspKldIntegrityReport;
  readonly recipe: WspKldRecipe;
  readonly history: readonly WspKldStepRecord[];
  readonly receiptHash: string;
  readonly signature?: {
    readonly algorithm: "ed25519";
    readonly publicKey: string;
    readonly value: string;
    readonly keyId: string;
  };
}

export interface WspKldQuantizeResult {
  readonly receipt: WspKldReceipt;
  readonly receiptPath?: string;
}

export interface WspKldSearchOptions {
  readonly abortOnEvaluationError?: boolean;
  readonly tensors: readonly WspKldTensorDescriptor[];
  readonly targetBpw: number;
  readonly stepCap: number;
  readonly calibrationSet: WspKldCalibrationSet;
  readonly rebalanceEnabled?: boolean;
  readonly evaluator: WspKldEvaluator;
}

export interface WspKldSearchOutput {
  readonly baseline: WspKldEvaluationMetrics & { readonly averageBpw: number; readonly recipe: WspKldRecipe };
  readonly best: WspKldEvaluationMetrics & {
    readonly averageBpw: number;
    readonly recipe: WspKldRecipe;
    readonly kldImprovement: number;
    readonly kldReductionPct: number;
  };
  readonly beatUniformBaseline: boolean;
  readonly stepsExecuted: number;
  readonly acceptedSteps: number;
  readonly integrity: WspKldIntegrityReport;
  readonly history: readonly WspKldStepRecord[];
}

export function logSoftmax(logits: ArrayLike<number>): Float64Array {
  const length = logits.length;
  if (length === 0) throw new WspKldError("Logit distribution must not be empty.");
  let max = -Infinity;
  for (let i = 0; i < length; i += 1) {
    const value = logits[i]!;
    if (!Number.isFinite(value)) throw new WspKldError("Logits must be finite numbers.");
    if (value > max) max = value;
  }
  let sumExp = 0;
  for (let i = 0; i < length; i += 1) sumExp += Math.exp(logits[i]! - max);
  const logNorm = max + Math.log(sumExp);
  const out = new Float64Array(length);
  for (let i = 0; i < length; i += 1) out[i] = logits[i]! - logNorm;
  return out;
}

/** Exact forward KL-divergence KL(P_ref || P_cand) over raw logit vectors. */
export function klDivergenceLogits(referenceLogits: ArrayLike<number>, candidateLogits: ArrayLike<number>): number {
  if (referenceLogits.length === 0 || referenceLogits.length !== candidateLogits.length) {
    throw new WspKldError("Reference and candidate logit vectors must have equal positive length.");
  }
  const logP = logSoftmax(referenceLogits);
  const logQ = logSoftmax(candidateLogits);
  let kld = 0;
  for (let i = 0; i < logP.length; i += 1) {
    const p = Math.exp(logP[i]!);
    if (p > 0) kld += p * (logP[i]! - logQ[i]!);
  }
  if (!Number.isFinite(kld)) throw new WspKldError("Computed KL-divergence is not finite.");
  if (kld < 0 && kld >= -1e-12) return 0;
  if (kld < -1e-12) throw new WspKldError("Computed KL-divergence violated non-negativity.");
  return kld;
}

function argmax(values: ArrayLike<number>): number {
  let bestIndex = 0;
  let bestValue = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    if (values[i]! > bestValue) {
      bestValue = values[i]!;
      bestIndex = i;
    }
  }
  return bestIndex;
}

export function evaluateLogitBatchKld(
  referenceRows: readonly ArrayLike<number>[],
  candidateRows: readonly ArrayLike<number>[],
): WspKldEvaluationMetrics {
  if (referenceRows.length === 0 || referenceRows.length !== candidateRows.length) {
    throw new WspKldError("Calibration logit batches must be non-empty and match in position count.");
  }
  let totalKld = 0;
  let maxPositionKld = 0;
  let top1Matches = 0;
  for (let row = 0; row < referenceRows.length; row += 1) {
    const ref = referenceRows[row]!;
    const cand = candidateRows[row]!;
    const kl = klDivergenceLogits(ref, cand);
    totalKld += kl;
    if (kl > maxPositionKld) maxPositionKld = kl;
    if (argmax(ref) === argmax(cand)) top1Matches += 1;
  }
  return {
    kld: totalKld / referenceRows.length,
    maxPositionKld,
    top1Agreement: top1Matches / referenceRows.length,
    positions: referenceRows.length,
  };
}

export function effectiveTensorBpw(input: {
  readonly keep: boolean;
  readonly dtype: WeightDtype;
  readonly bits?: WspKldBits;
  readonly groupSize?: WspKldGroupSize;
}): number {
  if (input.keep || !input.bits || !input.groupSize) return weightDtypeBytes(input.dtype) * 8;
  return input.bits + 32 / input.groupSize;
}

export function isTensorQuantizable(tensor: WspKldTensorDescriptor, groupSize: WspKldGroupSize = 32): boolean {
  if (!isFloatDtype(tensor.dtype) || tensor.shape.length < 2 || tensor.elements <= 0) return false;
  const lastDim = tensor.shape[tensor.shape.length - 1] ?? 0;
  return lastDim > 0 && lastDim % groupSize === 0;
}

export function computeRecipeAverageBpw(allocations: readonly WspKldTensorAllocation[]): number {
  let weighted = 0;
  let quantizableParams = 0;
  for (const entry of allocations) {
    if (!entry.quantizable) continue;
    weighted += entry.elements * entry.effectiveBpw;
    quantizableParams += entry.elements;
  }
  return quantizableParams > 0 ? weighted / quantizableParams : 0;
}

function shapesEqual(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((dim, index) => dim === right[index]);
}

export function verifyWspKldRecipeIntegrity(
  recipe: WspKldRecipe,
  manifest: readonly WspKldTensorDescriptor[],
  reportedShapes?: Readonly<Record<string, readonly number[]>>,
): WspKldIntegrityReport {
  const mismatches: WspKldIntegrityMismatch[] = [];
  const manifestMap = new Map(manifest.map((tensor) => [tensor.name, tensor]));
  const seen = new Set<string>();
  let quantizedTensors = 0;
  let keptTensors = 0;
  for (const alloc of recipe.allocations) {
    seen.add(alloc.name);
    const expected = manifestMap.get(alloc.name);
    if (!expected) {
      mismatches.push({ tensor: alloc.name, code: "unknown-tensor", message: `Recipe names unknown tensor ${alloc.name}.` });
      continue;
    }
    if (!shapesEqual(alloc.shape, expected.shape)) {
      mismatches.push({ tensor: alloc.name, code: "shape-mismatch", message: `Shape mismatch for ${alloc.name}.` });
    }
    if (reportedShapes?.[alloc.name] && !shapesEqual(reportedShapes[alloc.name]!, expected.shape)) {
      mismatches.push({ tensor: alloc.name, code: "shape-mismatch", message: `Evaluated tensor shape changed for ${alloc.name}.` });
    }
    if (alloc.dtype !== expected.dtype) {
      mismatches.push({ tensor: alloc.name, code: "dtype-mismatch", message: `Dtype mismatch for ${alloc.name}.` });
    }
    if (!Number.isFinite(alloc.rebalanceScale) || alloc.rebalanceScale < WSP_KLD_MIN_REBALANCE || alloc.rebalanceScale > WSP_KLD_MAX_REBALANCE) {
      mismatches.push({ tensor: alloc.name, code: "invalid-rebalance", message: `Rebalance scale out of range for ${alloc.name}.` });
    }
    if (alloc.keep) {
      keptTensors += 1;
      continue;
    }
    quantizedTensors += 1;
    if (!isFloatDtype(expected.dtype) || expected.shape.length < 2) {
      mismatches.push({ tensor: alloc.name, code: "non-quantizable-mutated", message: `Tensor ${alloc.name} cannot be quantized.` });
      continue;
    }
    if (!alloc.bits || !(WSP_KLD_ALLOWED_BITS as readonly number[]).includes(alloc.bits)) {
      mismatches.push({ tensor: alloc.name, code: "invalid-bits", message: `Unsupported bit width on ${alloc.name}.` });
      continue;
    }
    if (!alloc.groupSize || !(WSP_KLD_ALLOWED_GROUP_SIZES as readonly number[]).includes(alloc.groupSize)) {
      mismatches.push({ tensor: alloc.name, code: "invalid-group-size", message: `Unsupported group size on ${alloc.name}.` });
      continue;
    }
    const lastDim = expected.shape[expected.shape.length - 1] ?? 0;
    if (lastDim <= 0 || lastDim % alloc.groupSize !== 0) {
      mismatches.push({ tensor: alloc.name, code: "group-indivisible", message: `Last dimension ${lastDim} of ${alloc.name} does not divide by ${alloc.groupSize}.` });
      continue;
    }
    const packedBits = lastDim * alloc.bits;
    if (packedBits % 32 !== 0 || (lastDim / alloc.groupSize) * alloc.groupSize * alloc.bits !== (packedBits / 32) * 32) {
      mismatches.push({ tensor: alloc.name, code: "packed-width-mismatch", message: `Packed U32 width mismatch on ${alloc.name}.` });
    }
  }
  for (const expected of manifest) {
    if (!seen.has(expected.name)) {
      mismatches.push({ tensor: expected.name, code: "missing-tensor", message: `Manifest tensor ${expected.name} missing from recipe.` });
    }
  }
  const recomputedBpw = computeRecipeAverageBpw(recipe.allocations);
  if (recomputedBpw > recipe.targetBpw + WSP_KLD_BPW_TOLERANCE) {
    mismatches.push({
      tensor: "*",
      code: "bpw-budget-exceeded",
      message: `Average bpw ${recomputedBpw.toFixed(3)} exceeds target ${recipe.targetBpw.toFixed(3)}.`,
    });
  }
  return { ok: mismatches.length === 0, checkedTensors: manifest.length, quantizedTensors, keptTensors, mismatches };
}

export function canonicalWspKldReceiptJson(receipt: Omit<WspKldReceipt, "receiptHash" | "signature">): string {
  return canonicalJson(receipt);
}
