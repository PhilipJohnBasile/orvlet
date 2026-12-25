// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * AE18 Lossless Working-Set Reduction & K13 / FM #70 Apple Silicon Residency Laws (row #3420;
 * specs/council-cpu-training-residency-gates.md). Pure domain runtime invariants.
 */

export const FM70_METAL_WIRED_CEILING_GB = 96 as const;
export const FM70_SINGLE_AGENT_WEIGHTS_CAP_GB = 25 as const;
export const FM70_SERIALIZED_COUNCIL_WEIGHTS_CAP_GB = 59 as const;
export const FM70_TOTAL_WIRED_CAP_GB = 70.2 as const;

export type ResidencyFailure<Code extends string = string> = { readonly ok: false; readonly code: Code; readonly reason: string };
const fail = <C extends string>(code: C, reason: string): ResidencyFailure<C> => ({ ok: false, code, reason });
const SHA256_RE = /^[0-9a-f]{64}$/iu;

// ---- 1. Dynamic Headroom MoE Residency Budgeter & FM #70 96 GB Metal Wired Caps ---------------

export type ResidencyServingMode = "single-agent" | "serialized-council" | "single-resident-offline-teacher";

export interface DynamicMoeResidencyInput {
  readonly mode: ResidencyServingMode;
  readonly metalWiredCeilingGb?: number;
  readonly denseTrunkGb: number;
  readonly coResidentSidecarWeightsGb?: number;
  readonly kvCacheGb: number;
  readonly scratchGb: number;
  readonly osAllocatorHeadroomGb: number;
  readonly routedExpertPoolGb: number;
  readonly totalRoutedExperts: number;
  readonly staticExpertSplitRatio?: number;
  readonly pcieCpuGpuSplitOffload?: boolean;
}

export type DynamicMoeResidencyErrorCode =
  | "FM-STATIC-RESIDENCY-SPLIT"
  | "FM-PCIE-OFFLOAD-UNIFIED-MISMATCH"
  | "FM70_SINGLE_AGENT_CAP_EXCEEDED"
  | "FM70_SERIALIZED_COUNCIL_CAP_EXCEEDED"
  | "FM70_TOTAL_WIRED_CAP_EXCEEDED"
  | "INSUFFICIENT_DYNAMIC_HEADROOM"
  | "INVALID_RESIDENCY_INPUT";

export type DynamicMoeResidencyResult =
  | {
      readonly ok: true;
      readonly reservedFixedGb: number;
      readonly expertHeadroomGb: number;
      readonly residentExpertGb: number;
      readonly residentExpertCount: number;
      readonly totalLiveWeightsGb: number;
      readonly totalWiredGb: number;
    }
  | ResidencyFailure<DynamicMoeResidencyErrorCode>;

export function computeDynamicMoeResidencyBudget(input: DynamicMoeResidencyInput): DynamicMoeResidencyResult {
  if (input.staticExpertSplitRatio !== undefined) {
    return fail("FM-STATIC-RESIDENCY-SPLIT", "Static percentage expert residency splits are forbidden; reserve fixed commitments first.");
  }
  if (input.pcieCpuGpuSplitOffload === true) {
    return fail("FM-PCIE-OFFLOAD-UNIFIED-MISMATCH", "Discrete-GPU PCIe CPU/GPU offload splits contend on Apple Silicon unified memory.");
  }
  const sidecarGb = input.coResidentSidecarWeightsGb ?? 0;
  const ceilingGb = input.metalWiredCeilingGb ?? FM70_METAL_WIRED_CEILING_GB;
  if (
    [ceilingGb, input.denseTrunkGb, sidecarGb, input.kvCacheGb, input.scratchGb, input.osAllocatorHeadroomGb, input.routedExpertPoolGb].some((v) => !Number.isFinite(v) || v < 0) ||
    input.denseTrunkGb <= 0 ||
    input.osAllocatorHeadroomGb <= 0 ||
    !Number.isInteger(input.totalRoutedExperts) ||
    input.totalRoutedExperts < 0
  ) {
    return fail("INVALID_RESIDENCY_INPUT", "Residency dimensions must be finite, with positive denseTrunkGb and osAllocatorHeadroomGb.");
  }
  const reservedFixedGb = input.denseTrunkGb + sidecarGb + input.kvCacheGb + input.scratchGb + input.osAllocatorHeadroomGb;
  const baseWeightsGb = input.denseTrunkGb + sidecarGb;
  if (input.mode === "single-agent" && baseWeightsGb > FM70_SINGLE_AGENT_WEIGHTS_CAP_GB + 1e-9) {
    return fail("FM70_SINGLE_AGENT_CAP_EXCEEDED", `Live single-agent weights (${baseWeightsGb.toFixed(2)} GB) exceed 25 GB FM #70 cap.`);
  }
  if (input.mode === "serialized-council" && baseWeightsGb > FM70_SERIALIZED_COUNCIL_WEIGHTS_CAP_GB + 1e-9) {
    return fail("FM70_SERIALIZED_COUNCIL_CAP_EXCEEDED", `Live council weights (${baseWeightsGb.toFixed(2)} GB) exceed 59 GB FM #70 cap.`);
  }
  const wiredNonExpertGb = baseWeightsGb + input.kvCacheGb + input.scratchGb;
  if (input.mode !== "single-resident-offline-teacher" && wiredNonExpertGb > FM70_TOTAL_WIRED_CAP_GB + 1e-9) {
    return fail("FM70_TOTAL_WIRED_CAP_EXCEEDED", `Total wired memory (${wiredNonExpertGb.toFixed(2)} GB) exceeds 70.2 GB FM #70 cap.`);
  }
  if (reservedFixedGb > ceilingGb + 1e-9) {
    return fail("INSUFFICIENT_DYNAMIC_HEADROOM", `Fixed commitments (${reservedFixedGb.toFixed(2)} GB) exceed Metal wired ceiling (${ceilingGb.toFixed(2)} GB).`);
  }
  const modeWeightsCap =
    input.mode === "single-agent" ? FM70_SINGLE_AGENT_WEIGHTS_CAP_GB : input.mode === "serialized-council" ? FM70_SERIALIZED_COUNCIL_WEIGHTS_CAP_GB : ceilingGb - input.osAllocatorHeadroomGb;
  const headroomFromCeiling = ceilingGb - reservedFixedGb;
  const headroomFromWeightsCap = Math.max(0, modeWeightsCap - baseWeightsGb);
  const headroomFromWiredCap = input.mode === "single-resident-offline-teacher" ? headroomFromCeiling : Math.max(0, FM70_TOTAL_WIRED_CAP_GB - wiredNonExpertGb);
  const expertHeadroomGb = Math.max(0, Math.min(headroomFromCeiling, headroomFromWeightsCap, headroomFromWiredCap));
  const residentExpertGb = Math.min(input.routedExpertPoolGb, expertHeadroomGb);
  const perExpertGb = input.totalRoutedExperts > 0 ? input.routedExpertPoolGb / input.totalRoutedExperts : 0;
  const residentExpertCount = input.totalRoutedExperts === 0 || perExpertGb === 0 ? 0 : Math.min(input.totalRoutedExperts, Math.floor((residentExpertGb + 1e-12) / perExpertGb));
  const realizedExpertGb = residentExpertCount * perExpertGb;
  const totalLiveWeightsGb = baseWeightsGb + realizedExpertGb;
  return { ok: true, reservedFixedGb, expertHeadroomGb, residentExpertGb: realizedExpertGb, residentExpertCount, totalLiveWeightsGb, totalWiredGb: totalLiveWeightsGb + input.kvCacheGb + input.scratchGb };
}

// ---- 2. Authoritative-Router Digest Binding & Cache Telemetry Laws ----------------------------

export function validateAuthoritativeRouterAtlas(input: {
  readonly activeCheckpointSha256: string;
  readonly atlasCheckpointSha256: string;
  readonly atlasRole: "placement-hint-only" | "override-router" | "hard-mask-experts";
  readonly routerAuthoritativeOnEveryToken: boolean;
  readonly quantImportanceMetric?: "causal-output-perturbation" | "routing-frequency-only";
}): { readonly ok: true; readonly boundDigest: string; readonly placementHintOnly: true } | ResidencyFailure<"FM-ATLAS-ROUTER-OVERRIDE" | "FM-FREQUENCY-AS-IMPORTANCE"> {
  if (!input.routerAuthoritativeOnEveryToken || input.atlasRole !== "placement-hint-only" || !SHA256_RE.test(input.activeCheckpointSha256) || input.activeCheckpointSha256.toLowerCase() !== input.atlasCheckpointSha256.toLowerCase()) {
    return fail("FM-ATLAS-ROUTER-OVERRIDE", "Model router must stay authoritative on every token and atlas must match exact checkpoint SHA-256.");
  }
  if (input.quantImportanceMetric === "routing-frequency-only") {
    return fail("FM-FREQUENCY-AS-IMPORTANCE", "Low-bit expert quantization requires causal sensitivity, not raw routing frequency.");
  }
  return { ok: true, boundDigest: input.activeCheckpointSha256.toLowerCase(), placementHintOnly: true };
}

export function validateExpertCacheLatencyTelemetry(input: {
  readonly hitRate: number;
  readonly missOrderingRecorded?: boolean;
  readonly readMergeabilityRatio?: number;
  readonly ioStallLatencyMs?: number;
  readonly dispatchOrder?: "expert-major-coalesced" | "token-major-scattered";
}): { readonly ok: true } | ResidencyFailure<"FM-HIT-RATE-LATENCY-MISMATCH"> {
  if (!Number.isFinite(input.hitRate) || input.hitRate < 0 || input.hitRate > 1 || input.missOrderingRecorded !== true || input.readMergeabilityRatio === undefined || !Number.isFinite(input.readMergeabilityRatio) || input.ioStallLatencyMs === undefined || !Number.isFinite(input.ioStallLatencyMs) || input.dispatchOrder === "token-major-scattered") {
    return fail("FM-HIT-RATE-LATENCY-MISMATCH", "Cache telemetry must report miss ordering, read mergeability, and stall latency under expert-major coalescing.");
  }
  return { ok: true };
}

// ---- 3. Belady-vs-LRU Headroom Prefetch Gate (FM-BLIND-PREWARM-EVICTION) ----------------------

export function evaluateBeladyPrefetchGate(input: {
  readonly lruHitRate: number;
  readonly beladyHitRate: number;
  readonly lruStallMs: number;
  readonly predictedPrewarmStallMs: number;
  readonly minBeladyHeadroom?: number;
  readonly evictsActiveWorkingSet?: boolean;
}): { readonly ok: true; readonly allowPrefetch: true; readonly beladyGap: number; readonly netStallSavedMs: number } | ResidencyFailure<"FM-BLIND-PREWARM-EVICTION"> {
  const minGap = input.minBeladyHeadroom ?? 0.03;
  const beladyGap = input.beladyHitRate - input.lruHitRate;
  const netStallSavedMs = input.lruStallMs - input.predictedPrewarmStallMs;
  if (!Number.isFinite(beladyGap) || !Number.isFinite(netStallSavedMs) || input.beladyHitRate < input.lruHitRate - 1e-9 || beladyGap < minGap || input.evictsActiveWorkingSet === true || netStallSavedMs <= 0) {
    return fail("FM-BLIND-PREWARM-EVICTION", `Bulk prewarming locked out: Belady-vs-LRU gap (${beladyGap.toFixed(4)}) < ${minGap} or evicts active set.`);
  }
  return { ok: true, allowPrefetch: true, beladyGap, netStallSavedMs };
}

// ---- 4. Rotating-KV Merge/Extract Metadata Round-Trip Validator (FM-KV-SINK-DROP) -------------

export interface RotatingKvSlotState {
  readonly keep: number;
  readonly maxSize: number;
  readonly offset: number;
  readonly writeIdx: number;
  readonly tokenBuffer: readonly number[];
}

export interface BatchedRotatingKvCache { readonly batchSize: number; readonly maxSize: number; readonly slots: readonly RotatingKvSlotState[] }

function isValidRotatingSlot(slot: RotatingKvSlotState): boolean {
  if (!Number.isSafeInteger(slot.keep) || slot.keep < 0 || !Number.isSafeInteger(slot.maxSize) || slot.maxSize <= slot.keep) return false;
  if (!Number.isSafeInteger(slot.offset) || slot.offset < 0 || !Number.isSafeInteger(slot.writeIdx) || slot.writeIdx < 0 || slot.writeIdx > slot.maxSize) return false;
  return slot.tokenBuffer.length === Math.min(slot.offset, slot.maxSize);
}

export function stepRotatingKvSlot(slot: RotatingKvSlotState, newToken: number): RotatingKvSlotState {
  if (slot.offset < slot.maxSize) {
    const nextOff = slot.offset + 1;
    return { keep: slot.keep, maxSize: slot.maxSize, offset: nextOff, writeIdx: nextOff === slot.maxSize ? slot.keep : nextOff, tokenBuffer: [...slot.tokenBuffer, newToken] };
  }
  const ringSpan = slot.maxSize - slot.keep;
  const pos = slot.keep + ((slot.offset - slot.maxSize) % ringSpan);
  const nextBuf = [...slot.tokenBuffer];
  nextBuf[pos] = newToken;
  return { keep: slot.keep, maxSize: slot.maxSize, offset: slot.offset + 1, writeIdx: slot.keep + ((slot.offset - slot.maxSize + 1) % ringSpan), tokenBuffer: nextBuf };
}

export function mergeRotatingKvCaches(slots: readonly RotatingKvSlotState[]): { readonly ok: true; readonly batch: BatchedRotatingKvCache } | ResidencyFailure<"FM-KV-SINK-DROP"> {
  if (slots.length === 0 || slots.some((s) => !isValidRotatingSlot(s))) return fail("FM-KV-SINK-DROP", "Invalid RotatingKVCache slot metadata on merge.");
  const maxSize = slots[0]!.maxSize;
  if (slots.some((s) => s.maxSize !== maxSize)) return fail("FM-KV-SINK-DROP", "Batched RotatingKVCache merge requires matching maxSize.");
  return { ok: true, batch: { batchSize: slots.length, maxSize, slots: slots.map((s) => ({ ...s, tokenBuffer: [...s.tokenBuffer] })) } };
}

export function extractRotatingKvCache(batch: BatchedRotatingKvCache, slotIndex: number): { readonly ok: true; readonly slot: RotatingKvSlotState } | ResidencyFailure<"FM-KV-SINK-DROP"> {
  const slot = batch.slots[slotIndex];
  if (!slot || !isValidRotatingSlot(slot)) return fail("FM-KV-SINK-DROP", `Invalid RotatingKVCache extraction at slot ${slotIndex}.`);
  return { ok: true, slot: { ...slot, tokenBuffer: [...slot.tokenBuffer] } };
}

export function validateRotatingKvRoundTrip(
  before: RotatingKvSlotState,
  after: { readonly keep: unknown; readonly maxSize: unknown; readonly offset: unknown; readonly writeIdx: unknown; readonly tokenBuffer: readonly number[] },
): { readonly ok: true; readonly rotatedPastBoundary: boolean } | ResidencyFailure<"FM-KV-SINK-DROP"> {
  if (typeof after.offset !== "number" || !Number.isSafeInteger(after.offset) || typeof after.keep !== "number" || !Number.isSafeInteger(after.keep) || after.keep !== before.keep || after.maxSize !== before.maxSize || after.offset !== before.offset || after.writeIdx !== before.writeIdx || after.tokenBuffer.length !== before.tokenBuffer.length) {
    return fail("FM-KV-SINK-DROP", "Rotating-KV batch merge/extract altered keep sink count, writeIdx, or scalar integer offset.");
  }
  for (let i = 0; i < before.keep && i < before.tokenBuffer.length; i++) {
    if (after.tokenBuffer[i] !== before.tokenBuffer[i]) return fail("FM-KV-SINK-DROP", `Attention sink token at index ${i} was overwritten.`);
  }
  return { ok: true, rotatedPastBoundary: before.offset > before.maxSize };
}

// ---- 5. Unfused Quantized-KV Prefill Peak-Memory Inversion Guard (FM-UNFUSED-QKV-PEAK) --------

export function guardQuantizedKvPrefillPeak(input: {
  readonly contextTokens: number;
  readonly kvQuantized: boolean;
  readonly hasFusedMetalQkvPrefillKernel: boolean;
  readonly denseFp16PrefillPeakGb: number;
  readonly measuredOrProjectedQuantPrefillPeakGb?: number;
  readonly availablePrefillBudgetGb: number;
}): { readonly ok: true; readonly projectedPeakGb: number; readonly peakInversionRatio: number } | ResidencyFailure<"FM-UNFUSED-QKV-PEAK" | "PREFILL_BUDGET_EXCEEDED"> {
  if (input.denseFp16PrefillPeakGb <= 0 || input.contextTokens <= 0) return fail("PREFILL_BUDGET_EXCEEDED", "Positive contextTokens and denseFp16PrefillPeakGb required.");
  const unfusedPenalty = input.kvQuantized && !input.hasFusedMetalQkvPrefillKernel && input.contextTokens >= 4_096 ? 1.3 : 1;
  const projectedPeakGb = input.measuredOrProjectedQuantPrefillPeakGb ?? input.denseFp16PrefillPeakGb * unfusedPenalty;
  const peakInversionRatio = projectedPeakGb / input.denseFp16PrefillPeakGb;
  if (input.kvQuantized && !input.hasFusedMetalQkvPrefillKernel && peakInversionRatio > 1.05) {
    return fail("FM-UNFUSED-QKV-PEAK", `Unfused quantized-KV prefill at ${input.contextTokens} tokens inflates peak memory ${peakInversionRatio.toFixed(2)}x.`);
  }
  if (projectedPeakGb > input.availablePrefillBudgetGb + 1e-9) return fail("PREFILL_BUDGET_EXCEEDED", `Projected prefill peak (${projectedPeakGb.toFixed(2)} GB) exceeds budget.`);
  return { ok: true, projectedPeakGb, peakInversionRatio };
}

// ---- 6. Automatic B=1 Streamed/Pruned MoE SpecDec Lockout (FM-STREAMED-MOE-SPECULATION) -------

export function evaluateStreamedMoeSpecDecPolicy(input: {
  readonly batchSize: number;
  readonly isMoe: boolean;
  readonly isDiskStreamed: boolean;
  readonly prunedExpertFraction?: number;
  readonly routingCorrelationUM?: number;
  readonly minRoutingCorrelation?: number;
  readonly nonDiskHeadroomGb?: number;
  readonly requiredVerifyHeadroomGb?: number;
}): { readonly ok: true; readonly allowSpeculativeDecoding: true } | ResidencyFailure<"FM-STREAMED-MOE-SPECULATION"> {
  if (!input.isMoe || input.batchSize > 1) return { ok: true, allowSpeculativeDecoding: true };
  if (input.isDiskStreamed) return fail("FM-STREAMED-MOE-SPECULATION", "B=1 speculative decoding is locked out on disk-streamed MoE models.");
  if ((input.prunedExpertFraction ?? 0) >= 0.25) {
    const corr = input.routingCorrelationUM ?? 0;
    const minCorr = input.minRoutingCorrelation ?? 0.85;
    if (corr < minCorr || (input.nonDiskHeadroomGb ?? 0) < (input.requiredVerifyHeadroomGb ?? 4)) {
      return fail("FM-STREAMED-MOE-SPECULATION", `B=1 speculative decoding locked out on heavily pruned MoE (u(M)=${corr.toFixed(2)}).`);
    }
  }
  return { ok: true, allowSpeculativeDecoding: true };
}

// ---- 7. Bounded <= 1.0x Rank-1 Stop-Vector Thinking-Trim Guard (FM-STOP-VECTOR-OVERSTEER) -----

export function applyRank1StopVectorTrim(input: {
  readonly optIn: boolean;
  readonly gain: number;
  readonly stopDirection: readonly number[];
  readonly downProjWeight: readonly (readonly number[])[];
}):
  | { readonly ok: true; readonly updatedWeight: readonly (readonly number[])[]; readonly appliedGain: number; readonly frobeniusDelta: number }
  | ResidencyFailure<"FM-STOP-VECTOR-OVERSTEER" | "STOP_VECTOR_NOT_OPTED_IN" | "INVALID_STOP_VECTOR_SHAPE"> {
  if (!input.optIn) return fail("STOP_VECTOR_NOT_OPTED_IN", "Rank-1 stop-vector thinking trim must be explicitly opt-in.");
  if (!Number.isFinite(input.gain) || input.gain < 0 || input.gain > 1) {
    const tag = input.gain >= 3 ? ">= 3.0x severe collapse regime" : "outside [0.0, 1.0] cap";
    return fail("FM-STOP-VECTOR-OVERSTEER", `Stop-vector scaling (${input.gain}x) is ${tag}; gain must be <= 1.0x.`);
  }
  const rows = input.downProjWeight.length;
  const cols = input.downProjWeight[0]?.length ?? 0;
  if (rows === 0 || cols === 0 || input.stopDirection.length !== rows || input.downProjWeight.some((r) => r.length !== cols)) {
    return fail("INVALID_STOP_VECTOR_SHAPE", "stopDirection length must match downProjWeight row count.");
  }
  let normSq = 0;
  for (const v of input.stopDirection) {
    if (!Number.isFinite(v)) return fail("INVALID_STOP_VECTOR_SHAPE", "Non-finite stopDirection entry.");
    normSq += v * v;
  }
  if (normSq < 1e-18) return fail("INVALID_STOP_VECTOR_SHAPE", "Zero-norm stopDirection cannot form a rank-1 projection.");
  const invNorm = 1 / Math.sqrt(normSq);
  const u = input.stopDirection.map((v) => v * invNorm);
  const uTw = Array.from({ length: cols }, () => 0);
  for (let r = 0; r < rows; r++) {
    const row = input.downProjWeight[r]!;
    for (let c = 0; c < cols; c++) {
      if (!Number.isFinite(row[c]!)) return fail("INVALID_STOP_VECTOR_SHAPE", "Non-finite downProjWeight entry.");
      uTw[c]! += u[r]! * row[c]!;
    }
  }
  let deltaSq = 0;
  const updatedWeight = input.downProjWeight.map((row, r) =>
    row.map((val, c) => {
      const delta = input.gain * u[r]! * uTw[c]!;
      deltaSq += delta * delta;
      return val + delta;
    }),
  );
  return { ok: true, updatedWeight, appliedGain: input.gain, frobeniusDelta: Math.sqrt(deltaSq) };
}

// ---- 8. Paired Bridge Judge Re-Scoring & Flat-Floor Diagnostics -------------------------------

export function validatePairedBridgeJudgeShift(input: {
  readonly baselineJudgeId: string;
  readonly candidateJudgeId: string;
  readonly rawBaselineScore: number;
  readonly rawCandidateScore: number;
  readonly pairedBridgeScores?: readonly { readonly itemId: string; readonly oldJudgeScore: number; readonly newJudgeScore: number }[];
  readonly minBridgeItems?: number;
}): { readonly ok: true; readonly judgeShiftOffset: number; readonly bridgedGain: number } | ResidencyFailure<"FM-UNBRIDGED-JUDGE-SHIFT"> {
  if (input.baselineJudgeId === input.candidateJudgeId) {
    return { ok: true, judgeShiftOffset: 0, bridgedGain: input.rawCandidateScore - input.rawBaselineScore };
  }
  const bridge = input.pairedBridgeScores ?? [];
  const minItems = input.minBridgeItems ?? 30;
  const uniqueIds = new Set(bridge.map((b) => b.itemId));
  if (bridge.length < minItems || uniqueIds.size !== bridge.length || bridge.some((b) => !Number.isFinite(b.oldJudgeScore) || !Number.isFinite(b.newJudgeScore))) {
    return fail("FM-UNBRIDGED-JUDGE-SHIFT", `Judge changed ('${input.baselineJudgeId}' -> '${input.candidateJudgeId}') without >= ${minItems} unique paired bridge items.`);
  }
  const judgeShiftOffset = bridge.reduce((acc, b) => acc + (b.newJudgeScore - b.oldJudgeScore), 0) / bridge.length;
  return { ok: true, judgeShiftOffset, bridgedGain: input.rawCandidateScore - judgeShiftOffset - input.rawBaselineScore };
}

export function detectFlatFloorScaffoldBug(scores: readonly number[]): { readonly ok: true } | ResidencyFailure<"FM-FLAT-FLOOR-SCAFFOLD-BUG"> {
  if (scores.length >= 3 && scores.every((s) => Number.isFinite(s) && Math.abs(s - scores[0]!) <= 1e-9 && s < 0.5)) {
    return fail("FM-FLAT-FLOOR-SCAFFOLD-BUG", "Identical low score floor across >= 3 runs indicates prompt/template/stop-rule bug.");
  }
  return { ok: true };
}
