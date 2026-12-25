// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Deterministic offline safetensors affine-quantization + calibration-projection evaluator
// for Weight-Space Programming KLD search (row 3273, specs/wsp-kld-quantization.md).
import type {
  WspKldCalibrationSet,
  WspKldEvaluator,
  WspKldLogitBatch,
  WspKldRecipe,
  WspKldTensorAllocation,
  WspKldTensorDescriptor,
} from "@orvlet/shared/wsp-kld-quantization";
import {
  isFloatDtype,
  shapeElements,
  type WeightDtype,
} from "@orvlet/shared/weight-space";

import { visitSafetensors } from "./safetensorsCheckpoint.js";

const MAX_SAMPLE_ROWS = 8;
const MAX_SAMPLE_COLS = 128;
const CALIBRATION_VOCAB_SIZE = 32;

export const CALIBRATION_CORPUS: Readonly<Record<WspKldCalibrationSet, readonly string[]>> = {
  "text-code-mixed": [
    "function binarySearch(items: number[], target: number): number {",
    "SELECT tenant_id, COUNT(*) FROM invoices GROUP BY tenant_id;",
    "def kl_divergence(p, q): return sum(pi * math.log(pi / qi))",
    "async function verifyChecksum(path: string, expected: string)",
    "The local desktop workbench keeps credentials in OS-backed storage.",
    "Mixed-precision quantization preserves sensitive output projections.",
    "When memory bandwidth dominates decode latency, uniform blocks help.",
    "for (let layer = 0; layer < numLayers; layer += 1) { norm(x); }",
    "struct QuantGroup { scale: f16, bias: f16, packed: [u32; 8] }",
    "Deterministic calibration avoids network fetches and silent drift.",
    "class CalibrationRunner { run(stepCap: number): Receipt }",
    "Every accepted recipe must strictly reduce KL divergence on holdout.",
  ],
  "code-heavy": [
    "export function parseHeader(bytes: Uint8Array): SafetensorsIndex {",
    "impl Iterator for ExpertRouter { type Item = (usize, f32); }",
    "def quantize_affine(w, bits=4, group_size=64, clip=0.94):",
    "CREATE INDEX idx_receipts_sha ON receipts(source_sha256, created_at);",
    "const delta = candidateKld - baselineKld; if (delta >= 0) reject();",
    "template <int BITS> inline float dequant_block(const uint8_t* src);",
    "func verifyEd25519(hash []byte, sig []byte, pub ed25519.PublicKey)",
    "pytest -q tests/test_kld_monotonicity.py --maxfail=1",
    "match recipe.verify(&manifest) { Ok(r) => sign(r), Err(e) => bail!(e) }",
    "type RecipeRule = { pattern: string; bits?: number; keep?: boolean };",
    "let maxLogit = logits.reduce((a, b) => (b > a ? b : a), -Infinity);",
    "assert.equal(receipt.beatUniformBaseline, true);",
  ],
  "text-general": [
    "A calm desktop tool states what was measured and what was assumed.",
    "Statistical divergence measures how a compressed model shifts next-token odds.",
    "Outlier channels in language models carry disproportionate logit variance.",
    "Protecting embedding and output layers stabilizes long-context coherence.",
    "Rebalancing scales damp extreme weights before affine group quantization.",
    "A hard step cap bounds compute time while auditing every rejected move.",
    "Local cryptographic receipts allow offline verification without any server.",
    "Unified memory on Apple Silicon favors aligned block reads during decode.",
    "Compressing a huge sparse model too far degrades reasoning and tool syntax.",
    "Transparent failure semantics refuse corrupted shapes before writing files.",
    "Reproducible calibration seeds make before-and-after deltas comparable.",
    "Users keep full control over which local weights and recipes are retained.",
  ],
};

export interface SampledTensorWeights {
  readonly name: string;
  readonly shape: readonly number[];
  readonly dtype: WeightDtype;
  readonly rows: number;
  readonly cols: number;
  readonly values: Float64Array;
  readonly roleGain: number;
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roleLogitGain(name: string): number {
  const lower = name.toLowerCase();
  if (/(?:lm_head|output\.weight|embed_tokens|token_embd)/u.test(lower)) return 2.8;
  if (/(?:router|mlp\.gate\.weight|gate_inp)/u.test(lower)) return 2.4;
  if (/(?:down_proj|ffn_down|o_proj|attn_output)/u.test(lower)) return 1.8;
  if (/(?:q_proj|k_proj|v_proj|attn_q|attn_k|attn_v)/u.test(lower)) return 1.3;
  return 0.55;
}

function affineQuantizeRow(
  source: Float64Array,
  rowOffset: number,
  cols: number,
  bits: number,
  groupSize: number,
  rebalanceScale: number,
): Float64Array {
  const out = new Float64Array(cols);
  const levels = (1 << bits) - 1;
  const effectiveGroup = Math.min(groupSize, cols);
  for (let start = 0; start < cols; start += effectiveGroup) {
    const end = Math.min(cols, start + effectiveGroup);
    let min = Infinity;
    let max = -Infinity;
    for (let c = start; c < end; c += 1) {
      const value = source[rowOffset + c]!;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    const center = (min + max) * 0.5;
    const half = (max - min) * 0.5 * rebalanceScale;
    const lo = center - half;
    const hi = center + half;
    const step = levels > 0 ? (hi - lo) / levels : 0;
    for (let c = start; c < end; c += 1) {
      const raw = source[rowOffset + c]!;
      if (step <= 0) {
        out[c] = center;
        continue;
      }
      const clamped = raw < lo ? lo : raw > hi ? hi : raw;
      const q = Math.round((clamped - lo) / step);
      out[c] = lo + q * step;
    }
  }
  return out;
}

export async function extractCheckpointTensors(path: string) {
  const manifest: WspKldTensorDescriptor[] = [];
  const sampled = new Map<string, SampledTensorWeights>();
  let parameterCount = 0;

  let sampleBytes = 0;
  const source = await visitSafetensors(path, async (entry, sample) => {
    const elements = shapeElements(entry.shape);
    parameterCount += elements;
    const window = await sample(MAX_SAMPLE_ROWS, MAX_SAMPLE_COLS);
    const values = Float64Array.from(window.flat());
    let count = 0;
    let absSum = 0;
    let maxAbs = 0;
    let sum = 0;
    let sqSum = 0;
    for (const value of values) {
      if (!Number.isFinite(value)) continue;
      count += 1;
      sum += value;
      sqSum += value * value;
      const abs = Math.abs(value);
      absSum += abs;
      if (abs > maxAbs) maxAbs = abs;
    }
    const mean = count > 0 ? sum / count : 0;
    const variance = count > 0 ? Math.max(0, sqSum / count - mean * mean) : 0;
    manifest.push({
      name: entry.name,
      dtype: entry.dtype,
      shape: [...entry.shape],
      elements,
      absMean: count > 0 ? absSum / count : 0,
      maxAbs,
      variance,
    });
    if (isFloatDtype(entry.dtype) && entry.shape.length >= 2 && elements > 0) {
      const totalCols = entry.shape[entry.shape.length - 1] ?? 0;
      const totalRows = shapeElements(entry.shape.slice(0, -1));
      const rows = Math.min(totalRows, MAX_SAMPLE_ROWS);
      const cols = Math.min(totalCols, MAX_SAMPLE_COLS);
      sampleBytes += values.byteLength;
      if (sampleBytes > 128 * 1024 ** 2) throw new Error("Checkpoint exceeds the bounded evaluation sample budget.");
      sampled.set(entry.name, {
        name: entry.name,
        shape: entry.shape,
        dtype: entry.dtype,
        rows,
        cols,
        values,
        roleGain: roleLogitGain(entry.name),
      });
    }
  });
  return { manifest, sampled, parameterCount, source };
}

export function createOfflineSafetensorsEvaluator(
  sampled: Map<string, SampledTensorWeights>,
  calibrationSet: WspKldCalibrationSet,
): WspKldEvaluator {
  const probes = CALIBRATION_CORPUS[calibrationSet];
  const reportedShapes: Record<string, readonly number[]> = {};
  for (const tensor of sampled.values()) reportedShapes[tensor.name] = tensor.shape;

  const projectTensor = (tensor: SampledTensorWeights, alloc: WspKldTensorAllocation | undefined, logits: Float64Array[]) => {
    const baseSeed = hashSeed(`${calibrationSet}:${tensor.name}`);
    const projRng = mulberry32(baseSeed ^ 0x9e3779b9);
    const vocabProjection = new Float64Array(tensor.rows * CALIBRATION_VOCAB_SIZE);
    for (let i = 0; i < vocabProjection.length; i += 1) vocabProjection[i] = (projRng() - 0.5) * 0.45;
    const quantizedRows =
      alloc && !alloc.keep && alloc.bits && alloc.groupSize
        ? Array.from({ length: tensor.rows }, (_, r) =>
            affineQuantizeRow(tensor.values, r * tensor.cols, tensor.cols, alloc.bits!, alloc.groupSize!, alloc.rebalanceScale),
          )
        : null;

    for (let p = 0; p < probes.length; p += 1) {
      const actRng = mulberry32(hashSeed(`${probes[p]!}:${tensor.name}:${p}`));
      const act = new Float64Array(tensor.cols);
      const invSqrt = 1 / Math.sqrt(Math.max(1, tensor.cols));
      for (let c = 0; c < tensor.cols; c += 1) act[c] = (actRng() * 2 - 1) * invSqrt;
      const target = logits[p]!;
      for (let r = 0; r < tensor.rows; r += 1) {
        let dot = 0;
        if (quantizedRows) {
          const row = quantizedRows[r]!;
          for (let c = 0; c < tensor.cols; c += 1) dot += row[c]! * act[c]!;
        } else {
          const offset = r * tensor.cols;
          for (let c = 0; c < tensor.cols; c += 1) dot += tensor.values[offset + c]! * act[c]!;
        }
        const scaled = dot * tensor.roleGain;
        const projBase = r * CALIBRATION_VOCAB_SIZE;
        for (let v = 0; v < CALIBRATION_VOCAB_SIZE; v += 1) target[v] = (target[v] ?? 0) + scaled * vocabProjection[projBase + v]!;
      }
    }
  };

  const referenceLogits = probes.map(() => new Float64Array(CALIBRATION_VOCAB_SIZE));
  for (const tensor of sampled.values()) projectTensor(tensor, undefined, referenceLogits);

  return (recipe: WspKldRecipe): WspKldLogitBatch => {
    const candidateLogits = probes.map(() => new Float64Array(CALIBRATION_VOCAB_SIZE));
    const allocMap = new Map(recipe.allocations.map((a) => [a.name, a]));
    for (const tensor of sampled.values()) projectTensor(tensor, allocMap.get(tensor.name), candidateLogits);
    return { referenceLogits, candidateLogits, reportedShapes };
  };
}
