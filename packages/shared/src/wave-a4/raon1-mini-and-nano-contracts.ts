// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export const RAON1_MINI_SPEC = {
  modelType: "raon1_mini", spdxLicense: "Apache-2.0", totalParamsB: 28.8, activeParamsB: 4.3,
  hiddenSize: 2560, maxPositionEmbeddings: 262_144, kvLoraRank: 512, qLoraRank: 576,
  situBeta: 4.0, situLinearBeta: 25.0, routedExperts: 128, activeExpertsPerToken: 6,
  sharedExperts: 1, scoringFunc: "sigmoid", dflashTargetStreamsPerLayer: 4,
  dflashTargetLayerCount: 5, dflashTargetFeatureSize: 51_200, dflashSwaWindowSize: 2048,
  dflashRopeTheta: 10_000_000, bf16KvBytesPerTokenApprox: 8192,
} as const;

export const RAON_REASONING_EFFORT_ALPHAS = {
  none: 0, low: 0.3, medium: 0.1, high: 0.05, xhigh: 0.02, max: 0,
} as const;
export type RaonReasoningEffort = keyof typeof RAON_REASONING_EFFORT_ALPHAS;
export type RaonNanoQuant = "4bit" | "6bit" | "8bit";
export type RaonNanoMacTierGiB = 8 | 16 | 24 | 36;

export const RAON1_NANO_OS_HEADROOM_FLOOR_GIB: Readonly<Record<RaonNanoMacTierGiB, number>> = {
  8: 2.5, 16: 4.0, 24: 5.0, 36: 6.0,
};
export const RAON1_NANO_DEFAULT_PROFILE = {
  modelType: "raon1_nano", spdxLicense: "Apache-2.0", maxPositionEmbeddings: 131_072,
  kvBytesPerToken: 4096, kvPageTokens: 1024, quantWeightGiB: { "4bit": 3.2, "6bit": 4.8, "8bit": 6.4 },
} as const;

export type ContractFailure = { readonly ok: false; readonly code: string; readonly message: string };
export type ContractResult<T> = ({ readonly ok: true } & T) | ContractFailure;

const GIB = 1024 ** 3;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTF8_ENCODER = new TextEncoder();

const fail = (code: string, message: string): ContractFailure => ({ ok: false, code, message });
const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const isSafeInt = (v: unknown, min = 0): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const utf8Bytes = (s: string): number => UTF8_ENCODER.encode(s).byteLength;

export interface ValidatedDflashDrafter {
  readonly targetLayerIds: readonly number[]; readonly targetStreamsPerLayer: 4;
  readonly targetFeatureSize: 51_200; readonly swaWindowSize: 2048; readonly ropeTheta: 10_000_000;
}
export interface ValidatedRaon1MiniManifest {
  readonly modelType: "raon1_mini"; readonly spdxLicense: "Apache-2.0"; readonly numHiddenLayers: number;
  readonly mlaLayerCount: number; readonly rdaLayerCount: number; readonly nopeLayerIds: readonly number[];
  readonly maxPositionEmbeddings: number; readonly dflash: ValidatedDflashDrafter | null;
}

const TARGET_EXACT_INVARIANTS: readonly [string, unknown][] = [
  ["hidden_size", RAON1_MINI_SPEC.hiddenSize], ["max_position_embeddings", RAON1_MINI_SPEC.maxPositionEmbeddings],
  ["kv_lora_rank", RAON1_MINI_SPEC.kvLoraRank], ["q_lora_rank", RAON1_MINI_SPEC.qLoraRank],
  ["mla_use_nope", true], ["mla_use_output_gate", true], ["rda_separate_erase_write_gates", true],
  ["hidden_act", "situ"], ["activation_situ_beta", RAON1_MINI_SPEC.situBeta],
  ["activation_situ_linear_beta", RAON1_MINI_SPEC.situLinearBeta],
  ["n_routed_experts", RAON1_MINI_SPEC.routedExperts],
  ["num_experts_per_tok", RAON1_MINI_SPEC.activeExpertsPerToken],
  ["n_shared_experts", RAON1_MINI_SPEC.sharedExperts], ["scoring_func", RAON1_MINI_SPEC.scoringFunc],
];

function validateDflashDrafter(raw: unknown, numTargetLayers: number): ContractResult<{ readonly dflash: ValidatedDflashDrafter }> {
  const d = asRecord(raw);
  if (!d) return fail("invalid_dflash_manifest", "DFlash2 manifest must be an object");
  if (d.spdx_license !== RAON1_MINI_SPEC.spdxLicense) return fail("license_gate_rejected", "DFlash2 requires Apache-2.0");
  const nested = asRecord(d.dflash_config);
  if (d.target_streams_per_layer !== RAON1_MINI_SPEC.dflashTargetStreamsPerLayer) return fail("invalid_dflash_streams", "Requires 4 streams/layer");
  if (d.hidden_size !== RAON1_MINI_SPEC.hiddenSize) return fail("invalid_dflash_hidden_size", "DFlash2 hidden_size must equal 2560");
  const tapIds = d.target_layer_ids;
  if (!Array.isArray(tapIds) || tapIds.length !== RAON1_MINI_SPEC.dflashTargetLayerCount) {
    return fail("invalid_dflash_tap_layers", "DFlash2 requires 5 tapped target layers");
  }
  let prev = -1;
  for (const id of tapIds) {
    if (!isSafeInt(id, 0) || id >= numTargetLayers || id <= prev) {
      return fail("invalid_dflash_tap_layers", "target_layer_ids must be strictly increasing valid indices");
    }
    prev = id;
  }
  const tapWidth = tapIds.length * RAON1_MINI_SPEC.dflashTargetStreamsPerLayer * RAON1_MINI_SPEC.hiddenSize;
  if (tapWidth !== RAON1_MINI_SPEC.dflashTargetFeatureSize || d.target_feature_size !== tapWidth) {
    return fail("invalid_dflash_tap_width", "DFlash2 tap width must equal 51_200 (5 x 4 x 2560)");
  }
  if (d.sliding_window !== RAON1_MINI_SPEC.dflashSwaWindowSize || nested?.swa_window_size !== RAON1_MINI_SPEC.dflashSwaWindowSize) {
    return fail("invalid_dflash_swa_window", "DFlash2 sliding_window and swa_window_size must equal 2048");
  }
  if (d.rope_theta !== RAON1_MINI_SPEC.dflashRopeTheta) {
    return fail("invalid_dflash_rope_theta", "Released Raon DFlash2 drafter requires RoPE theta === 10_000_000");
  }
  return {
    ok: true,
    dflash: {
      targetLayerIds: [...(tapIds as number[])], targetStreamsPerLayer: 4,
      targetFeatureSize: 51_200, swaWindowSize: 2048, ropeTheta: 10_000_000,
    },
  };
}

export function validateRaon1MiniManifest(
  targetConfig: unknown,
  dflashConfig?: unknown,
): ContractResult<{ readonly manifest: ValidatedRaon1MiniManifest }> {
  const t = asRecord(targetConfig);
  if (!t) return fail("invalid_target_manifest", "Target manifest must be an object");
  if (t.model_type !== RAON1_MINI_SPEC.modelType) return fail("invalid_model_type", "Expected model_type 'raon1_mini'");
  if (t.spdx_license !== RAON1_MINI_SPEC.spdxLicense) return fail("license_gate_rejected", "Raon-1 Mini requires Apache-2.0");
  if (!isSafeInt(t.num_hidden_layers, RAON1_MINI_SPEC.dflashTargetLayerCount)) {
    return fail("invalid_layer_count", "num_hidden_layers must be an integer >= 5");
  }
  for (const [key, expected] of TARGET_EXACT_INVARIANTS) {
    if (t[key] !== expected) return fail("invalid_raon1_mini_geometry", `Expected ${key} === ${String(expected)}`);
  }
  const layerTypes = t.layer_types;
  const nopeIds = t.nope_layer_ids;
  if (!Array.isArray(layerTypes) || layerTypes.length !== t.num_hidden_layers || !Array.isArray(nopeIds)) {
    return fail("invalid_nope_layer_schedule", "layer_types and nope_layer_ids must match num_hidden_layers");
  }
  const mlaIds: number[] = [];
  let rdaLayerCount = 0;
  for (let i = 0; i < layerTypes.length; i++) {
    if (layerTypes[i] === "mla") mlaIds.push(i);
    else if (layerTypes[i] === "rda") rdaLayerCount++;
    else return fail("invalid_layer_type", `Unsupported Raon layer type at index ${i}`);
  }
  if (mlaIds.length === 0 || rdaLayerCount === 0 || nopeIds.length !== mlaIds.length ||
      mlaIds.some((id, idx) => nopeIds[idx] !== id)) {
    return fail("invalid_nope_layer_schedule", "nope_layer_ids must exactly match every MLA layer index");
  }
  if (t.reasoning_effort_steering !== undefined) {
    const steering = asRecord(t.reasoning_effort_steering);
    if (!steering || steering.none !== 0) return fail("none_steering_nonzero_alpha", "Config reasoning_effort_steering.none must be 0");
  }
  let dflash: ValidatedDflashDrafter | null = null;
  if (dflashConfig !== undefined) {
    const res = validateDflashDrafter(dflashConfig, t.num_hidden_layers);
    if (!res.ok) return res;
    dflash = res.dflash;
  }
  return {
    ok: true,
    manifest: {
      modelType: "raon1_mini", spdxLicense: "Apache-2.0", numHiddenLayers: t.num_hidden_layers,
      mlaLayerCount: mlaIds.length, rdaLayerCount, nopeLayerIds: mlaIds,
      maxPositionEmbeddings: RAON1_MINI_SPEC.maxPositionEmbeddings, dflash,
    },
  };
}

export interface SteeringResolution {
  readonly effort: RaonReasoningEffort; readonly alpha: number;
  readonly injectVector: boolean; readonly goldenZeroPerturbationRequired: boolean;
}
export interface SteeringOutput {
  readonly effort: RaonReasoningEffort; readonly alpha: number;
  readonly vectorInjected: boolean; readonly logits: readonly number[]; readonly maxAbsDelta: number;
}

export function resolveRaonSteeringAlpha(
  effort: unknown,
  overrides?: Readonly<Partial<Record<RaonReasoningEffort, number>>>,
): ContractResult<SteeringResolution> {
  if (typeof effort !== "string" || !Object.hasOwn(RAON_REASONING_EFFORT_ALPHAS, effort)) {
    return fail("invalid_reasoning_effort", "Unknown Raon reasoning effort level");
  }
  const level = effort as RaonReasoningEffort;
  const raw = overrides && Object.hasOwn(overrides, level) ? overrides[level] : RAON_REASONING_EFFORT_ALPHAS[level];
  if (!isFiniteNum(raw) || raw < 0 || raw > 1) return fail("invalid_steering_alpha", "Steering alpha must be in [0, 1]");
  if (level === "none" && raw !== 0) return fail("none_steering_nonzero_alpha", "Effort 'none' forbids non-zero steering alpha");
  const alpha = raw === 0 ? 0 : raw;
  return { ok: true, effort: level, alpha, injectVector: alpha > 0, goldenZeroPerturbationRequired: level === "none" };
}

export function applyRaonActivationSteering(
  baseLogits: readonly number[],
  steeringVector: readonly number[],
  effort: unknown,
  overrides?: Readonly<Partial<Record<RaonReasoningEffort, number>>>,
): ContractResult<SteeringOutput> {
  const resolved = resolveRaonSteeringAlpha(effort, overrides);
  if (!resolved.ok) return resolved;
  if (baseLogits.length === 0 || baseLogits.length !== steeringVector.length) {
    return fail("steering_dimension_mismatch", "Base logits and steering vector must have matching non-zero length");
  }
  for (let i = 0; i < baseLogits.length; i++) {
    if (!isFiniteNum(baseLogits[i]) || !isFiniteNum(steeringVector[i])) {
      return fail("non_finite_steering_values", "Logits and steering vector must contain finite numbers");
    }
  }
  if (!resolved.injectVector) {
    return { ok: true, effort: resolved.effort, alpha: 0, vectorInjected: false, logits: [...baseLogits], maxAbsDelta: 0 };
  }
  const out: number[] = [];
  let maxAbsDelta = 0;
  for (let i = 0; i < baseLogits.length; i++) {
    const base = baseLogits[i]!;
    const steered = base + resolved.alpha * steeringVector[i]!;
    if (!Number.isFinite(steered)) return fail("steering_overflow", "Activation steering produced non-finite output");
    out.push(steered);
    const delta = Math.abs(steered - base);
    if (delta > maxAbsDelta) maxAbsDelta = delta;
  }
  return { ok: true, effort: resolved.effort, alpha: resolved.alpha, vectorInjected: true, logits: out, maxAbsDelta };
}

export function verifyNoneSteeringGoldenLogits(
  unsteeredLogits: readonly number[],
  steeredLogits: readonly number[],
): ContractResult<{ readonly bitIdenticalCount: number }> {
  if (unsteeredLogits.length === 0 || unsteeredLogits.length !== steeredLogits.length) {
    return fail("golden_logit_length_mismatch", "Golden and steered logit vectors must share non-zero length");
  }
  const buf = new ArrayBuffer(16);
  const f64 = new Float64Array(buf);
  const u64 = new BigUint64Array(buf);
  for (let i = 0; i < unsteeredLogits.length; i++) {
    const a = unsteeredLogits[i]!;
    const b = steeredLogits[i]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return fail("non_finite_golden_logit", `Non-finite logit at ${i}`);
    f64[0] = a;
    f64[1] = b;
    if (u64[0] !== u64[1]) return fail("golden_logit_perturbation", `Bit-level logit drift detected at index ${i}`);
  }
  return { ok: true, bitIdenticalCount: unsteeredLogits.length };
}

export type ToolParamKind = "string" | "number" | "boolean" | "object" | "array";
export interface DeclaredToolSpec {
  readonly name: string; readonly parameters: Readonly<Record<string, ToolParamKind>>;
  readonly required?: readonly string[]; readonly additionalProperties?: boolean;
}
export interface NormalizedToolCall {
  readonly executionOrder: number; readonly callId: string; readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>; readonly canonicalArgumentsJson: string;
}

function checkDepthAndKeys(value: unknown, depth: number, maxDepth: number): boolean {
  if (depth > maxDepth) return false;
  if (Array.isArray(value)) return value.every((item) => checkDepthAndKeys(item, depth + 1, maxDepth));
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).every(([k, v]) => !FORBIDDEN_KEYS.has(k) && checkDepthAndKeys(v, depth + 1, maxDepth));
  }
  return true;
}

function matchesParamKind(value: unknown, kind: ToolParamKind): boolean {
  if (kind === "array") return Array.isArray(value);
  if (kind === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return kind === "number" ? isFiniteNum(value) : typeof value === kind;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return "{" + Object.keys(rec).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(rec[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function parseSimultaneousToolCallEnvelope(
  input: unknown,
  declaredTools: readonly DeclaredToolSpec[],
  options?: { readonly maxParallelCalls?: number; readonly maxArgumentBytes?: number; readonly maxArgumentDepth?: number },
): ContractResult<{ readonly format: "openai" | "anthropic"; readonly calls: readonly NormalizedToolCall[] }> {
  const env = asRecord(input);
  if (!env || (env.format !== "openai" && env.format !== "anthropic") || !Array.isArray(env.calls)) {
    return fail("invalid_tool_envelope", "Envelope must specify format ('openai' | 'anthropic') and calls array");
  }
  const maxCalls = options?.maxParallelCalls ?? 16;
  const maxBytes = options?.maxArgumentBytes ?? 32_768;
  const maxDepth = options?.maxArgumentDepth ?? 8;
  if (env.calls.length === 0 || env.calls.length > maxCalls) return fail("invalid_parallel_call_count", `Call count must be 1..${maxCalls}`);
  const toolMap = new Map<string, DeclaredToolSpec>();
  for (const spec of declaredTools) {
    if (!spec.name.trim() || toolMap.has(spec.name)) return fail("invalid_declared_tools", "Declared tools must have unique non-empty names");
    toolMap.set(spec.name, spec);
  }
  const seenIds = new Set<string>();
  const calls: NormalizedToolCall[] = [];
  for (let i = 0; i < env.calls.length; i++) {
    const raw = asRecord(env.calls[i]);
    if (!raw) return fail("invalid_tool_call_entry", `Call at index ${i} must be an object`);
    const callId = typeof raw.id === "string" ? raw.id.trim() : "";
    const fnRec = env.format === "openai" ? asRecord(raw.function) : raw;
    const name = typeof fnRec?.name === "string" ? fnRec.name.trim() : "";
    if (!callId || seenIds.has(callId)) return fail("duplicate_or_empty_call_id", `Invalid or duplicate callId at ${i}`);
    const spec = toolMap.get(name);
    if (!spec) return fail("undeclared_tool_name", `Tool '${name}' is not declared`);
    seenIds.add(callId);
    const rawArgs = env.format === "openai" ? fnRec?.arguments : raw.input;
    let argsObj: Record<string, unknown> | null = null;
    if (env.format === "openai") {
      if (typeof rawArgs !== "string" || utf8Bytes(rawArgs) > maxBytes) return fail("invalid_tool_arguments", `Invalid OpenAI arguments for '${callId}'`);
      try { argsObj = asRecord(JSON.parse(rawArgs)); } catch { return fail("malformed_tool_arguments_json", `Malformed JSON for '${callId}'`); }
    } else {
      argsObj = asRecord(rawArgs);
      if (argsObj && utf8Bytes(JSON.stringify(argsObj)) > maxBytes) return fail("invalid_tool_arguments", `Anthropic input exceeds maxArgumentBytes`);
    }
    if (!argsObj || !checkDepthAndKeys(argsObj, 0, maxDepth)) return fail("unsafe_tool_arguments", `Arguments failed structure/depth checks`);
    for (const req of spec.required ?? []) {
      if (!Object.hasOwn(argsObj, req)) return fail("missing_required_tool_param", `Missing '${req}' for '${name}'`);
    }
    for (const [k, v] of Object.entries(argsObj)) {
      if (Object.hasOwn(spec.parameters, k)) {
        if (!matchesParamKind(v, spec.parameters[k]!)) return fail("invalid_tool_param_type", `Bad type for '${k}'`);
      } else if (spec.additionalProperties === false) return fail("unexpected_tool_param", `Unexpected parameter '${k}'`);
    }
    calls.push({ executionOrder: i, callId, name, arguments: argsObj, canonicalArgumentsJson: canonicalJson(argsObj) });
  }
  return { ok: true, format: env.format, calls };
}

export interface Raon1NanoAdmissionPlan {
  readonly modelType: "raon1_nano"; readonly spdxLicense: "Apache-2.0"; readonly macTierGiB: RaonNanoMacTierGiB;
  readonly recommendedQuant: RaonNanoQuant; readonly weightBytes: number; readonly kvBytesPerToken: number;
  readonly recommendedMaxContextTokens: number; readonly kvBudgetBytes: number; readonly osHeadroomFloorGiB: number;
  readonly appliedOsReserveGiB: number; readonly remainingHeadroomGiB: number; readonly projectedSwapBytes: 0;
  readonly supportsToolCalling: true; readonly supportsReasoningEffortSteering: true;
}

export function planRaon1NanoMacAdmission(input: unknown): ContractResult<{ readonly plan: Raon1NanoAdmissionPlan }> {
  const cfg = asRecord(input);
  if (!cfg) return fail("invalid_nano_input", "Raon-1 Nano admission input must be an object");
  if ((cfg.modelType ?? "raon1_nano") !== "raon1_nano") return fail("invalid_model_type", "Expected 'raon1_nano'");
  if ((cfg.spdxLicense ?? "Apache-2.0") !== "Apache-2.0") return fail("license_gate_rejected", "Raon-1 Nano requires Apache-2.0");
  const tier = cfg.unifiedMemoryGiB;
  if (tier !== 8 && tier !== 16 && tier !== 24 && tier !== 36) return fail("unsupported_smaller_mac_tier", "Tier must be 8, 16, 24, or 36 GiB");
  const osFloor = RAON1_NANO_OS_HEADROOM_FLOOR_GIB[tier];
  const osReserve = cfg.osReserveGiB ?? osFloor;
  const metalGiB = cfg.metalOverheadGiB ?? 0.5;
  if (!isFiniteNum(osReserve) || osReserve < osFloor) return fail("os_headroom_floor_violated", `OS reserve violates ${osFloor} GiB floor`);
  if (!isFiniteNum(metalGiB) || metalGiB < 0 || osReserve + metalGiB >= tier) return fail("invalid_memory_overhead", "Invalid metal overhead");
  const maxPos = cfg.maxPositionEmbeddings ?? RAON1_NANO_DEFAULT_PROFILE.maxPositionEmbeddings;
  const kvPerTok = cfg.kvBytesPerToken ?? RAON1_NANO_DEFAULT_PROFILE.kvBytesPerToken;
  const pageTokens = cfg.kvPageTokens ?? RAON1_NANO_DEFAULT_PROFILE.kvPageTokens;
  const minCtx = cfg.minContextTokens ?? 4096;
  const desiredCtx = cfg.desiredContextTokens ?? 32_768;
  if (!isSafeInt(maxPos, 4096) || !isSafeInt(kvPerTok, 256) || !isSafeInt(pageTokens, 64) ||
      !isSafeInt(minCtx, 1024) || !isSafeInt(desiredCtx, minCtx) || desiredCtx > maxPos) {
    return fail("invalid_nano_context_bounds", "Invalid Raon-1 Nano context or KV geometry parameters");
  }
  const qMap = asRecord(cfg.quantWeightGiB) ?? RAON1_NANO_DEFAULT_PROFILE.quantWeightGiB;
  const reqQ = cfg.requestedQuant;
  const candidates: readonly RaonNanoQuant[] = reqQ === undefined ? ["8bit", "6bit", "4bit"]
    : reqQ === "4bit" || reqQ === "6bit" || reqQ === "8bit" ? [reqQ] : [];
  if (candidates.length === 0) return fail("invalid_quantization_tier", "Quantization must be 4bit, 6bit, or 8bit");

  const usableBytes = Math.floor((tier - osReserve - metalGiB) * GIB);
  const minKv = Math.ceil(minCtx / pageTokens) * pageTokens * kvPerTok;
  const desiredKv = Math.ceil(desiredCtx / pageTokens) * pageTokens * kvPerTok;
  let fallback: Raon1NanoAdmissionPlan | null = null;
  for (const quant of candidates) {
    const wGiB = qMap[quant];
    if (!isFiniteNum(wGiB) || wGiB <= 0) return fail("invalid_quant_weight", `Invalid weight size for ${quant}`);
    const weightBytes = Math.ceil(wGiB * GIB);
    const kvAvail = usableBytes - weightBytes;
    if (kvAvail < minKv) continue;
    const maxCtx = Math.min(maxPos, Math.floor(kvAvail / (pageTokens * kvPerTok)) * pageTokens);
    const kvBudgetBytes = maxCtx * kvPerTok;
    const plan: Raon1NanoAdmissionPlan = {
      modelType: "raon1_nano", spdxLicense: "Apache-2.0", macTierGiB: tier, recommendedQuant: quant,
      weightBytes, kvBytesPerToken: kvPerTok, recommendedMaxContextTokens: maxCtx, kvBudgetBytes,
      osHeadroomFloorGiB: osFloor, appliedOsReserveGiB: osReserve,
      remainingHeadroomGiB: (usableBytes - weightBytes - kvBudgetBytes) / GIB,
      projectedSwapBytes: 0, supportsToolCalling: true, supportsReasoningEffortSteering: true,
    };
    if (kvAvail >= desiredKv) return { ok: true, plan };
    fallback ??= plan;
  }
  return fallback ? { ok: true, plan: fallback }
    : fail("insufficient_uma_for_raon1_nano", `Raon-1 Nano cannot fit ${tier} GiB Mac with swap=0`);
}
