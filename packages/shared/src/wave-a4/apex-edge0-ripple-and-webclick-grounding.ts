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

export const ONE_MILLION_MOE_SPECS = {
  apex_35b_v1: { modelId: "Apex-35B-V1.0", numLayers: 40, totalParamsB: 35.95, activeParamsB: 3.0, maxPositionEmbeddings: 1_048_576, requiresVit: true, requiresPle: false },
  edge0_145b: { modelId: "Edge0-145B", numLayers: 48, totalParamsB: 145, activeParamsB: null, maxPositionEmbeddings: 1_048_576, requiresVit: false, requiresPle: true },
} as const;
export type OneMillionMoEModelKey = keyof typeof ONE_MILLION_MOE_SPECS;

export interface OneMillionMoEResidencyPlan {
  readonly modelKey: OneMillionMoEModelKey; readonly modelId: string; readonly spdxLicense: string;
  readonly numLayers: number; readonly requestedContextTokens: number; readonly maxContextAtCurrentUma: number;
  readonly residentWeightBytes: number; readonly vitWeightBytes: number; readonly pleBytes: number;
  readonly kvBytes: number; readonly scratchpadBytes: number; readonly totalResidentBytes: number;
  readonly availableUmaBytes: number; readonly headroomBytes: number; readonly pleShareRatio: number; readonly kvShareRatio: number;
}

export function planOneMillionContextMoEResidency(manifestInput: unknown, hardwareInput: unknown): ContractResult<{ readonly plan: OneMillionMoEResidencyPlan }> {
  const m = asRecord(manifestInput);
  const h = asRecord(hardwareInput);
  if (!m || !h) return fail("invalid_1m_moe_input", "Manifest and hardware descriptors must be objects");
  const rawName = typeof m.modelId === "string" ? m.modelId.trim() : "";
  const license = typeof m.spdxLicense === "string" ? m.spdxLicense.trim() : "";
  if (NONCOMMERCIAL_RE.test(rawName) || NONCOMMERCIAL_RE.test(license) || !COMMERCIAL_SPDX.has(license)) {
    return fail("noncommercial_model_skipped", "Model rejected by commercial SPDX license gate");
  }
  const key = m.modelKey;
  if (key !== "apex_35b_v1" && key !== "edge0_145b") return fail("unsupported_1m_moe_model", "Expected apex_35b_v1 or edge0_145b");
  const spec = ONE_MILLION_MOE_SPECS[key];
  if (m.numHiddenLayers !== spec.numLayers || m.maxPositionEmbeddings !== spec.maxPositionEmbeddings) {
    return fail("invalid_1m_moe_geometry", `Expected ${spec.numLayers}L and 1M context for ${spec.modelId}`);
  }
  if (!isFiniteNum(m.totalParamsB) || Math.abs(m.totalParamsB - spec.totalParamsB) > 0.05 ||
      !isFiniteNum(m.activeParamsB) || m.activeParamsB <= 0 || m.activeParamsB >= m.totalParamsB ||
      (spec.activeParamsB !== null && Math.abs(m.activeParamsB - spec.activeParamsB) > 0.05)) {
    return fail("invalid_1m_moe_params", `Invalid total/active parameter counts for ${spec.modelId}`);
  }
  const weightBytes = m.residentWeightBytes, vitBytes = m.vitWeightBytes ?? 0, pleBytes = m.pleBytes ?? 0;
  const kvPerTok = m.kvBytesPerToken, scratchBytes = m.scratchpadBytes ?? 512 * 1024 * 1024;
  if (!isSafeInt(weightBytes, 1) || !isSafeInt(vitBytes, 0) || !isSafeInt(pleBytes, 0) ||
      !isSafeInt(kvPerTok, 1) || !isSafeInt(scratchBytes, 0)) return fail("invalid_1m_moe_bytes", "Invalid byte counts");
  if (spec.requiresVit && vitBytes <= 0) return fail("missing_vit_residency", "Apex-35B-V1.0 requires positive vitWeightBytes");
  if (spec.requiresPle && pleBytes <= 0) return fail("missing_ple_residency", "Edge0-145B requires positive pleBytes");
  const { unifiedMemoryBytes: umaBytes, osReserveBytes: osReserve, requestedContextTokens: reqCtx } = h;
  const minOsFloor = h.minOsReserveBytes ?? 8 * 1024 ** 3;
  if (!isSafeInt(umaBytes, 1) || !isSafeInt(osReserve, 0) || !isSafeInt(minOsFloor, 1) ||
      !isSafeInt(reqCtx, 1) || reqCtx > spec.maxPositionEmbeddings) return fail("invalid_1m_hardware_or_context", "Invalid UMA/context");
  if (osReserve < minOsFloor || osReserve >= umaBytes) return fail("os_reserve_floor_violated", "OS reserve below minimum floor");
  const availableUmaBytes = umaBytes - osReserve;
  const fixedBytes = weightBytes + vitBytes + pleBytes + scratchBytes;
  const kvBytes = reqCtx * kvPerTok;
  const totalResidentBytes = fixedBytes + kvBytes;
  if (totalResidentBytes > availableUmaBytes) return fail("insufficient_uma_for_1m_moe", `${spec.modelId} exceeds available UMA`);
  return {
    ok: true,
    plan: {
      modelKey: key, modelId: rawName || spec.modelId, spdxLicense: license, numLayers: spec.numLayers,
      requestedContextTokens: reqCtx, maxContextAtCurrentUma: Math.min(spec.maxPositionEmbeddings, Math.floor((availableUmaBytes - fixedBytes) / kvPerTok)),
      residentWeightBytes: weightBytes, vitWeightBytes: vitBytes, pleBytes, kvBytes, scratchpadBytes: scratchBytes,
      totalResidentBytes, availableUmaBytes, headroomBytes: availableUmaBytes - totalResidentBytes,
      pleShareRatio: pleBytes / totalResidentBytes, kvShareRatio: kvBytes / totalResidentBytes,
    },
  };
}

export const RIPPLE_65B_SPEC = {
  modelType: "ricursive", architecture: "RicursiveForCausalLM", spdxLicense: "Apache-2.0",
  numHiddenLayers: 80, hiddenSize: 5120, maxPositionEmbeddings: 2_097_152,
} as const;
export interface ValidatedRicursiveManifest {
  readonly modelType: "ricursive"; readonly architecture: "RicursiveForCausalLM"; readonly spdxLicense: "Apache-2.0";
  readonly effectiveLayers: 80; readonly hiddenSize: 5120; readonly maxPositionEmbeddings: 2_097_152;
  readonly physicalBlocks: number; readonly loopCount: number; readonly kvBytesPerToken: number; readonly kvBytesAt2M: number;
}

export function validateRicursiveManifest(configInput: unknown): ContractResult<{ readonly manifest: ValidatedRicursiveManifest }> {
  const c = asRecord(configInput);
  if (!c) return fail("invalid_ricursive_manifest", "Ricursive manifest must be an object");
  if (c.model_type !== RIPPLE_65B_SPEC.modelType) return fail("invalid_model_type", "Expected model_type 'ricursive'");
  if (!Array.isArray(c.architectures) || !c.architectures.includes(RIPPLE_65B_SPEC.architecture)) return fail("invalid_ricursive_architecture", "Requires 'RicursiveForCausalLM'");
  if (c.spdx_license !== RIPPLE_65B_SPEC.spdxLicense) return fail("license_gate_rejected", "Ripple-65B requires Apache-2.0");
  if (c.num_hidden_layers !== RIPPLE_65B_SPEC.numHiddenLayers || c.hidden_size !== RIPPLE_65B_SPEC.hiddenSize ||
      c.max_position_embeddings !== RIPPLE_65B_SPEC.maxPositionEmbeddings) return fail("invalid_ricursive_geometry", "Requires 80L, hidden 5120, 2M ctx");
  const sched = asRecord(c.recursive_schedule);
  if (!sched) return fail("missing_recursive_schedule", "recursive_schedule is required");
  const { prelude_layers: pre, loop_body_layers: body, loop_count: loops, epilogue_layers: epi } = sched;
  if (!isSafeInt(pre, 0) || !isSafeInt(body, 1) || !isSafeInt(loops, 1) || !isSafeInt(epi, 0) ||
      pre + body * loops + epi !== RIPPLE_65B_SPEC.numHiddenLayers) return fail("invalid_recursive_schedule", "Recursive depth must equal 80");
  if (loops > 1) {
    const bindings = sched.shared_block_bindings;
    if (!Array.isArray(bindings) || bindings.length !== body) return fail("invalid_shared_block_bindings", "Missing loop bindings");
    const seen = new Set<number>();
    for (const rawBind of bindings) {
      const b = asRecord(rawBind);
      if (!b || !isSafeInt(b.physicalBlockId, pre) || b.physicalBlockId >= pre + body || seen.has(b.physicalBlockId) ||
          b.sharedAcrossIterations !== loops || b.hiddenSize !== RIPPLE_65B_SPEC.hiddenSize) return fail("invalid_shared_block_bindings", "Shared block mismatch");
      seen.add(b.physicalBlockId);
    }
  }
  const kvHeads = c.num_key_value_heads, headDim = c.head_dim, kvDtype = c.kv_dtype_bytes ?? 2;
  if (!isSafeInt(kvHeads, 1) || !isSafeInt(headDim, 32) || !isSafeInt(kvDtype, 1) || kvDtype > 4) return fail("invalid_ricursive_kv_geometry", "Invalid KV geometry");
  const kvBytesPerToken = RIPPLE_65B_SPEC.numHiddenLayers * 2 * kvHeads * headDim * kvDtype;
  return {
    ok: true,
    manifest: {
      modelType: "ricursive", architecture: "RicursiveForCausalLM", spdxLicense: "Apache-2.0", effectiveLayers: 80,
      hiddenSize: 5120, maxPositionEmbeddings: 2_097_152, physicalBlocks: pre + body + epi, loopCount: loops,
      kvBytesPerToken, kvBytesAt2M: kvBytesPerToken * RIPPLE_65B_SPEC.maxPositionEmbeddings,
    },
  };
}

export interface ValidatedMacaqMxfp4Manifest {
  readonly quantMethod: "macaq_mxfp4"; readonly bits: 4; readonly activationBits: 16; readonly groupSize: 32;
  readonly scaleFormat: "e8m0" | "ue8m0"; readonly trustRemoteCode: false; readonly tensorCount: number;
  readonly totalElements: number; readonly totalPackedBytes: number; readonly totalScaleBytes: number; readonly effectiveBitsPerWeight: number;
}

export function validateMacaqMxfp4Manifest(input: unknown): ContractResult<{ readonly manifest: ValidatedMacaqMxfp4Manifest }> {
  const m = asRecord(input);
  if (!m) return fail("invalid_macaq_manifest", "macaq_mxfp4 manifest must be an object");
  if (m.quant_method !== "macaq_mxfp4") return fail("invalid_quant_method", "Expected quant_method 'macaq_mxfp4'");
  if (m.bits !== 4 || m.activationBits !== 16 || m.group_size !== 32) {
    return fail("invalid_macaq_mxfp4_params", "macaq_mxfp4 requires W4A16 (bits=4, activationBits=16, group_size=32)");
  }
  if (m.trust_remote_code !== false) return fail("trust_remote_code_forbidden", "Must load with trust_remote_code=false");
  if (m.scaleFormat !== "e8m0" && m.scaleFormat !== "ue8m0") return fail("invalid_mxfp4_scale_format", "Requires e8m0/ue8m0 scales");
  if (m.calibrated !== true) return fail("uncalibrated_macaq_checkpoint", "macaq_mxfp4 checkpoint must be calibrated");
  if (!Array.isArray(m.tensors) || m.tensors.length === 0) return fail("empty_macaq_tensors", "Requires >= 1 tensor descriptor");
  const seen = new Set<string>();
  let totalElements = 0, totalPackedBytes = 0, totalScaleBytes = 0;
  for (const raw of m.tensors) {
    const t = asRecord(raw);
    if (!t || typeof t.name !== "string" || !t.name.trim() || seen.has(t.name.trim())) {
      return fail("invalid_macaq_tensor_name", "Tensor names must be unique non-empty strings");
    }
    seen.add(t.name.trim());
    const ws = t.weightShape, ss = t.scaleShape;
    if (!Array.isArray(ws) || ws.length !== 2 || !isSafeInt(ws[0], 1) || !isSafeInt(ws[1], 32) || ws[1] % 32 !== 0) {
      return fail("invalid_macaq_weight_shape", `Weight shape for '${t.name}' must have cols divisible by 32`);
    }
    const [rows, cols] = ws as [number, number];
    const groups = cols / 32, expectedPacked = rows * (cols / 2), expectedScale = rows * groups;
    if (!Array.isArray(ss) || ss.length !== 2 || ss[0] !== rows || ss[1] !== groups ||
        t.packedBytes !== expectedPacked || t.scaleBytes !== expectedScale) {
      return fail("macaq_tensor_byte_mismatch", `Packed/scale metadata mismatch on tensor '${t.name}'`);
    }
    totalElements += rows * cols;
    totalPackedBytes += expectedPacked;
    totalScaleBytes += expectedScale;
  }
  return {
    ok: true,
    manifest: {
      quantMethod: "macaq_mxfp4", bits: 4, activationBits: 16, groupSize: 32, scaleFormat: m.scaleFormat,
      trustRemoteCode: false, tensorCount: m.tensors.length, totalElements, totalPackedBytes, totalScaleBytes,
      effectiveBitsPerWeight: (8 * (totalPackedBytes + totalScaleBytes)) / totalElements,
    },
  };
}

export type MixedPackProfile = "groot_19b_a3b" | "kquant_optiq" | "ling_3_2_air_rco";
export type PackFidelityTier = "high_fidelity" | "moderate_caution" | "sub_3bit_lossy";
export interface MixedPackAdmission {
  readonly profile: MixedPackProfile; readonly effectiveBpw: number; readonly fidelityTier: PackFidelityTier;
  readonly requiresFidelityDisclosure: boolean; readonly autonomousShellAllowed: boolean; readonly disclosures: readonly string[];
}

export function evaluateMixedPackAndRcoAdmission(input: unknown): ContractResult<{ readonly admission: MixedPackAdmission }> {
  const p = asRecord(input);
  if (!p) return fail("invalid_pack_input", "Pack descriptor must be an object");
  const profile = p.profile;
  if (profile !== "groot_19b_a3b" && profile !== "kquant_optiq" && profile !== "ling_3_2_air_rco") {
    return fail("unsupported_pack_profile", "Expected groot_19b_a3b, kquant_optiq, or ling_3_2_air_rco");
  }
  const bpw = p.effectiveBpw;
  if (!isFiniteNum(bpw) || bpw <= 0 || bpw > 16) return fail("invalid_effective_bpw", "effectiveBpw must be in (0, 16]");
  const disclosures: string[] = [];
  if (profile === "groot_19b_a3b") {
    if (p.modelType !== "qwen3_5_moe" || !isSafeInt(p.mtpHeads, 1)) return fail("invalid_groot_profile", "Groot requires qwen3_5_moe + MTP");
  } else if (profile === "kquant_optiq") {
    if (p.quantFamily !== "kquant" && p.quantFamily !== "optiq") return fail("invalid_kquant_optiq_family", "Expected kquant or optiq");
  } else {
    if (p.modelType !== "bailing_hybrid" || p.architecture !== "BailingMoeV3ForCausalLM" ||
        p.routedBits !== 2 || p.trunkBits !== 8 || bpw < 2.5 || bpw >= 3.0) {
      return fail("invalid_ling_rco_profile", "Ling-3.2-air RCO requires bailing_hybrid 2-bit routed + 8-bit trunk (~2.75 bpw)");
    }
    const limits = p.expert_swiglu_limit_list;
    if (!isSafeInt(p.numHiddenLayers, 1) || !Array.isArray(limits) || limits.length !== p.numHiddenLayers ||
        !limits.every((v) => isFiniteNum(v) && v > 0)) {
      return fail("invalid_swiglu_limit_list", "Requires positive finite expert_swiglu_limit_list per layer");
    }
    disclosures.push("Ling-3.2-air RCO 2.75bpw sub-3-bit compression exhibits long-context and terminal fidelity degradation.");
  }
  let fidelityTier: PackFidelityTier = "high_fidelity", requiresFidelityDisclosure = false, autonomousShellAllowed = true;
  if (bpw < 3.0) {
    fidelityTier = "sub_3bit_lossy"; requiresFidelityDisclosure = true; autonomousShellAllowed = p.verifiedTerminalBakeOffPassed === true;
    disclosures.push("Sub-3-bit checkpoint blocked from autonomous shell editing without verified terminal bake-off evidence.");
    if (p.requestedAutonomousShell === true && !autonomousShellAllowed) {
      return fail("sub3bit_autonomous_shell_blocked", "Autonomous shell denied for unverified sub-3-bit checkpoint");
    }
  } else if (bpw < 4.0) {
    fidelityTier = "moderate_caution"; requiresFidelityDisclosure = true;
    disclosures.push("3.0-4.0 bpw pack requires fidelity disclosure prior to high-risk shell execution.");
  }
  return { ok: true, admission: { profile, effectiveBpw: bpw, fidelityTier, requiresFidelityDisclosure, autonomousShellAllowed, disclosures } };
}

export const HOLO4_WEBCLICK_RANGE = { min: 0, max: 1000 } as const;
export interface Holo4Point { readonly x: number; readonly y: number }
export interface Holo4Box { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly center: Holo4Point }
export interface Holo4Viewport {
  readonly logicalWidth: number; readonly logicalHeight: number; readonly devicePixelRatio: number;
  readonly insetLeft?: number; readonly insetTop?: number; readonly scrollX?: number; readonly scrollY?: number;
}
export interface ProjectedScreenPoint {
  readonly contentX: number; readonly contentY: number; readonly logicalX: number; readonly logicalY: number;
  readonly documentX: number; readonly documentY: number; readonly physicalX: number; readonly physicalY: number;
  readonly clickPixelX: number; readonly clickPixelY: number;
}

const inWebClickRange = (n: unknown): n is number => isFiniteNum(n) && n >= 0 && n <= 1000;
const normZero = (n: number): number => (n === 0 ? 0 : n);
const snapEndpoint = (n: number): number => (Math.abs(n) <= 1e-9 ? 0 : Math.abs(n - 1000) <= 1e-9 ? 1000 : n);

function extractCoordArray(raw: unknown, expectedLen: 2 | 4): number[] | null {
  if (Array.isArray(raw)) return raw.length === expectedLen && raw.every(inWebClickRange) ? raw.map(normZero) : null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 128) return null;
    const inner = trimmed.replace(/^<(?:point|box)>\s*/iu, "").replace(/\s*<\/(?:point|box)>$/iu, "").trim();
    if (inner.startsWith("[") && inner.endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(inner);
        return Array.isArray(parsed) && parsed.length === expectedLen && parsed.every(inWebClickRange) ? parsed.map(normZero) : null;
      } catch { return null; }
    }
    const stripped = inner.startsWith("(") && inner.endsWith(")") ? inner.slice(1, -1) : inner;
    const parts = stripped.split(",").map((s) => s.trim());
    if (parts.length !== expectedLen || parts.some((s) => !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(s))) return null;
    const nums = parts.map(Number);
    return nums.every(inWebClickRange) ? nums.map(normZero) : null;
  }
  const rec = asRecord(raw);
  if (!rec) return null;
  const vals = expectedLen === 2 ? [rec.x, rec.y] : [rec.x1, rec.y1, rec.x2, rec.y2];
  return vals.every(inWebClickRange) ? vals.map(normZero) : null;
}

export function parseHolo4WebClickPoint(raw: unknown): ContractResult<{ readonly point: Holo4Point }> {
  const nums = extractCoordArray(raw, 2);
  return nums ? { ok: true, point: { x: nums[0]!, y: nums[1]! } } : fail("invalid_webclick_point", "Invalid [0, 1000] point");
}

export function parseHolo4WebClickBox(raw: unknown, options?: { readonly requireNonEmptyArea?: boolean }): ContractResult<{ readonly box: Holo4Box }> {
  const nums = extractCoordArray(raw, 4);
  if (!nums) return fail("invalid_webclick_box", "Invalid [0, 1000] bounding box");
  const [x1, y1, x2, y2] = nums as [number, number, number, number];
  if (x1 > x2 || y1 > y2) return fail("inverted_webclick_box", "WebClick box requires x1 <= x2 and y1 <= y2");
  if (options?.requireNonEmptyArea && (x1 === x2 || y1 === y2)) return fail("degenerate_webclick_box", "Box area must be > 0");
  return { ok: true, box: { x1, y1, x2, y2, center: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 } } };
}

function validateViewport(raw: unknown): ContractResult<{ readonly vp: Required<Holo4Viewport> }> {
  const v = asRecord(raw);
  if (!v) return fail("invalid_viewport", "Viewport must be an object");
  const { logicalWidth, logicalHeight, devicePixelRatio } = v;
  const insetLeft = v.insetLeft ?? 0, insetTop = v.insetTop ?? 0, scrollX = v.scrollX ?? 0, scrollY = v.scrollY ?? 0;
  if (!isFiniteNum(logicalWidth) || logicalWidth <= 0 || !isFiniteNum(logicalHeight) || logicalHeight <= 0 ||
      !isFiniteNum(devicePixelRatio) || devicePixelRatio <= 0 || !isFiniteNum(insetLeft) || insetLeft < 0 ||
      !isFiniteNum(insetTop) || insetTop < 0 || !isFiniteNum(scrollX) || scrollX < 0 || !isFiniteNum(scrollY) || scrollY < 0) {
    return fail("invalid_viewport", "Viewport dimensions and DPR must be > 0; insets and scroll must be >= 0");
  }
  return { ok: true, vp: { logicalWidth, logicalHeight, devicePixelRatio, insetLeft, insetTop, scrollX, scrollY } };
}

function clampClickPixel(physical: number, minPhys: number, maxPhys: number): number {
  const lo = Math.ceil(minPhys - 1e-9), hi = Math.floor(maxPhys + 1e-9);
  return hi >= lo ? Math.min(hi, Math.max(lo, Math.round(physical))) : Math.round(physical);
}

export function projectHolo4PointToScreen(pointInput: unknown, viewportInput: unknown): ContractResult<{ readonly projected: ProjectedScreenPoint }> {
  const p = parseHolo4WebClickPoint(pointInput);
  if (!p.ok) return p;
  const v = validateViewport(viewportInput);
  if (!v.ok) return v;
  const { logicalWidth, logicalHeight, devicePixelRatio: dpr, insetLeft, insetTop, scrollX, scrollY } = v.vp;
  const contentX = (p.point.x / 1000) * logicalWidth, contentY = (p.point.y / 1000) * logicalHeight;
  const logicalX = insetLeft + contentX, logicalY = insetTop + contentY;
  const physicalX = logicalX * dpr, physicalY = logicalY * dpr;
  return {
    ok: true,
    projected: {
      contentX, contentY, logicalX, logicalY, documentX: scrollX + contentX, documentY: scrollY + contentY,
      physicalX, physicalY,
      clickPixelX: clampClickPixel(physicalX, insetLeft * dpr, (insetLeft + logicalWidth) * dpr),
      clickPixelY: clampClickPixel(physicalY, insetTop * dpr, (insetTop + logicalHeight) * dpr),
    },
  };
}

export function projectHolo4BoxToScreen(boxInput: unknown, viewportInput: unknown): ContractResult<{
  readonly topLeft: ProjectedScreenPoint; readonly bottomRight: ProjectedScreenPoint; readonly center: ProjectedScreenPoint;
  readonly logicalWidthPx: number; readonly logicalHeightPx: number; readonly physicalWidthPx: number; readonly physicalHeightPx: number;
}> {
  const b = parseHolo4WebClickBox(boxInput);
  if (!b.ok) return b;
  const tl = projectHolo4PointToScreen([b.box.x1, b.box.y1], viewportInput);
  const br = projectHolo4PointToScreen([b.box.x2, b.box.y2], viewportInput);
  const ctr = projectHolo4PointToScreen(b.box.center, viewportInput);
  if (!tl.ok) return tl;
  if (!br.ok) return br;
  if (!ctr.ok) return ctr;
  return {
    ok: true, topLeft: tl.projected, bottomRight: br.projected, center: ctr.projected,
    logicalWidthPx: br.projected.logicalX - tl.projected.logicalX, logicalHeightPx: br.projected.logicalY - tl.projected.logicalY,
    physicalWidthPx: br.projected.physicalX - tl.projected.physicalX, physicalHeightPx: br.projected.physicalY - tl.projected.physicalY,
  };
}

export function unprojectScreenPointToHolo4(
  screenInput: { readonly space: "logical" | "physical" | "document"; readonly x: number; readonly y: number },
  viewportInput: unknown,
): ContractResult<{ readonly point: Holo4Point }> {
  const v = validateViewport(viewportInput);
  if (!v.ok) return v;
  if (!isFiniteNum(screenInput.x) || !isFiniteNum(screenInput.y)) return fail("invalid_screen_coordinates", "Coordinates must be finite");
  const { logicalWidth, logicalHeight, devicePixelRatio: dpr, insetLeft, insetTop, scrollX, scrollY } = v.vp;
  const contentX = screenInput.space === "physical" ? screenInput.x / dpr - insetLeft
    : screenInput.space === "document" ? screenInput.x - scrollX : screenInput.x - insetLeft;
  const contentY = screenInput.space === "physical" ? screenInput.y / dpr - insetTop
    : screenInput.space === "document" ? screenInput.y - scrollY : screenInput.y - insetTop;
  const nx = snapEndpoint((contentX / logicalWidth) * 1000), ny = snapEndpoint((contentY / logicalHeight) * 1000);
  if (!inWebClickRange(nx) || !inWebClickRange(ny)) return fail("screen_point_outside_viewport", "Outside [0, 1000] bounds");
  return { ok: true, point: { x: normZero(nx), y: normZero(ny) } };
}

export function verifyHolo4WebClickRoundTrip(
  pointInput: unknown,
  viewportInput: unknown,
  maxPhysicalSubPixelError = 0.5,
): ContractResult<{
  readonly exactRoundTripPoint: Holo4Point; readonly quantizedRoundTripPoint: Holo4Point;
  readonly exactLogicalErrorPx: number; readonly quantizedPhysicalErrorPx: number;
}> {
  if (!isFiniteNum(maxPhysicalSubPixelError) || maxPhysicalSubPixelError < 0) return fail("invalid_subpixel_bound", "Bound must be >= 0");
  const proj = projectHolo4PointToScreen(pointInput, viewportInput);
  if (!proj.ok) return proj;
  const exactInv = unprojectScreenPointToHolo4({ space: "physical", x: proj.projected.physicalX, y: proj.projected.physicalY }, viewportInput);
  if (!exactInv.ok) return exactInv;
  const exactReproj = projectHolo4PointToScreen(exactInv.point, viewportInput);
  if (!exactReproj.ok) return exactReproj;
  const quantInv = unprojectScreenPointToHolo4({ space: "physical", x: proj.projected.clickPixelX, y: proj.projected.clickPixelY }, viewportInput);
  if (!quantInv.ok) return quantInv;
  const quantReproj = projectHolo4PointToScreen(quantInv.point, viewportInput);
  if (!quantReproj.ok) return quantReproj;
  const exactLogicalErrorPx = Math.hypot(exactReproj.projected.logicalX - proj.projected.logicalX, exactReproj.projected.logicalY - proj.projected.logicalY);
  const quantizedPhysicalErrorPx = Math.max(Math.abs(quantReproj.projected.physicalX - proj.projected.physicalX), Math.abs(quantReproj.projected.physicalY - proj.projected.physicalY));
  if (exactLogicalErrorPx > 1e-9 || quantizedPhysicalErrorPx > maxPhysicalSubPixelError + 1e-9) {
    return fail("round_trip_subpixel_bound_exceeded", `Round-trip error ${quantizedPhysicalErrorPx}px exceeds ${maxPhysicalSubPixelError}px`);
  }
  return { ok: true, exactRoundTripPoint: exactInv.point, quantizedRoundTripPoint: quantInv.point, exactLogicalErrorPx, quantizedPhysicalErrorPx };
}
