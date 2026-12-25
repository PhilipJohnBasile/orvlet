// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Unified 4-modality local embeddings (row #3277, specs/lco-omni-embeddings.md):
// LCO-Embedding-Omni-3B / 7B metadata, config inspection, Matryoshka L2-normalized truncation,
// cosine similarity, and zero-network-egress guards. Pure module: zero I/O.

import { z } from "zod";
import { estimateModelFit, type ModelFitEstimate } from "./local-model-fit.js";

const GIB = 1024 * 1024 * 1024;
const REMOTE_URI_PATTERN = /^(?:https?:|ftp:|wss?:|s3:|gs:|data:|file:\/\/[^/]|\/\/)/iu;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export const LCO_OMNI_MODEL_IDS = ["lco-embedding-omni-3b", "lco-embedding-omni-7b"] as const;
export type LcoOmniModelId = (typeof LCO_OMNI_MODEL_IDS)[number];

export const LCO_OMNI_MODALITIES = ["text", "image", "audio", "video"] as const;
export type LcoOmniModality = (typeof LCO_OMNI_MODALITIES)[number];

export const LCO_MATRYOSHKA_DIMS = [256, 512, 1024, 2048, "full"] as const;
export type LcoMatryoshkaDimension = (typeof LCO_MATRYOSHKA_DIMS)[number];

export const lcoOmniModelIdSchema = z.enum(LCO_OMNI_MODEL_IDS);
export const lcoOmniModalitySchema = z.enum(LCO_OMNI_MODALITIES);
export const lcoMatryoshkaDimensionSchema = z.union([z.literal(256), z.literal(512), z.literal(1024), z.literal(2048), z.literal("full")]);

export type LcoOmniErrorCode =
  | "model-missing"
  | "missing-dependency"
  | "network-egress-refused"
  | "invalid-input"
  | "dimension-mismatch"
  | "compatibility-mismatch"
  | "cancelled";

export class LcoOmniEmbeddingError extends Error {
  constructor(readonly code: LcoOmniErrorCode, message: string) {
    super(message);
    this.name = "LcoOmniEmbeddingError";
  }
}

export interface LcoOmniLicenseInfo {
  readonly id: string;
  readonly name: string;
  readonly category: "permissive" | "restrictive";
  readonly link: string;
  readonly summary: string;
}

export interface LcoOmniModelSpec {
  readonly modelId: LcoOmniModelId;
  readonly name: string;
  readonly repository: string;
  readonly folderSlugs: readonly string[];
  readonly architecture: "lco_embedding_omni";
  readonly nativeDimension: number;
  readonly supportedModalities: readonly LcoOmniModality[];
  readonly supportedMatryoshkaDims: readonly LcoMatryoshkaDimension[];
  readonly approxWeightsBytes: number;
  readonly runtimeOverheadBytes: number;
  readonly requiredFiles: readonly string[];
  readonly license: LcoOmniLicenseInfo;
  readonly summary: string;
}

export const LCO_OMNI_APACHE_LICENSE: LcoOmniLicenseInfo = {
  id: "apache-2.0",
  name: "Apache-2.0",
  category: "permissive",
  link: "https://www.apache.org/licenses/LICENSE-2.0",
  summary: "Permissive open-source license allowing local use, modification, and redistribution with notices.",
};

export const LCO_OMNI_MODELS: readonly LcoOmniModelSpec[] = [
  {
    modelId: "lco-embedding-omni-3b",
    name: "LCO-Embedding-Omni-3B",
    repository: "LCO-Embedding/LCO-Embedding-Omni-3B",
    folderSlugs: ["lco-embedding--lco-embedding-omni-3b", "lco-embedding-omni-3b", "mlx-community--lco-embedding-omni-3b"],
    architecture: "lco_embedding_omni",
    nativeDimension: 2048,
    supportedModalities: LCO_OMNI_MODALITIES,
    supportedMatryoshkaDims: [256, 512, 1024, 2048, "full"],
    approxWeightsBytes: Math.round(6.2 * GIB),
    runtimeOverheadBytes: Math.round(2.0 * GIB),
    requiredFiles: ["config.json"],
    license: LCO_OMNI_APACHE_LICENSE,
    summary: "3B unified 4-modality embedding model projecting text, image, audio, and video into a 2048-d Matryoshka space.",
  },
  {
    modelId: "lco-embedding-omni-7b",
    name: "LCO-Embedding-Omni-7B",
    repository: "LCO-Embedding/LCO-Embedding-Omni-7B",
    folderSlugs: ["lco-embedding--lco-embedding-omni-7b", "lco-embedding-omni-7b", "mlx-community--lco-embedding-omni-7b"],
    architecture: "lco_embedding_omni",
    nativeDimension: 3584,
    supportedModalities: LCO_OMNI_MODALITIES,
    supportedMatryoshkaDims: [256, 512, 1024, 2048, "full"],
    approxWeightsBytes: Math.round(14.8 * GIB),
    runtimeOverheadBytes: Math.round(3.5 * GIB),
    requiredFiles: ["config.json"],
    license: LCO_OMNI_APACHE_LICENSE,
    summary: "7B unified 4-modality embedding model projecting text, image, audio, and video into a 3584-d Matryoshka space.",
  },
];

export const lcoOmniModelSpec = (modelId: string): LcoOmniModelSpec | undefined =>
  LCO_OMNI_MODELS.find((entry) => entry.modelId === modelId);
export const isLcoOmniModelId = (value: string): value is LcoOmniModelId =>
  (LCO_OMNI_MODEL_IDS as readonly string[]).includes(value);
export const isLcoOmniModality = (value: string): value is LcoOmniModality =>
  (LCO_OMNI_MODALITIES as readonly string[]).includes(value);
export const isLcoMatryoshkaDimension = (value: unknown): value is LcoMatryoshkaDimension =>
  value === "full" || value === 256 || value === 512 || value === 1024 || value === 2048;

export type DetectedLcoOmniConfig =
  | { readonly ok: true; readonly modelId: LcoOmniModelId; readonly nativeDimension: number; readonly modalities: readonly LcoOmniModality[]; readonly rawModelType: string }
  | { readonly ok: false; readonly reason: "empty" | "unsupported"; readonly rawModelType?: string };

export interface LcoOmniCheckpointValidationContext {
  readonly modulesJson?: unknown;
  readonly poolingConfigJson?: unknown;
  readonly hasCompleteWeights?: boolean;
  readonly hasTokenizer?: boolean;
}

function readHiddenSize(cfg: Record<string, unknown>): number | undefined {
  const direct = cfg.hidden_size ?? cfg.embedding_dim ?? cfg.projection_dim;
  if (typeof direct === "number" && Number.isInteger(direct) && direct >= 256) return direct;
  const thinker = cfg.thinker_config as Record<string, unknown> | undefined;
  const textCfg = (cfg.text_config ?? thinker?.text_config) as Record<string, unknown> | undefined;
  const nested = textCfg?.hidden_size ?? thinker?.hidden_size;
  return typeof nested === "number" && Number.isInteger(nested) && nested >= 256 ? nested : undefined;
}

function hasVerifiedSentenceTransformerPooling(
  context: LcoOmniCheckpointValidationContext | undefined,
  hiddenSize: number | undefined,
): boolean {
  if (!context) return false;
  if (context.hasCompleteWeights === false || context.hasTokenizer === false) return false;
  if (!Array.isArray(context.modulesJson)) return false;
  const hasPoolingModule = context.modulesJson.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const mod = entry as Record<string, unknown>;
    const modType = typeof mod.type === "string" ? mod.type.toLowerCase() : "";
    const modPath = typeof mod.path === "string" ? mod.path : "";
    return modType.includes("pooling") || modPath === "1_Pooling";
  });
  if (!hasPoolingModule) return false;
  if (!context.poolingConfigJson || typeof context.poolingConfigJson !== "object" || Array.isArray(context.poolingConfigJson)) {
    return false;
  }
  const pooling = context.poolingConfigJson as Record<string, unknown>;
  const mode = typeof pooling.pooling_mode === "string" ? pooling.pooling_mode.trim().toLowerCase() : "";
  const isLastToken = mode === "lasttoken" || mode === "last_token" || pooling.pooling_mode_lasttoken === true;
  if (!isLastToken) return false;
  const poolDim = pooling.embedding_dimension;
  if (typeof poolDim === "number" && hiddenSize !== undefined && poolDim !== hiddenSize) return false;
  return true;
}

/** Inspects a parsed `config.json` object (and optional Sentence Transformers pooling context) for LCO-Embedding-Omni. Pure. */
export function detectLcoOmniConfigJson(raw: unknown, context?: LcoOmniCheckpointValidationContext): DetectedLcoOmniConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "empty" };
  const cfg = raw as Record<string, unknown>;
  const modelType = typeof cfg.model_type === "string" ? cfg.model_type.trim() : "";
  const archList = Array.isArray(cfg.architectures) ? cfg.architectures.filter((e): e is string => typeof e === "string") : [];
  const rawName = typeof cfg._name_or_path === "string" ? cfg._name_or_path : "";
  const combined = `${modelType} ${archList.join(" ")} ${rawName}`.toLowerCase();
  if (!combined.trim()) return { ok: false, reason: "empty" };

  const hiddenSize = readHiddenSize(cfg);
  const isQwen25OmniThinker =
    combined.includes("qwen2_5_omni_thinker") ||
    combined.includes("qwen2_5omnithinkerforconditionalgeneration") ||
    combined.includes("qwen2_5_omni");
  const hasExplicitLcoMarker =
    combined.includes("lco_embedding_omni") ||
    combined.includes("lco-embedding-omni") ||
    combined.includes("lco_omni") ||
    (isQwen25OmniThinker && (cfg.lco_embedding === true || combined.includes("lco")));
  const hasVerifiedOmniPooling = isQwen25OmniThinker && hasVerifiedSentenceTransformerPooling(context, hiddenSize);
  if (!hasExplicitLcoMarker && !hasVerifiedOmniPooling) {
    return { ok: false, reason: "unsupported", rawModelType: modelType || archList[0] || "unknown" };
  }
  if (context && (context.hasCompleteWeights === false || context.hasTokenizer === false)) {
    return { ok: false, reason: "unsupported", rawModelType: modelType || archList[0] || "incomplete" };
  }

  const modelId: LcoOmniModelId = combined.includes("7b") || (hiddenSize !== undefined && hiddenSize >= 3072)
    ? "lco-embedding-omni-7b"
    : "lco-embedding-omni-3b";
  const spec = lcoOmniModelSpec(modelId)!;
  return {
    ok: true,
    modelId,
    nativeDimension: hiddenSize ?? spec.nativeDimension,
    modalities: LCO_OMNI_MODALITIES,
    rawModelType: modelType || archList[0] || "lco_embedding_omni",
  };
}

export function estimateLcoOmniFit(
  spec: LcoOmniModelSpec,
  weightsBytes: number | undefined,
  totalMemoryBytes: number | undefined,
): ModelFitEstimate {
  return estimateModelFit({
    weightsBytes: weightsBytes && weightsBytes > 0 ? weightsBytes : spec.approxWeightsBytes,
    overheadBytes: spec.runtimeOverheadBytes,
    ...(weightsBytes && weightsBytes > 0 ? {} : { weightsAssumed: true, weightsNote: "catalog size; folder not read yet" }),
    ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
  });
}

/** Resolves the numeric output dimension for a Matryoshka setting against a native dimension. Pure. */
export function resolveMatryoshkaDimension(nativeDimension: number, target: LcoMatryoshkaDimension): number {
  if (!Number.isInteger(nativeDimension) || nativeDimension < 1) {
    throw new LcoOmniEmbeddingError("invalid-input", `Invalid native embedding dimension: ${nativeDimension}.`);
  }
  if (!isLcoMatryoshkaDimension(target)) {
    throw new LcoOmniEmbeddingError("invalid-input", `Unsupported Matryoshka dimension: ${String(target)}.`);
  }
  if (target === "full") return nativeDimension;
  if (target > nativeDimension) {
    throw new LcoOmniEmbeddingError("dimension-mismatch", `Requested Matryoshka dimension ${target} exceeds native dimension ${nativeDimension}.`);
  }
  return target;
}

/** Truncates a vector to the Matryoshka prefix and re-normalizes to unit L2 length. Pure. */
export function truncateMatryoshkaVector(vector: ArrayLike<number>, target: LcoMatryoshkaDimension): Float32Array {
  const dim = resolveMatryoshkaDimension(vector.length, target);
  const out = new Float32Array(dim);
  let sumSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const value = vector[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new LcoOmniEmbeddingError("invalid-input", `Embedding coordinate at index ${i} is not a finite number.`);
    }
    out[i] = value;
    sumSq += value * value;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 0) {
    throw new LcoOmniEmbeddingError("invalid-input", "Cannot L2-normalize a zero-norm embedding vector.");
  }
  for (let i = 0; i < dim; i += 1) out[i] = out[i]! / norm;
  return out;
}

/** Cosine similarity for two equal-length vectors. Pure. */
export function lcoCosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number {
  if (left.length !== right.length || left.length === 0) {
    throw new LcoOmniEmbeddingError("dimension-mismatch", `Cannot compute cosine similarity for lengths ${left.length} and ${right.length}.`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 && Number.isFinite(dot) ? dot / denom : 0;
}

export const isRemoteNetworkUri = (value: string): boolean => REMOTE_URI_PATTERN.test(value.trim());

export type LcoOmniMetadata = Readonly<Record<string, string | number | boolean>>;
export interface LcoOmniTextInput { readonly id: string; readonly modality: "text"; readonly text: string; readonly label?: string; readonly metadata?: LcoOmniMetadata }
export interface LcoOmniMediaInputBase { readonly id: string; readonly mimeType: string; readonly bytes?: Uint8Array; readonly base64?: string; readonly localPath?: string; readonly label?: string; readonly metadata?: LcoOmniMetadata }
export interface LcoOmniImageInput extends LcoOmniMediaInputBase { readonly modality: "image" }
export interface LcoOmniAudioInput extends LcoOmniMediaInputBase { readonly modality: "audio"; readonly durationSeconds?: number }
export interface LcoOmniVideoInput extends LcoOmniMediaInputBase { readonly modality: "video"; readonly frameCount?: number; readonly durationSeconds?: number }
export type LcoOmniInputItem = LcoOmniTextInput | LcoOmniImageInput | LcoOmniAudioInput | LcoOmniVideoInput;

/** Enforces local-only inputs and refuses any remote URL / network egress before encoding. Pure. */
export function assertLocalOnlyEmbeddingInput(item: LcoOmniInputItem): void {
  if (!item.id.trim() || item.id.length > 256 || /\p{Cc}/u.test(item.id)) {
    throw new LcoOmniEmbeddingError("invalid-input", "Embedding item id must be a non-empty plain string.");
  }
  if (item.modality === "text") {
    if (!item.text.trim()) throw new LcoOmniEmbeddingError("invalid-input", `Text item "${item.id}" must not be empty.`);
    return;
  }
  if (!item.mimeType.trim() || !item.mimeType.includes("/")) {
    throw new LcoOmniEmbeddingError("invalid-input", `Media item "${item.id}" requires a valid MIME type.`);
  }
  if (item.localPath !== undefined) {
    if (isRemoteNetworkUri(item.localPath)) {
      throw new LcoOmniEmbeddingError("network-egress-refused", `Refused remote media URI for item "${item.id}"; local files or bytes only.`);
    }
    if (!item.localPath.startsWith("/") || /\p{Cc}/u.test(item.localPath)) {
      throw new LcoOmniEmbeddingError("invalid-input", `Local path for item "${item.id}" must be an absolute path.`);
    }
  }
  if (item.base64 !== undefined) {
    const trimmed = item.base64.trim();
    if (isRemoteNetworkUri(trimmed)) {
      throw new LcoOmniEmbeddingError("network-egress-refused", `Refused remote URL or data URI in base64 payload for item "${item.id}"; zero network egress is permitted.`);
    }
    const compact = trimmed.replace(/\s+/gu, "");
    if (!compact || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
      throw new LcoOmniEmbeddingError("invalid-input", `Base64 payload for item "${item.id}" is malformed.`);
    }
  }
  const hasPayload = Boolean(item.bytes?.byteLength || item.base64?.trim() || item.localPath?.trim());
  if (!hasPayload) {
    throw new LcoOmniEmbeddingError("invalid-input", `Media item "${item.id}" must provide local bytes, base64, or a localPath.`);
  }
}

export interface DiscoveredLcoOmniCheckpoint {
  readonly modelId: LcoOmniModelId;
  readonly name: string;
  readonly repository: string;
  readonly installed: boolean;
  readonly modelDir?: string;
  readonly checkpointIdentity?: string;
  readonly nativeDimension: number;
  readonly supportedModalities: readonly LcoOmniModality[];
  readonly supportedMatryoshkaDims: readonly LcoMatryoshkaDimension[];
  readonly weightsBytes: number;
  readonly weightsMeasured: boolean;
  readonly license: LcoOmniLicenseInfo;
  readonly memoryFit: ModelFitEstimate;
  readonly dependencyReady: boolean;
  readonly missingDependencies: readonly string[];
  readonly summary: string;
}

export interface LcoOmniSearchHit {
  readonly id: string;
  readonly modality: LcoOmniModality;
  readonly label: string;
  readonly score: number;
  readonly localPath?: string;
  readonly metadata?: LcoOmniMetadata;
  readonly contentSha256: string;
}

export interface LcoOmniSearchOptions {
  readonly topK?: number;
  readonly modalities?: readonly LcoOmniModality[];
  readonly minScore?: number;
}

export interface LcoOmniSearchResult {
  readonly modelId: LcoOmniModelId;
  readonly checkpointIdentity: string;
  readonly matryoshkaDim: LcoMatryoshkaDimension;
  readonly dimension: number;
  readonly networkEgressBlocked: true;
  readonly totalIndexed: number;
  readonly modalityCounts: Readonly<Record<LcoOmniModality, number>>;
  readonly hits: readonly LcoOmniSearchHit[];
}
