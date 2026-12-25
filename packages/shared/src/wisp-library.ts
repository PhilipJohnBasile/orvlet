// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

const GIB = 1024 ** 3;

export const WISP2_REPOSITORY = "philipjohnbasile/Wisp-2-0.8B-MLX-8bit";
export const WISP2_PINNED_REVISION = "f744fc611e54ba2a4322d53d649a4537e981f90f";
/** Required shelf files and their Hub sizes at the immutable release above. */
const pinnedFiles = {
  "LICENSE": 11_357,
  "NOTICE": 513,
  "config.json": 1_878,
  "d2t.npy": 262_272,
  "generation_config.json": 220,
  "merges.txt": 3_353_259,
  "meta.json": 532,
  "model.safetensors": 849_640_767,
  "mtp.safetensors": 23_028_868,
  "mtp_config.json": 484,
  "special_tokens_map.json": 268,
  "tokenizer.json": 12_807_196,
  "tokenizer_config.json": 16_712,
  "vocab.json": 6_722_759,
};
export const WISP2_DOWNLOAD_BYTES = Object.values(pinnedFiles).reduce((sum, size) => sum + size, 0);
export const WISP2_MIN_UNIFIED_MEMORY_BYTES = 8 * GIB;
export const WISP2_RECOMMENDED_FREE_DISK_BYTES = 2 * GIB;
export const WISP2_CARD_URL = `https://huggingface.co/${WISP2_REPOSITORY}`;

export const WISP21_PRO_REPOSITORY = "philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX";
/** Approximate on-disk size of the 8-bit Qwen2 1.5B trunk + EAGLE-3 v2 sidecar + vocabulary maps (~1.62 GiB). */
export const WISP21_PRO_APPROX_BYTES = 1_743_861_775;
export const WISP21_PRO_MIN_UNIFIED_MEMORY_BYTES = 8 * GIB;
export const WISP21_PRO_CARD_URL = `https://huggingface.co/${WISP21_PRO_REPOSITORY}`;

/** Hugging Face repository for Nonian 1.0. Never auto-fetched. */
export const NONIAN_1_0_REPOSITORY = "philipjohnbasile/Nonian-1.0";

export interface WispMachineFacts {
  readonly memoryTotalBytes?: number | undefined;
  readonly platform?: string | undefined;
  readonly architecture?: string | undefined;
}

export type WispGate =
  | { readonly state: "available" }
  | { readonly state: "unavailable" | "unknown"; readonly reason: string };

export function evaluateWispGate({ platform, architecture, memoryTotalBytes }: WispMachineFacts): WispGate {
  if ((platform !== undefined && platform !== "darwin") || (architecture !== undefined && architecture !== "arm64")) {
    return { state: "unavailable", reason: "Wisp runs on Apple Silicon Macs." };
  }
  if (!platform || !architecture || !memoryTotalBytes || !Number.isFinite(memoryTotalBytes) || memoryTotalBytes < 0) {
    return { state: "unknown", reason: "This Mac's hardware could not be checked." };
  }
  // Match Flint's tolerance for reported versus advertised Mac memory.
  if (memoryTotalBytes < WISP2_MIN_UNIFIED_MEMORY_BYTES - 0.5 * GIB) {
    return { state: "unavailable", reason: "Wisp needs at least 8 GB of unified memory." };
  }
  return { state: "available" };
}

export function wispDownloadRequest() {
  return {
    source: "huggingface",
    repository: WISP2_REPOSITORY,
    format: "mlx",
    files: Object.keys(pinnedFiles),
    revision: WISP2_PINNED_REVISION,
  } as const;
}

export function isPinnedWispRevision(download: { readonly repository: string; readonly revision: string }): boolean {
  return download.repository === WISP2_REPOSITORY && download.revision === WISP2_PINNED_REVISION;
}

/** Wisp shares the Qwen FIM vocabulary, including when served under a local alias. */
export function isWispModelId(modelId: string): boolean {
  return /(?:^|[/\-_.\s])wisp(?:[-_.\s]|$)/iu.test(modelId);
}

/** Nonian shares the Qwen FIM vocabulary across Nonian 1.0, Nonian Scale and co-resident aliases. */
export function isNonianModelId(modelId: string): boolean {
  return /(?:^|[/\-_.\s])nonian(?:[/\-_.\s]|$)/iu.test(modelId);
}


/** Matches Nonian Scale 1.5B MLX EAGLE-3 checkpoints (HF ids, local library folders, and Nonian-1.0/editor bundles). */
export function isNonianScaleModelId(modelId: string): boolean {
  const normalized = modelId.replace(/\\/gu, "/");
  return (
    /(?:^|[/_-])nonian-scale(?:[-_.]1\.0)?(?:[-_.]1\.5b)?(?:-mlx)?(?:-8bit)?$/iu.test(normalized) ||
    /(?:^|[/_-])nonian(?:[-_.]1(?:[-_.]0)?)?(?:[-_][a-z0-9]{6,})?\/editor$/iu.test(normalized)
  );
}

/** Matches a Nonian Scale 1.5B engine model by logical ID, repository, or on-disk path (including UUID library folder mounts). */
export function isNonianScaleEngineModel(model: {
  readonly id: string;
  readonly repository?: string | null;
  readonly path?: string | null;
}): boolean {
  return (
    isNonianScaleModelId(model.id) ||
    (typeof model.repository === "string" && isNonianScaleModelId(model.repository)) ||
    (typeof model.path === "string" && isNonianScaleModelId(model.path))
  );
}

/** Matches Wisp-2.1 / Nonian Scale EAGLE-3 checkpoints (Hugging Face ids, local library folders, and gateway aliases). */
export function isWisp21ModelId(modelId: string): boolean {
  return (
    /(?:^|[/_-])wisp-2\.1-(?:1\.5b-pro|0\.5b-fast)(?:-mlx)?$/iu.test(modelId) ||
    /(?:^|[/_-])wisp-2\.1-1\.5b-fim$/iu.test(modelId) ||
    isNonianScaleModelId(modelId)
  );
}
