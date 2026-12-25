// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Deterministic 0-100 ratings for Model library → Library (specs/model-library-ratings-sort-filter.md).
 * Pure: derives scores strictly from real model metadata and shared memory-fit estimates; unavailable
 * or inapplicable dimensions evaluate to `null` and are never fabricated.
 */
import {
  kvCacheBytesPerToken,
  MODEL_FIT_COMFORTABLE_FRACTION,
  MODEL_FIT_TIGHT_FRACTION,
  quantizationBitsPerWeight,
  type ModelFitEstimate,
  type ModelFitInput,
  type ModelFitLevel,
  type OrvletEngineLicense,
  type OrvletEngineModel,
} from "@orvlet/shared";
import { modelAnswersDecisions } from "./modelKind.js";
import { engineFormatFamily } from "./modelLibraryShared.js";

export type ModelCoreAxis = "intelligence" | "speed" | "speculation" | "fit" | "fidelity";
export type ModelExtendedAxis = "overall" | "context" | "efficiency" | "capabilities" | "trust";
export type ModelRatingAxis = ModelExtendedAxis | ModelCoreAxis;
export type ModelSignatureStatus = "unsigned" | "trusted" | "unknown" | "revoked" | "invalid";
export type QuantizationBucket = "2-3bit" | "4bit" | "5-6bit" | "8bit" | "16bit";

export interface ModelRatingAxisInfo {
  readonly key: ModelRatingAxis;
  readonly label: string;
  readonly description: string;
}

export const CORE_MODEL_RATING_AXES: readonly ModelCoreAxis[] = [
  "intelligence",
  "speed",
  "speculation",
  "fit",
  "fidelity",
];

export const MODEL_RATING_AXES: readonly ModelRatingAxisInfo[] = [
  { key: "overall", label: "Overall", description: "Weighted composite across available ratings" },
  { key: "intelligence", label: "Intelligence", description: "Estimated parameter scale from reported weights and precision" },
  { key: "speed", label: "Speed", description: "Estimated decode agility from active memory footprint" },
  { key: "speculation", label: "Speculation", description: "MTP head, accelerator components, and draft-decoding support" },
  { key: "fit", label: "Fit", description: "Estimated memory fit score (0–100) against this Mac's physical RAM" },
  { key: "fidelity", label: "Fidelity", description: "Weight precision from quantization bits per weight" },
  { key: "context", label: "Context", description: "Normalized context window capacity (512 to 1M tokens)" },
  { key: "efficiency", label: "Efficiency", description: "Weight packing, KV-cache footprint, and capability per GB" },
  { key: "capabilities", label: "Capabilities", description: "Breadth of supported modalities, tools, reasoning, and decisions" },
  { key: "trust", label: "Trust", description: "License openness, clarity, checksum provenance, and signature status" },
];

export interface ModelRatingScores {
  readonly overall: number | null;
  readonly intelligence: number | null;
  readonly speed: number | null;
  readonly speculation: number | null;
  readonly fit: number | null;
  readonly fidelity: number | null;
  readonly context: number | null;
  readonly efficiency: number | null;
  readonly capabilities: number | null;
  readonly trust: number | null;
  readonly weightsBytes: number | null;
  readonly kvOverheadBytes: number | null;
  readonly kvBytesPerToken: number | null;
  readonly quantBits: number | null;
  readonly effectiveContextTokens: number | null;
  readonly fitLevel: ModelFitLevel;
}

const GIB = 1024 ** 3;
const KIB = 1024;
const clamp = (value: number, min = 10, max = 100): number => Math.max(min, Math.min(max, Math.round(value)));
const positive = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

const EXPLICIT_BITS: ReadonlyArray<[RegExp, number]> = [
  [/^(?:FP16|BF16|F16|HALF)$/u, 16],
  [/^(?:FP32|F32|FLOAT32)$/u, 32],
  [/^(?:FP8|INT8|Q8|8BIT|8-BIT)$/u, 8.5],
  [/^(?:INT6|Q6|6BIT|6-BIT)$/u, 6.5],
  [/^(?:INT5|Q5|5BIT|5-BIT)$/u, 5.5],
  [/^(?:MXFP4|FP4|INT4|Q4|4BIT|4-BIT)$/u, 4.5],
  [/^(?:INT3|Q3|3BIT|3-BIT)$/u, 3.5],
  [/^(?:INT2|Q2|2BIT|2-BIT)$/u, 2.5],
  [/^(?:I?Q1(?:[-_][A-Z0-9]+)*|1BIT|1-BIT)$/u, 1.25],
];

const ID_QUANT_TOKEN =
  /(?:^|[-_/.:\s])(UD[-_](?:IQ|Q)\d[-_][A-Z0-9_]+|I?Q\d(?:[-_][A-Z0-9]+){1,2}|(?:1|2|3|4|5|6|8|16)[-_]?BITS?|BF16|FP16|F16|FP32|F32|FP8|MXFP4|FP4|INT4|INT8)(?=$|[-_/.:\s])/iu;

function parseExplicitBitsToken(raw: string): number | null {
  const direct = quantizationBitsPerWeight(raw);
  if (direct !== undefined) return direct;
  const upper = raw.trim().toUpperCase();
  if (!upper) return null;
  for (const [pattern, bits] of EXPLICIT_BITS) {
    if (pattern.test(upper)) return bits;
  }
  return null;
}

/** Real bits-per-weight from quantization metadata, explicit id tokens, or unquantized safetensors. */
export function parseModelQuantBits(model?: Pick<OrvletEngineModel, "quantization" | "format" | "id">): number | null {
  if (!model) return null;
  for (const candidate of [model.quantization, model.id]) {
    if (!candidate) continue;
    const direct = candidate === model.quantization ? parseExplicitBitsToken(candidate) : null;
    if (direct !== null) return direct;
    const embedded = ID_QUANT_TOKEN.exec(candidate)?.[1];
    if (embedded) {
      const parsed = parseExplicitBitsToken(embedded);
      if (parsed !== null) return parsed;
    }
  }
  return model.format.trim().toLowerCase() === "safetensors" ? 16 : null;
}

const BUCKET_PATTERNS: ReadonlyArray<{ readonly bucket: QuantizationBucket; readonly pattern: RegExp }> = [
  { bucket: "16bit", pattern: /(?:^|[-_/.:\s])(BF16|FP16|F16|FP32|F32|16[-_]?BITS?)(?=$|[-_/.:\s])/iu },
  { bucket: "8bit", pattern: /(?:^|[-_/.:\s])((?:UD[-_])?I?Q8(?:[-_][A-Z0-9]+)*|8[-_]?BITS?|FP8|INT8)(?=$|[-_/.:\s])/iu },
  { bucket: "5-6bit", pattern: /(?:^|[-_/.:\s])((?:UD[-_])?I?Q[56](?:[-_][A-Z0-9]+)*|[56][-_]?BITS?|INT[56])(?=$|[-_/.:\s])/iu },
  { bucket: "4bit", pattern: /(?:^|[-_/.:\s])((?:UD[-_])?I?Q4(?:[-_][A-Z0-9]+)*|4[-_]?BITS?|MXFP4|FP4|INT4)(?=$|[-_/.:\s])/iu },
  { bucket: "2-3bit", pattern: /(?:^|[-_/.:\s])((?:UD[-_])?I?Q[123](?:[-_][A-Z0-9]+)*|[123][-_]?BITS?|INT[23])(?=$|[-_/.:\s])/iu },
];

export function parseQuantizationBucket(
  model?: Pick<OrvletEngineModel, "quantization" | "format" | "id">,
): QuantizationBucket | null {
  if (!model) return null;
  for (const candidate of [model.quantization, model.id]) {
    if (!candidate) continue;
    for (const entry of BUCKET_PATTERNS) {
      if (entry.pattern.test(candidate)) return entry.bucket;
    }
  }
  const bits = parseModelQuantBits(model);
  if (bits === null) return null;
  if (bits >= 12) return "16bit";
  if (bits >= 7.5) return "8bit";
  if (bits >= 5.1) return "5-6bit";
  if (bits >= 4) return "4bit";
  return "2-3bit";
}

export function effectiveModelContextTokens(
  model?: Pick<OrvletEngineModel, "contextTokens" | "extendedContextTokens">,
  fit?: ModelFitInput,
): number | null {
  if (model) {
    const trained = positive(model.contextTokens);
    const extended = positive(model.extendedContextTokens);
    return trained !== null || extended !== null ? Math.max(trained ?? 0, extended ?? 0) : null;
  }
  return positive(fit?.contextTokens);
}

const OPEN_LICENSE_ID = /^(?:apache|mit|bsd|isc|cc0|unlicense|zlib|0bsd|artistic|boost|bsl)/iu;

export function isModelOpenLicense(license: OrvletEngineLicense | null | undefined): boolean {
  if (!license) return false;
  return license.category === "permissive" || OPEN_LICENSE_ID.test((license.id ?? license.name ?? "").trim());
}

export function isModelLicenseStated(license: OrvletEngineLicense | null | undefined): boolean {
  return Boolean(license && (license.category !== "unknown" || license.id?.trim() || license.name?.trim()));
}

/** True when a trusted signature or checksum-verified Orvlet install is present (and not revoked/invalid). */
export function isModelVerifiedTrust(
  model: Pick<OrvletEngineModel, "source">,
  signatureStatus?: ModelSignatureStatus,
): boolean {
  if (signatureStatus === "revoked" || signatureStatus === "invalid") return false;
  return signatureStatus === "trusted" || model.source === "orvlet";
}

function interpolateFidelity(bpw: number): number {
  if (bpw >= 16) return 100;
  if (bpw >= 8) return clamp(92 + ((bpw - 8) / 8) * 8);
  if (bpw >= 6) return clamp(84 + ((bpw - 6) / 2) * 8);
  if (bpw >= 4) return clamp(64 + ((bpw - 4) / 2) * 20);
  if (bpw >= 2) return clamp(36 + ((bpw - 2) / 2) * 28);
  if (bpw >= 1) return clamp(18 + (bpw - 1) * 18);
  return 10;
}

function computeFitScore(estimate: ModelFitEstimate): number | null {
  if (estimate.level === "unknown" || estimate.share === undefined || !Number.isFinite(estimate.share)) return null;
  const share = Math.max(0, estimate.share);
  if (share <= MODEL_FIT_COMFORTABLE_FRACTION) {
    return clamp(100 - (share / MODEL_FIT_COMFORTABLE_FRACTION) * 25, 75, 100);
  }
  if (share <= MODEL_FIT_TIGHT_FRACTION) {
    const ratio = (share - MODEL_FIT_COMFORTABLE_FRACTION) / (MODEL_FIT_TIGHT_FRACTION - MODEL_FIT_COMFORTABLE_FRACTION);
    return clamp(74 - ratio * 26, 48, 74);
  }
  return clamp(40 - Math.min(1, (share - MODEL_FIT_TIGHT_FRACTION) / 1.2) * 30, 10, 40);
}

function computeSpeculationScore(model: OrvletEngineModel | undefined, weightsBytes: number | null): number | null {
  if (!model || model.kind !== "chat") return null;
  const family = engineFormatFamily(model.format);
  if (!family) return null;
  const components = model.accelerationComponents ?? [];
  const hasNativeMtp = model.mtp === true || components.some((c) => c.kind === "native-mtp");
  const hasDrafter = components.some((c) => c.kind === "dspark" || c.kind === "dflash2" || c.kind === "eagle3");
  if (hasNativeMtp && hasDrafter) return 95;
  if (hasNativeMtp) return 90;
  if (hasDrafter) return 86;
  const compactBonus = weightsBytes !== null && weightsBytes <= 8 * GIB ? 6 : 0;
  return clamp((family === "mlx" ? 70 : 60) + compactBonus);
}

function computeEfficiencyScore(input: {
  weightsBytes: number | null;
  quantBits: number | null;
  kvBytesPerToken: number | null;
  intelligence: number | null;
  speed: number | null;
  unsupported: boolean;
}): number | null {
  if (input.unsupported || input.weightsBytes === null) return null;
  const parts: Array<[number, number]> = [];
  if (input.intelligence !== null && input.speed !== null) {
    parts.push([(2 * input.intelligence * input.speed) / Math.max(1, input.intelligence + input.speed), 0.4]);
  }
  if (input.quantBits !== null) {
    const bpw = input.quantBits;
    const quantEff = bpw >= 3.5 && bpw <= 5.5 ? 95 : bpw > 5.5 && bpw <= 6.8 ? 88 : bpw > 6.8 && bpw <= 9 ? 78 : bpw >= 2.5 && bpw < 3.5 ? 82 : bpw < 2.5 ? 70 : 42;
    parts.push([quantEff, 0.3]);
  }
  if (input.kvBytesPerToken !== null) {
    parts.push([clamp(136 - Math.log2(Math.max(4, input.kvBytesPerToken / KIB)) * 10, 15, 100), 0.3]);
  }
  if (parts.length === 0) return null;
  const totalWeight = parts.reduce((sum, [, w]) => sum + w, 0);
  return clamp(parts.reduce((sum, [v, w]) => sum + v * w, 0) / totalWeight);
}

function computeCapabilitiesScore(model: OrvletEngineModel | undefined): number | null {
  if (!model || model.kind === "unsupported" || !model.capabilities || model.capabilities.length === 0) return null;
  const caps = new Set(model.capabilities.map((cap) => cap.trim().toLowerCase()));
  if (model.kind === "embedding") {
    return clamp((caps.has("embedding") ? 45 : 35) + (caps.has("vision") ? 15 : 0) + (caps.has("text") ? 10 : 0));
  }
  if (model.kind === "image" || model.kind === "image-control") {
    const controlCount = [...caps].filter((cap) => cap.startsWith("image-control")).length;
    return clamp((model.kind === "image" ? 45 : 40) + Math.min(35, controlCount * 10) + (caps.has("vision") ? 10 : 0));
  }
  let score = caps.has("text") ? 25 : 20;
  if (caps.has("tools")) score += 25;
  if (caps.has("reasoning")) score += 20;
  if (caps.has("vision")) score += 15;
  if (caps.has("audio") || caps.has("speech") || caps.has("transcription")) score += 10;
  if (modelAnswersDecisions(model.kind)) score += 10;
  if (model.mtp === true || Boolean(model.accelerationComponents?.length)) score += 5;
  return clamp(score);
}

const LICENSE_CATEGORY_SCORE: Readonly<Record<string, number>> = {
  permissive: 65,
  copyleft: 58,
  restrictive: 42,
  "non-commercial": 32,
};

function computeTrustScore(model: OrvletEngineModel | undefined, signatureStatus?: ModelSignatureStatus): number | null {
  if (!model && !signatureStatus) return null;
  if (signatureStatus === "revoked" || signatureStatus === "invalid") return 10;
  const license = model?.license;
  const stated = isModelLicenseStated(license);
  let score = LICENSE_CATEGORY_SCORE[license?.category ?? ""] ?? 20;
  if (stated && (license?.id?.trim() || license?.name?.trim())) score += 5;
  if (stated && license?.requiresAcceptance === false) score += 5;
  if (signatureStatus === "trusted") score += 25;
  else if (model?.source === "orvlet") score += 20;
  else if (model?.repository?.trim()) score += 12;
  else score += 8;
  return clamp(score);
}

const OVERALL_WEIGHTS: ReadonlyArray<[Exclude<ModelRatingAxis, "overall">, number]> = [
  ["intelligence", 0.24],
  ["fit", 0.2],
  ["speed", 0.15],
  ["fidelity", 0.12],
  ["efficiency", 0.09],
  ["capabilities", 0.08],
  ["context", 0.05],
  ["speculation", 0.04],
  ["trust", 0.03],
];

function resolveKvBytesPerToken(fit: ModelFitInput, model?: OrvletEngineModel): number | null {
  return (
    positive(fit.kvCacheBytesPerToken) ??
    positive(model?.kvBytesPerToken) ??
    (model
      ? positive(
          kvCacheBytesPerToken({
            ...(model.layers ? { layers: model.layers } : {}),
            ...(model.kvHeads ? { kvHeads: model.kvHeads } : {}),
            ...(model.headSize ? { keyLength: model.headSize } : {}),
          }),
        )
      : null)
  );
}

export function computeModelRatingScores({
  fit,
  estimate,
  model,
  signatureStatus,
}: {
  fit: ModelFitInput;
  estimate: ModelFitEstimate;
  model?: OrvletEngineModel;
  signatureStatus?: ModelSignatureStatus;
}): ModelRatingScores {
  const unsupported = model?.kind === "unsupported";
  const weightsBytes = positive(fit.weightsBytes) ?? positive(model?.sizeBytes);
  const quantBits = parseModelQuantBits(model);
  const kvBytesPerToken = resolveKvBytesPerToken(fit, model);
  const effectiveContextTokens = effectiveModelContextTokens(model, fit);

  const intelligence =
    (!model || model.kind === "chat") && weightsBytes !== null && quantBits !== null
      ? clamp(32 + Math.log2(Math.max(0.5, ((weightsBytes / GIB) * 8) / Math.max(1.5, quantBits))) * 12)
      : null;
  const speed = !unsupported && weightsBytes !== null ? clamp(100 - Math.log2(Math.max(1.25, weightsBytes / GIB)) * 13) : null;
  const speculation = computeSpeculationScore(model, weightsBytes);
  const fitScore = computeFitScore(estimate);
  const fidelity = quantBits !== null ? interpolateFidelity(quantBits) : null;
  const context =
    effectiveContextTokens !== null
      ? clamp(10 + ((Math.log2(Math.max(512, Math.min(1_048_576, effectiveContextTokens))) - 9) / 11) * 90)
      : null;
  const efficiency = computeEfficiencyScore({ weightsBytes, quantBits, kvBytesPerToken, intelligence, speed, unsupported });
  const capabilities = computeCapabilitiesScore(model);
  const trust = computeTrustScore(model, signatureStatus);

  const components: Record<Exclude<ModelRatingAxis, "overall">, number | null> = {
    intelligence,
    speed,
    speculation,
    fit: fitScore,
    fidelity,
    context,
    efficiency,
    capabilities,
    trust,
  };

  let overall: number | null = null;
  if (!unsupported) {
    let weightedSum = 0;
    let weightTotal = 0;
    let count = 0;
    for (const [key, weight] of OVERALL_WEIGHTS) {
      const value = components[key];
      if (value !== null) {
        weightedSum += value * weight;
        weightTotal += weight;
        count += 1;
      }
    }
    if (count >= 2 && weightTotal > 0) {
      let weighted = weightedSum / weightTotal;
      // Avoid ranking chat models with unmeasured core quality axes (Intelligence/Fidelity) above fully rated models.
      if ((!model || model.kind === "chat") && (intelligence === null || fidelity === null)) {
        const missingPenalty = (intelligence === null ? 0.88 : 1) * (fidelity === null ? 0.9 : 1);
        weighted *= missingPenalty;
      }
      overall = clamp(weighted);
    }
  }

  return {
    overall,
    ...components,
    weightsBytes,
    kvOverheadBytes: positive(estimate.kvCacheBytes),
    kvBytesPerToken,
    quantBits,
    effectiveContextTokens,
    fitLevel: estimate.level,
  };
}
