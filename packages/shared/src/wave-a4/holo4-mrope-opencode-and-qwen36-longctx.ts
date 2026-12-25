// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export type ContractFailure = { readonly ok: false; readonly code: string; readonly message: string };
export type ContractResult<T> = ({ readonly ok: true } & T) | ContractFailure;

const fail = (code: string, message: string): ContractFailure => ({ ok: false, code, message });
const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const isSafeInt = (v: unknown, min = 0): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const COMMERCIAL_SPDX = new Set(["Apache-2.0", "MIT", "BSD-3-Clause", "BSD-2-Clause"]);
const NONCOMMERCIAL_RE = /gigachat|non[-_\s]?commercial|cc-by-nc|research[-_\s]?only/iu;

export const HOLO4_MROPE_DEFAULTS = {
  supportedModels: ["Holo4-27B", "Holo4-35B-A3B"] as const,
  mropeSection: [11, 11, 10] as const, headDim: 128, maxPositionEmbeddings: 262_144,
} as const;

export type MRopeSegment =
  | { readonly kind: "text"; readonly tokenCount: number }
  | { readonly kind: "vision"; readonly gridT: number; readonly gridH: number; readonly gridW: number };
export interface PerCacheMRopeState {
  readonly slotId: string; readonly cacheLength: number;
  readonly nextBasePosition: number; readonly positionDelta: number;
}
export interface BatchMRopeSlotInput {
  readonly slotId: string; readonly priorState?: PerCacheMRopeState; readonly segments: readonly MRopeSegment[];
}
export interface MRopeConfig {
  readonly mropeSection: readonly [number, number, number]; readonly headDim: number;
  readonly maxPositionEmbeddings: number; readonly interleaved?: boolean;
}
export interface PlannedSlotMRope {
  readonly slotId: string; readonly incomingTokens: number; readonly leftPadTokens: number;
  readonly paddedTotalLength: number; readonly temporal: readonly number[]; readonly height: readonly number[];
  readonly width: readonly number[]; readonly keyPaddingMask: readonly boolean[]; readonly nextState: PerCacheMRopeState;
}
export interface BatchMRopePlan {
  readonly mropeSection: readonly [number, number, number]; readonly interleaved: boolean;
  readonly batchMaxTotalLength: number; readonly crossSlotIsolated: true; readonly slots: readonly PlannedSlotMRope[];
}

function validateMRopeConfig(raw: unknown): ContractResult<{ readonly config: Required<MRopeConfig> }> {
  const c = asRecord(raw);
  if (!c) return fail("invalid_mrope_config", "M-RoPE config must be an object");
  const sec = c.mropeSection;
  if (!Array.isArray(sec) || sec.length !== 3 || !sec.every((n) => isSafeInt(n, 1))) {
    return fail("invalid_mrope_section", "mropeSection must be three positive integers [t, h, w]");
  }
  const headDim = c.headDim;
  const maxPos = c.maxPositionEmbeddings;
  const interleaved = c.interleaved ?? true;
  if (!isSafeInt(headDim, 8) || headDim % 2 !== 0 || typeof interleaved !== "boolean") {
    return fail("invalid_mrope_head_dim", "headDim must be an even integer >= 8");
  }
  if (((sec[0] as number) + (sec[1] as number) + (sec[2] as number)) * 2 > headDim) {
    return fail("mrope_section_exceeds_head_dim", "2 * sum(mropeSection) must not exceed headDim");
  }
  if (!isSafeInt(maxPos, 1024)) return fail("invalid_max_position", "maxPositionEmbeddings must be >= 1024");
  return {
    ok: true,
    config: { mropeSection: [sec[0] as number, sec[1] as number, sec[2] as number], headDim, maxPositionEmbeddings: maxPos, interleaved },
  };
}

export function planBatchMRopePositions(
  slotsInput: unknown,
  configInput: unknown = HOLO4_MROPE_DEFAULTS,
): ContractResult<{ readonly plan: BatchMRopePlan }> {
  const cfgRes = validateMRopeConfig(configInput);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.config;
  if (!Array.isArray(slotsInput) || slotsInput.length === 0) return fail("empty_batch_slots", "Requires >= 1 slot");
  const seenSlots = new Set<string>();
  const built: { slotId: string; incomingTokens: number; temporal: number[]; height: number[]; width: number[]; nextState: PerCacheMRopeState }[] = [];

  for (let s = 0; s < slotsInput.length; s++) {
    const slot = asRecord(slotsInput[s]);
    if (!slot || typeof slot.slotId !== "string" || !slot.slotId.trim()) return fail("invalid_slot_id", `Missing slotId at ${s}`);
    const slotId = slot.slotId.trim();
    if (seenSlots.has(slotId)) return fail("duplicate_slot_id", `Duplicate slotId '${slotId}'`);
    seenSlots.add(slotId);
    let priorLen = 0;
    let basePos = 0;
    if (slot.priorState !== undefined) {
      const p = asRecord(slot.priorState);
      if (!p || p.slotId !== slotId || !isSafeInt(p.cacheLength, 0) || !isSafeInt(p.nextBasePosition, 0) ||
          !isFiniteNum(p.positionDelta) || p.positionDelta !== p.nextBasePosition - p.cacheLength) {
        return fail("corrupted_prior_mrope_state", `Corrupted or cross-slot M-RoPE priorState for '${slotId}'`);
      }
      priorLen = p.cacheLength;
      basePos = p.nextBasePosition;
    }
    const segments = slot.segments;
    if (!Array.isArray(segments) || segments.length === 0) return fail("empty_slot_segments", `Empty segments for '${slotId}'`);
    const temporal: number[] = [];
    const height: number[] = [];
    const width: number[] = [];
    for (const rawSeg of segments) {
      const seg = asRecord(rawSeg);
      if (!seg) return fail("invalid_mrope_segment", `Invalid segment in '${slotId}'`);
      if (seg.kind === "text") {
        if (!isSafeInt(seg.tokenCount, 1)) return fail("invalid_text_segment", "Text tokenCount must be >= 1");
        for (let k = 0; k < seg.tokenCount; k++) {
          const pos = basePos + k;
          temporal.push(pos); height.push(pos); width.push(pos);
        }
        basePos += seg.tokenCount;
      } else if (seg.kind === "vision") {
        if (!isSafeInt(seg.gridT, 1) || !isSafeInt(seg.gridH, 1) || !isSafeInt(seg.gridW, 1)) {
          return fail("invalid_vision_grid", "Vision gridT, gridH, gridW must be integers >= 1");
        }
        const visTokens = seg.gridT * seg.gridH * seg.gridW;
        if (!Number.isSafeInteger(visTokens) || visTokens > cfg.maxPositionEmbeddings) {
          return fail("vision_grid_overflow", "Vision grid token count exceeds maxPositionEmbeddings");
        }
        for (let t = 0; t < seg.gridT; t++) {
          for (let h = 0; h < seg.gridH; h++) {
            for (let w = 0; w < seg.gridW; w++) {
              temporal.push(basePos + t); height.push(basePos + h); width.push(basePos + w);
            }
          }
        }
        basePos += Math.max(seg.gridT, seg.gridH, seg.gridW);
      } else {
        return fail("unknown_mrope_segment_kind", `Unknown segment kind in '${slotId}'`);
      }
    }
    const incomingTokens = temporal.length;
    const totalLen = priorLen + incomingTokens;
    if (totalLen > cfg.maxPositionEmbeddings || basePos > cfg.maxPositionEmbeddings) {
      return fail("mrope_context_exceeded", `Slot '${slotId}' exceeds maxPositionEmbeddings`);
    }
    built.push({
      slotId, incomingTokens, temporal, height, width,
      nextState: { slotId, cacheLength: totalLen, nextBasePosition: basePos, positionDelta: basePos - totalLen },
    });
  }
  const batchMaxTotalLength = Math.max(...built.map((b) => b.nextState.cacheLength));
  const slots: PlannedSlotMRope[] = built.map((item) => {
    const leftPadTokens = batchMaxTotalLength - item.nextState.cacheLength;
    const keyPaddingMask = Array.from({ length: batchMaxTotalLength }, (_, i) => i >= leftPadTokens);
    return { ...item, leftPadTokens, paddedTotalLength: batchMaxTotalLength, keyPaddingMask };
  });
  return {
    ok: true,
    plan: { mropeSection: cfg.mropeSection, interleaved: cfg.interleaved, batchMaxTotalLength, crossSlotIsolated: true, slots },
  };
}

export function verifySplitPrefillMRopeEquivalence(
  slotId: string,
  fullSegments: readonly MRopeSegment[],
  chunkedSegments: readonly (readonly MRopeSegment[])[],
  config: MRopeConfig = HOLO4_MROPE_DEFAULTS,
): ContractResult<{ readonly totalTokens: number; readonly finalState: PerCacheMRopeState }> {
  const single = planBatchMRopePositions([{ slotId, segments: fullSegments }], config);
  if (!single.ok) return single;
  const fullSlot = single.plan.slots[0]!;
  if (chunkedSegments.length === 0) return fail("empty_split_chunks", "Split prefill requires >= 1 chunk");
  const accT: number[] = [];
  const accH: number[] = [];
  const accW: number[] = [];
  let state: PerCacheMRopeState | undefined;
  for (const chunk of chunkedSegments) {
    const step = planBatchMRopePositions([{ slotId, priorState: state, segments: chunk }], config);
    if (!step.ok) return step;
    const slot = step.plan.slots[0]!;
    accT.push(...slot.temporal); accH.push(...slot.height); accW.push(...slot.width);
    state = slot.nextState;
  }
  if (!state || accT.length !== fullSlot.temporal.length || state.cacheLength !== fullSlot.nextState.cacheLength ||
      state.nextBasePosition !== fullSlot.nextState.nextBasePosition || state.positionDelta !== fullSlot.nextState.positionDelta) {
    return fail("split_prefill_state_divergence", "Split-prefill M-RoPE final state diverged");
  }
  for (let i = 0; i < accT.length; i++) {
    if (accT[i] !== fullSlot.temporal[i] || accH[i] !== fullSlot.height[i] || accW[i] !== fullSlot.width[i]) {
      return fail("split_prefill_position_divergence", `M-RoPE 3D position mismatch at token ${i}`);
    }
  }
  return { ok: true, totalTokens: accT.length, finalState: state };
}

export type DiscoveredReasoningMode = "activation_steering" | "template_flag" | "think_tags" | "none";
export interface ReasoningCapabilityDiscovery {
  readonly modelId: string; readonly spdxLicense: string; readonly mode: DiscoveredReasoningMode;
  readonly supportedEfforts: readonly string[]; readonly supportsThinkingToggle: boolean;
  readonly defaultEffort: string | null;
}

export function discoverReasoningEffortCapabilities(
  metadataInput: unknown,
): ContractResult<{ readonly capabilities: ReasoningCapabilityDiscovery }> {
  const m = asRecord(metadataInput);
  if (!m || typeof m.modelId !== "string" || !m.modelId.trim()) return fail("invalid_model_metadata", "Requires modelId");
  const modelId = m.modelId.trim();
  const license = typeof m.spdxLicense === "string" ? m.spdxLicense.trim() : "";
  if (NONCOMMERCIAL_RE.test(modelId) || NONCOMMERCIAL_RE.test(license) || !COMMERCIAL_SPDX.has(license)) {
    return fail("noncommercial_model_skipped", `Model '${modelId}' rejected by commercial SPDX license policy`);
  }
  const template = typeof m.chatTemplate === "string" ? m.chatTemplate : "";
  const specialTokens = Array.isArray(m.specialTokens) ? m.specialTokens.filter((t): t is string => typeof t === "string") : [];
  const steering = asRecord(m.reasoningEffortSteering);
  const declared = Array.isArray(m.supportedReasoningEfforts)
    ? m.supportedReasoningEfforts.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map((e) => e.trim())
    : [];
  const hasThinkTags = specialTokens.includes("<think>") || specialTokens.includes("</think>") || template.includes("<think>");
  const hasEnableThinking = template.includes("enable_thinking");
  const hasTemplateEffort = template.includes("reasoning_effort");
  let mode: DiscoveredReasoningMode = "none";
  let efforts: string[] = [];
  if (steering && Object.keys(steering).length > 0) {
    mode = "activation_steering";
    efforts = Object.keys(steering);
  } else if (hasTemplateEffort || declared.length > 0) {
    mode = "template_flag";
    efforts = declared.length > 0 ? [...new Set(declared)] : ["none", "low", "medium", "high"];
  } else if (hasThinkTags || hasEnableThinking) {
    mode = "think_tags";
    efforts = hasEnableThinking ? ["none", "medium"] : ["medium"];
  }
  const defaultEffort = efforts.length === 0 ? null : efforts.includes("medium") ? "medium" : efforts[0]!;
  return {
    ok: true,
    capabilities: {
      modelId, spdxLicense: license, mode, supportedEfforts: efforts,
      supportsThinkingToggle: hasEnableThinking || mode === "activation_steering" || mode === "template_flag",
      defaultEffort,
    },
  };
}

export interface ValidatedOpenCodeProfile {
  readonly modelId: string; readonly variant: "opencode_adapted" | "think_pi";
  readonly toolFormat: "xml_tool_call" | "json_tool_call" | "opencode_patch";
  readonly declaredTools: readonly string[]; readonly maxContextTokens: number;
  readonly deterministicMode: boolean; readonly temperature: number; readonly topP: number;
  readonly presencePenalty: number; readonly maxTurnBudget: number;
}

export function validateQwen38OpenCodeProfile(
  profileInput: unknown,
): ContractResult<{ readonly profile: ValidatedOpenCodeProfile }> {
  const p = asRecord(profileInput);
  if (!p || typeof p.modelId !== "string" || !p.modelId.trim()) return fail("invalid_opencode_profile", "Requires modelId");
  const modelId = p.modelId.trim();
  const license = typeof p.spdxLicense === "string" ? p.spdxLicense.trim() : "";
  if (NONCOMMERCIAL_RE.test(modelId) || !COMMERCIAL_SPDX.has(license)) return fail("noncommercial_model_skipped", "Commercial SPDX required");
  if (p.modelFamily !== "qwen3_8" && p.modelFamily !== "qwen3_5" && p.modelFamily !== "qwen3_5_dense") {
    return fail("invalid_qwen38_family", "Expected Qwen3.8-27B / Qwen3.5 dense family");
  }
  if (!isFiniteNum(p.paramsB) || p.paramsB < 26 || p.paramsB > 28) return fail("invalid_qwen38_param_scale", "Expected ~27B scale");
  const variant = p.variant;
  if (variant !== "opencode_adapted" && variant !== "think_pi") return fail("invalid_opencode_variant", "Invalid variant");
  const toolFormat = p.toolFormat;
  if (toolFormat !== "xml_tool_call" && toolFormat !== "json_tool_call" && toolFormat !== "opencode_patch") {
    return fail("invalid_opencode_tool_format", "Unsupported OpenCode tool format");
  }
  const rawTools = p.declaredTools;
  if (!Array.isArray(rawTools) || rawTools.length === 0 || !rawTools.every((t) => typeof t === "string" && t.trim().length > 0)) {
    return fail("invalid_opencode_tools", "declaredTools must be non-empty strings");
  }
  const tools = rawTools.map((t) => (t as string).trim());
  const toolSet = new Set(tools);
  if (toolSet.size !== tools.length) return fail("duplicate_opencode_tools", "declaredTools contains duplicates");
  if (!(toolSet.has("read") || toolSet.has("read_file")) ||
      !(toolSet.has("edit") || toolSet.has("patch") || toolSet.has("apply_patch")) ||
      !(toolSet.has("bash") || toolSet.has("shell") || toolSet.has("run_command"))) {
    return fail("incomplete_opencode_repo_tools", "Requires read, edit/patch, and bash/shell tools");
  }
  if (!isSafeInt(p.maxContextTokens, 32_768) || p.maxContextTokens > 262_144) {
    return fail("invalid_opencode_context_ceiling", "Context ceiling must be in [32_768, 262_144]");
  }
  const deterministicMode = p.deterministicMode === true;
  const temperature = p.temperature ?? (deterministicMode ? 0 : 0.2);
  const topP = p.topP ?? (deterministicMode ? 1.0 : 0.95);
  const presencePenalty = p.presencePenalty ?? 0;
  const maxTurnBudget = p.maxTurnBudget ?? 48;
  if (!isFiniteNum(temperature) || temperature < 0 || temperature > 0.7 || (deterministicMode && temperature !== 0) ||
      !isFiniteNum(topP) || topP <= 0 || topP > 1 || !isFiniteNum(presencePenalty) || Math.abs(presencePenalty) > 2) {
    return fail("invalid_opencode_sampling", "Invalid deterministic or bounded sampling defaults");
  }
  if (!isSafeInt(maxTurnBudget, 1) || maxTurnBudget > 200) return fail("invalid_turn_budget", "maxTurnBudget must be 1..200");
  return {
    ok: true,
    profile: { modelId, variant, toolFormat, declaredTools: tools, maxContextTokens: p.maxContextTokens, deterministicMode, temperature, topP, presencePenalty, maxTurnBudget },
  };
}

export const QWEN36_35B_A3B_DEFAULTS = {
  modelId: "Qwen3.6-35B-A3B", modelType: "qwen3_5_moe", numLayers: 40, numFullAttentionLayers: 10,
  numRecurrentLayers: 30, numKvHeads: 2, headDim: 256, kvDtypeBytes: 2,
  recurrentStateBytesPerLayer: 2 * 1024 * 1024, pageTokens: 1024,
  ultraLongRegimeMinTokens: 131_072, ultraLongRegimeMaxTokens: 249_000, maxPositionEmbeddings: 262_144,
} as const;

export interface Qwen36LongContextPlan {
  readonly regime: "standard" | "ultra_long_131k_249k" | "extended_over_249k";
  readonly requestedContextTokens: number; readonly admittedContextTokens: number;
  readonly maxSafeContextTokens: number; readonly clamped: boolean;
  readonly kvBytesPerToken: number; readonly kvPageBytes: number; readonly totalKvPages: number;
  readonly pagedKvBytes: number; readonly recurrentStateBytes: number; readonly totalKvAndStateBytes: number;
  readonly prefillChunkTokens: number; readonly decodeKvTileTokens: number; readonly decodeSplitPartitions: number;
  readonly bytesReadPerDecodeToken: number; readonly rooflineTokensPerSec: number;
  readonly estimatedDecodeMsPerToken: number; readonly kvBandwidthShare: number; readonly headroomBytes: number;
}

export function planQwen36UltraLongContextDecode(input: unknown): ContractResult<{ readonly plan: Qwen36LongContextPlan }> {
  const cfg = asRecord(input);
  if (!cfg) return fail("invalid_longctx_input", "Qwen3.6 long-context planner input must be an object");
  const numLayers = cfg.numLayers ?? QWEN36_35B_A3B_DEFAULTS.numLayers;
  const numAttn = cfg.numFullAttentionLayers ?? QWEN36_35B_A3B_DEFAULTS.numFullAttentionLayers;
  const numRec = cfg.numRecurrentLayers ?? QWEN36_35B_A3B_DEFAULTS.numRecurrentLayers;
  const numKvHeads = cfg.numKvHeads ?? QWEN36_35B_A3B_DEFAULTS.numKvHeads;
  const headDim = cfg.headDim ?? QWEN36_35B_A3B_DEFAULTS.headDim;
  const kvDtypeBytes = cfg.kvDtypeBytes ?? QWEN36_35B_A3B_DEFAULTS.kvDtypeBytes;
  const recBytesPerLayer = cfg.recurrentStateBytesPerLayer ?? QWEN36_35B_A3B_DEFAULTS.recurrentStateBytesPerLayer;
  const pageTokens = cfg.pageTokens ?? QWEN36_35B_A3B_DEFAULTS.pageTokens;
  const maxPos = cfg.maxPositionEmbeddings ?? QWEN36_35B_A3B_DEFAULTS.maxPositionEmbeddings;
  if (!isSafeInt(numLayers, 1) || !isSafeInt(numAttn, 1) || !isSafeInt(numRec, 0) || numAttn + numRec !== numLayers ||
      !isSafeInt(numKvHeads, 1) || !isSafeInt(headDim, 32) || !isSafeInt(kvDtypeBytes, 1) || kvDtypeBytes > 4 ||
      !isSafeInt(recBytesPerLayer, 0) || !isSafeInt(pageTokens, 64) || !isSafeInt(maxPos, 131_072)) {
    return fail("invalid_qwen36_geometry", "Invalid Qwen3.6-35B-A3B hybrid MoE attention/KV geometry");
  }
  const reqCtx = cfg.requestedContextTokens;
  const minCtx = cfg.minContextTokens ?? 4096;
  const umaBytes = cfg.unifiedMemoryBytes;
  const osReserve = cfg.osReserveBytes;
  const modelBytes = cfg.residentModelBytes;
  const activeWeightBytes = cfg.activeWeightBytesPerStep;
  const scratchBytes = cfg.workingScratchpadBytes ?? 512 * 1024 * 1024;
  const bwGBs = cfg.memoryBandwidthGBs;
  const clampOnOom = cfg.clampOnOom === true;
  if (!isSafeInt(reqCtx, 1) || reqCtx > maxPos || !isSafeInt(minCtx, 1) || minCtx > maxPos) {
    return fail("invalid_requested_context", `requestedContextTokens must be within [1, ${maxPos}]`);
  }
  if (!isSafeInt(umaBytes, 1) || !isSafeInt(osReserve, 1) || !isSafeInt(modelBytes, 1) ||
      !isSafeInt(activeWeightBytes, 1) || !isSafeInt(scratchBytes, 0) || !isFiniteNum(bwGBs) || bwGBs <= 0) {
    return fail("invalid_uma_or_bandwidth", "Memory sizes and memoryBandwidthGBs must be strictly positive");
  }
  const kvBytesPerToken = numAttn * 2 * numKvHeads * headDim * kvDtypeBytes;
  const kvPageBytes = pageTokens * kvBytesPerToken;
  const recurrentStateBytes = numRec * recBytesPerLayer;
  const usableKvBytes = umaBytes - osReserve - modelBytes - scratchBytes;
  if (usableKvBytes <= recurrentStateBytes) return fail("insufficient_uma_for_long_context", "Resident model and state exhaust UMA");
  const maxSafeContextTokens = Math.min(maxPos, Math.floor((usableKvBytes - recurrentStateBytes) / kvPageBytes) * pageTokens);
  let admittedContextTokens = reqCtx;
  let clamped = false;
  if (reqCtx > maxSafeContextTokens) {
    if (!clampOnOom) return fail("context_exceeds_safe_uma_ceiling", `Requested ${reqCtx} exceeds safe ceiling ${maxSafeContextTokens}`);
    if (maxSafeContextTokens < minCtx) return fail("clamped_context_below_minimum", `Safe ceiling ${maxSafeContextTokens} < min ${minCtx}`);
    admittedContextTokens = maxSafeContextTokens;
    clamped = true;
  }
  const totalKvPages = Math.ceil(admittedContextTokens / pageTokens);
  const pagedKvBytes = totalKvPages * kvPageBytes;
  const totalKvAndStateBytes = pagedKvBytes + recurrentStateBytes;
  if (totalKvAndStateBytes > usableKvBytes) return fail("context_exceeds_safe_uma_ceiling", "Paged KV exceeds usable UMA");
  const regime = admittedContextTokens < QWEN36_35B_A3B_DEFAULTS.ultraLongRegimeMinTokens ? "standard"
    : admittedContextTokens <= QWEN36_35B_A3B_DEFAULTS.ultraLongRegimeMaxTokens ? "ultra_long_131k_249k" : "extended_over_249k";
  const prefillChunkTokens = Math.min(admittedContextTokens, admittedContextTokens >= 196_608 ? 512 : admittedContextTokens >= 131_072 ? 1024 : 2048);
  const decodeKvTileTokens = admittedContextTokens > 249_000 ? 1024 : admittedContextTokens >= 131_072 ? 2048 : 4096;
  const bytesReadPerDecodeToken = activeWeightBytes + totalKvAndStateBytes;
  const rooflineTokensPerSec = (bwGBs * 1e9) / bytesReadPerDecodeToken;
  return {
    ok: true,
    plan: {
      regime, requestedContextTokens: reqCtx, admittedContextTokens, maxSafeContextTokens, clamped,
      kvBytesPerToken, kvPageBytes, totalKvPages, pagedKvBytes, recurrentStateBytes, totalKvAndStateBytes,
      prefillChunkTokens, decodeKvTileTokens, decodeSplitPartitions: Math.ceil(admittedContextTokens / decodeKvTileTokens),
      bytesReadPerDecodeToken, rooflineTokensPerSec, estimatedDecodeMsPerToken: 1000 / rooflineTokensPerSec,
      kvBandwidthShare: totalKvAndStateBytes / bytesReadPerDecodeToken, headroomBytes: usableKvBytes - totalKvAndStateBytes,
    },
  };
}
