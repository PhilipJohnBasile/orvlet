// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";
import { percentile } from "../concurrency-knee.js";
import {
  FM70_SERIALIZED_COUNCIL_WEIGHTS_CAP_GB,
  FM70_SINGLE_AGENT_WEIGHTS_CAP_GB,
  FM70_TOTAL_WIRED_CAP_GB,
} from "../local-residency-laws.js";

const count = z.number().int().nonnegative();
const duration = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveMs = duration.gt(0);
const caseId = z.string().min(1).max(256);
const startsWithThink = /^\s*(?:(?:<\|assistant\|>|<\|im_start\|>assistant)\s*)?(?:<think>|<\/think>|<\|think\|>|<\|\/think\|>)/u;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const prefill = z.strictObject({
  coldReset: z.boolean(),
  chunks: z.array(count.positive()).max(262_144),
});
const pathReceipt = z.strictObject({
  rope: z.literal("mx.fast.rope"),
  prefill,
  outputSha256: sha256,
});
const parityCase = z.strictObject({
  id: caseId,
  phase: z.enum(["cold", "warm"]),
  promptTokens: count.positive(),
  lcp: count,
  stock: pathReceipt,
  ar: pathReceipt,
  speculative: pathReceipt,
});
export const speculativeParityReceiptSchema = z.strictObject({
  cases: z.array(parityCase).min(2).max(100_000),
  precision: z.strictObject({
    fp32Modules: z.tuple([z.enum(["model.norm", "lm_head"]), z.enum(["model.norm", "lm_head"])]),
    kvDtype: z.enum(["bf16", "fp16"]),
    arP50Ms: z.strictObject({ nativeBf16: positiveMs, nativeFp16: positiveMs, boundaryFp32: positiveMs }),
  }),
  recursion: z.strictObject({
    return_both: z.literal(true),
    state: z.literal("pre_norm"),
    taps: z.literal("pre_final_norm"),
    perTapRmsNorm: z.literal(true),
    projection: z.literal("3H->H"),
    hiddenCosineWeight: z.literal(0),
  }),
});

export type SpeculativeParityReceipt = z.infer<typeof speculativeParityReceiptSchema>;

export function evaluateSpeculativeParityReceipt(input: unknown) {
  const parsed = speculativeParityReceiptSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_parity_receipt" } as const;
  const { cases, precision } = parsed.data;
  const seen = new Set<string>();
  const phases = new Set<string>();
  const stockVsAr: string[] = [];
  const arVsSpeculative: string[] = [];
  const sharedFastPath: string[] = [];
  const invalidGeometry: string[] = [];
  for (const row of cases) {
    if (seen.has(row.id)) return { ok: false, code: "duplicate_parity_case" } as const;
    seen.add(row.id);
    phases.add(row.phase);
    const { prefill: stockPrefill } = row.stock;
    const mustReset = row.phase === "cold" || (row.promptTokens >= 32 && row.lcp < 16);
    const expectedTokens = row.promptTokens - (stockPrefill.coldReset ? 0 : row.lcp);
    const matches = [row.stock, row.ar, row.speculative].every(({ prefill: geometry }) =>
      geometry.coldReset === stockPrefill.coldReset &&
      geometry.chunks.length === stockPrefill.chunks.length &&
      geometry.chunks.every((tokens, index) => tokens === stockPrefill.chunks[index]),
    );
    if (row.lcp > row.promptTokens || (row.phase === "cold" && row.lcp !== 0) ||
      (mustReset && !stockPrefill.coldReset) || !matches ||
      stockPrefill.chunks.reduce((sum, tokens) => sum + tokens, 0) !== expectedTokens) {
      invalidGeometry.push(row.id);
    }
    if (row.stock.outputSha256 !== row.ar.outputSha256) {
      stockVsAr.push(row.id);
      if (row.ar.outputSha256 === row.speculative.outputSha256) sharedFastPath.push(row.id);
    }
    if (row.ar.outputSha256 !== row.speculative.outputSha256) arVsSpeculative.push(row.id);
  }
  const diagnostics = {
    stock_vs_ar: { compared: cases.length, mismatches: stockVsAr },
    ar_vs_speculative: { compared: cases.length, mismatches: arVsSpeculative },
    invalidGeometry,
    sharedFastPath,
    arP50Ms: precision.arP50Ms,
  };
  if (phases.size !== 2 || new Set(precision.fp32Modules).size !== 2 || invalidGeometry.length > 0) {
    return { ok: false, code: "incomplete_or_misaligned_parity", ...diagnostics } as const;
  }
  if (sharedFastPath.length > 0) return { ok: false, code: "FM-SHARED-FAST-PATH-BUG", ...diagnostics } as const;
  if (stockVsAr.length > 0 || arVsSpeculative.length > 0) {
    return { ok: false, code: "bitwise_parity_mismatch", ...diagnostics } as const;
  }
  return { ok: true, ...diagnostics } as const;
}

const timing = z.strictObject({ prefillMs: positiveMs, decodeMs: duration, outputTokens: count });
const benchmarkRow = z.strictObject({
  id: caseId,
  ar: timing,
  speculative: timing,
  eagleOff: timing,
  rounds: count,
  tokensCommittedInRounds: count,
});
export const speculativeTelemetrySchema = z.strictObject({
  targetP50Speedup: positiveMs,
  floor: z.strictObject({ prefillMs: positiveMs, verifyMs: positiveMs, rounds: count }),
  qmv: z.strictObject({
    verifyWidth: count.min(1).max(5),
    kvCopyCacheKey: z.tuple([z.literal("cap"), z.literal("dst_off")]),
    callerKvAliases: z.literal(0),
    mtpLayers: z.literal(1),
    mtpKvBuckets: z.tuple([z.literal(2048), z.literal(4096)]),
    hostReadbacksPerVerify: z.literal(1),
  }),
  cases: z.array(benchmarkRow).min(1).max(100_000),
});

export function metalKvCopyCacheKey(capacity: number, destinationOffset: number): string | null {
  if (!Number.isSafeInteger(capacity) || !Number.isSafeInteger(destinationOffset) ||
    destinationOffset < 0 || destinationOffset >= capacity) return null;
  return `${capacity}:${destinationOffset}`;
}

function summarizeTiming(samples: readonly z.infer<typeof timing>[], outputTokens: number) {
  const prefillMs = samples.reduce((sum, row) => sum + row.prefillMs, 0);
  const decodeMs = samples.reduce((sum, row) => sum + row.decodeMs, 0);
  const totals = samples.map((row) => row.prefillMs + row.decodeMs);
  return {
    prefillMs,
    decodeMs,
    decodeMsPerToken: decodeMs / outputTokens,
    p50Ms: percentile(totals, 50) ?? 0,
    p95Ms: percentile(totals, 95) ?? 0,
  };
}

export function computeIntegerRoundFloorAndTelemetry(input: unknown) {
  const parsed = speculativeTelemetrySchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_telemetry_or_qmv_geometry" } as const;
  const { floor, targetP50Speedup, cases, qmv } = parsed.data;
  const seen = new Set<string>();
  let rounds = 0;
  let roundTokens = 0;
  let promptTau = 0;
  let outputTokens = 0;
  for (const sample of cases) {
    const { ar, speculative, eagleOff, tokensCommittedInRounds } = sample;
    if (seen.has(sample.id) || [speculative, eagleOff].some((mode) => mode.outputTokens !== ar.outputTokens) ||
      [ar, speculative, eagleOff].some((mode) => mode.outputTokens > 0 && mode.decodeMs === 0) ||
      tokensCommittedInRounds > ar.outputTokens || tokensCommittedInRounds < sample.rounds ||
      (sample.rounds === 0 && tokensCommittedInRounds !== 0) ||
      tokensCommittedInRounds > sample.rounds * qmv.verifyWidth) {
      return { ok: false, code: "unmatched_fixed_work" } as const;
    }
    seen.add(sample.id);
    outputTokens += ar.outputTokens;
    rounds += sample.rounds;
    roundTokens += tokensCommittedInRounds;
    promptTau += sample.rounds === 0 ? 1 : tokensCommittedInRounds / sample.rounds;
  }
  if (outputTokens === 0) return { ok: false, code: "empty_fixed_work" } as const;
  if (![outputTokens, rounds, roundTokens].every(Number.isSafeInteger)) {
    return { ok: false, code: "invalid_telemetry_counters" } as const;
  }
  const ar = summarizeTiming(cases.map((row) => row.ar), outputTokens);
  const speculative = summarizeTiming(cases.map((row) => row.speculative), outputTokens);
  const eagleOff = summarizeTiming(cases.map((row) => row.eagleOff), outputTokens);
  const hardwareFloorMs = floor.prefillMs + floor.rounds * floor.verifyMs;
  const p50BudgetMs = ar.p50Ms / targetP50Speedup;
  const p50Speedup = ar.p50Ms / speculative.p50Ms;
  const p95Speedup = ar.p95Ms / speculative.p95Ms;
  const tokSpeedup = ar.decodeMs / speculative.decodeMs;
  if (![p50BudgetMs, p50Speedup, p95Speedup, tokSpeedup].every(Number.isFinite)) {
    return { ok: false, code: "invalid_telemetry_ratio" } as const;
  }
  return {
    ok: true, hardwareFloorMs, p50BudgetMs, floorAllowsTarget: hardwareFloorMs <= p50BudgetMs,
    measuredP50MeetsTarget: p50Speedup >= targetP50Speedup,
    ar, speculative, eagleOff, outputTokens, p50Speedup, p95Speedup, tokSpeedup,
    promptMeanTau: promptTau / cases.length, globalTau: rounds === 0 ? null : roundTokens / rounds,
  } as const;
}

const checkpointLoad = z.strictObject({
  transformerLayers: count.min(1).max(10_000),
  hasVisionTower: z.boolean(),
  textOnly: z.boolean(),
});

type LoadStep =
  | { kind: "materialize"; target: "shared" | "vision_tower" }
  | { kind: "materialize"; target: "transformer_layer"; layerIndex: number }
  | { kind: "sync" };

export function planLazyLayerwiseMetalLoad(input: unknown) {
  const parsed = checkpointLoad.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_layerwise_load_input" } as const;
  const { transformerLayers, hasVisionTower, textOnly } = parsed.data;
  if (!textOnly && !hasVisionTower) return { ok: false, code: "vision_tower_missing" } as const;
  const steps: LoadStep[] = [{ kind: "materialize", target: "shared" }];
  for (let layerIndex = 0; layerIndex < transformerLayers; layerIndex++) {
    steps.push({ kind: "materialize", target: "transformer_layer", layerIndex });
    if ((layerIndex + 1) % 8 === 0) steps.push({ kind: "sync" });
  }
  const useVision = hasVisionTower && !textOnly;
  if (useVision) steps.push({ kind: "materialize", target: "vision_tower" });
  if (transformerLayers % 8 !== 0 || useVision) steps.push({ kind: "sync" });
  return { ok: true, lazy: true, steps } as const;
}

export const specDecPrecisionCurveSchema = z.strictObject({
  cases: count.positive(),
  outputTokens: count.positive(),
  verifyWidth: count.min(2),
  points: z.array(z.strictObject({
    bits: z.enum(["2", "2-mixed", "4", "6", "8", "16"]),
    arDecodeMs: positiveMs,
    speculativeDecodeMs: positiveMs,
    wallMs: positiveMs,
    solved: count,
  })).length(6),
});

export function auditCrossBitwidthSpecDecCurve(input: unknown) {
  const parsed = specDecPrecisionCurveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_precision_curve" } as const;
  const { cases, outputTokens, verifyWidth, points } = parsed.data;
  const curve = points.map((point) => ({
    bits: point.bits,
    verifyTokensPerSecond: outputTokens / (point.speculativeDecodeMs / 1_000),
    solvesPerHour: point.solved / (point.wallMs / 3_600_000),
    speedup: point.arDecodeMs / point.speculativeDecodeMs,
    codingCollapsed: (point.bits === "2" || point.bits === "2-mixed") && point.solved === 0,
  }));
  if (new Set(points.map((point) => point.bits)).size !== points.length ||
    points.some((point) => point.solved > cases || point.wallMs < point.speculativeDecodeMs) ||
    curve.some((point) => ![point.verifyTokensPerSecond, point.solvesPerHour, point.speedup].every(Number.isFinite))) {
    return { ok: false, code: "invalid_matched_precision_curve" } as const;
  }
  const six = curve.find((point) => point.bits === "6");
  const qmm6BitCliff = six !== undefined && curve
    .filter((point) => point.bits === "4" || point.bits === "8")
    .every((neighbor) => six.verifyTokensPerSecond < neighbor.verifyTokensPerSecond);
  const blockedBits = curve.filter((point) => point.codingCollapsed).map((point) => point.bits);
  const diagnostics = { verifyWidth, curve, qmm6BitCliff, blockedBits };
  return blockedBits.length === 0
    ? { ok: true, ...diagnostics } as const
    : { ok: false, code: "two_bit_coding_collapse", ...diagnostics } as const;
}

const pid = count.min(1).max(0x7fffffff);
const generation = count.positive();
export const METAL_TURN_TOKEN_BYTES = 64;

export function validateMetalTurnTokenRecord(record: unknown, expectedOwnerPid: number, expectedGeneration: number): boolean {
  if (!(record instanceof Uint8Array) || record.byteLength !== METAL_TURN_TOKEN_BYTES ||
    !pid.safeParse(expectedOwnerPid).success || !generation.safeParse(expectedGeneration).success) return false;
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  return view.getUint32(0, true) === 1 && view.getUint32(4, true) === expectedOwnerPid &&
    view.getBigUint64(8, true) === BigInt(expectedGeneration) && record.subarray(16).every((value) => value === 0);
}

const processReceipt = z.strictObject({
  role: z.enum(["reflex", "agent"]),
  pid,
  startMs: duration,
  endMs: positiveMs,
  specDecActive: z.boolean(),
});
export const coResidencyServingReceiptSchema = z.strictObject({
  processes: z.tuple([processReceipt, processReceipt]),
  swapBeforeBytes: count,
  swapAfterBytes: count,
  prefillChunk: count.positive(),
  diskCacheGiB: duration,
  mode: z.enum(["single-agent", "serialized-council"]),
  hostWiredCeilingBytes: count.positive(),
  weightsBytes: count.positive(),
  kvBytes: count,
  scratchBytes: count,
  reflexP99Ms: positiveMs,
  canary: z.strictObject({
    enableThinking: z.literal(false),
    rawOutput: z.string().max(1_048_576),
    assistantPrefill: z.string().max(4096),
    generatedTokens: count.positive(),
    thinkingTokens: count,
    rlMultiTurnAgent: z.boolean(),
    evaluation: z.enum(["single-shot-no-think", "native-multi-turn"]),
  }),
  turnToken: z.strictObject({ bytes: z.instanceof(Uint8Array), ownerPid: pid, generation }),
});

export function validateTwoProcessCoresidencyAndServingHygiene(input: unknown) {
  const parsed = coResidencyServingReceiptSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_serving_receipt" } as const;
  const receipt = parsed.data;
  const [first, second] = receipt.processes;
  const errors: string[] = [];
  if (first.pid === second.pid || first.role === second.role || !first.specDecActive || !second.specDecActive ||
    Math.max(first.startMs, second.startMs) >= Math.min(first.endMs, second.endMs)) {
    errors.push("independent_overlapping_specdec_processes_required");
  }
  if (receipt.swapAfterBytes !== receipt.swapBeforeBytes) errors.push("swap_delta_must_be_zero");
  if (receipt.prefillChunk > 256) errors.push("prefill_chunk_exceeds_256");
  if (receipt.diskCacheGiB !== 0) errors.push("disk_cache_must_be_disabled");
  const weightsCapGb = receipt.mode === "single-agent"
    ? FM70_SINGLE_AGENT_WEIGHTS_CAP_GB : FM70_SERIALIZED_COUNCIL_WEIGHTS_CAP_GB;
  const wiredBytes = receipt.weightsBytes + receipt.kvBytes + receipt.scratchBytes;
  if (receipt.weightsBytes > weightsCapGb * 1e9) errors.push("resident_weights_cap");
  if (wiredBytes > Math.min(FM70_TOTAL_WIRED_CAP_GB * 1e9, receipt.hostWiredCeilingBytes)) errors.push("total_wired_cap");
  if (receipt.reflexP99Ms > 70) errors.push("reflex_p99_exceeds_70_ms");
  const { canary, turnToken } = receipt;
  const forcedThinking = startsWithThink.test(canary.rawOutput) || startsWithThink.test(canary.assistantPrefill) ||
    canary.thinkingTokens > 0;
  if (!canary.rawOutput.trim() || canary.thinkingTokens > canary.generatedTokens) errors.push("invalid_canary");
  if (forcedThinking) errors.push("forced_thinking_with_flag_disabled");
  if (canary.rlMultiTurnAgent && canary.evaluation !== "native-multi-turn") {
    errors.push("native_multi_turn_evaluation_required");
  }
  if (!(turnToken.ownerPid === first.pid || turnToken.ownerPid === second.pid) ||
    !validateMetalTurnTokenRecord(turnToken.bytes, turnToken.ownerPid, turnToken.generation)) {
    errors.push("invalid_metal_turn_token");
  }
  return { ok: errors.length === 0, errors, forcedThinking, wiredBytes } as const;
}
