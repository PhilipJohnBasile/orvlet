// SPDX-License-Identifier: Apache-2.0
// Pure-CPU tensor-level delta download planner (Splash 1.8.0 -97% bandwidth pattern),
// edit-safe Hub refresh preserving local chat_template.jinja (Kapitsa v0.2.45),
// macOS exFAT AppleDouble (._*) weight filter (Kapitsa v0.2.41), and cold-KV F_NOCACHE policy
// (mlx-node v0.0.32; specs/dec-2026-audit-council-upgrades.md).

export interface TensorHeaderEntry {
  readonly name: string;
  readonly dtype: string;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface TensorByteRangeFetch {
  readonly name: string;
  readonly startByte: number;
  readonly endByteInclusive: number;
  readonly byteLength: number;
  readonly reason: "added" | "changed";
}

export interface TensorDeltaPlan {
  readonly reusedTensors: readonly string[];
  readonly rangesToFetch: readonly TensorByteRangeFetch[];
  readonly totalRemoteBytes: number;
  readonly downloadBytes: number;
  readonly reusedBytes: number;
  readonly savingsPct: number;
}

/**
 * Diffs local vs remote safetensors/GGUF tensor headers so updates touching only an MTP head or
 * small subset download solely changed byte ranges and reuse unchanged tensors locally.
 */
function assertTensorHeaderGeometry(entry: TensorHeaderEntry): void {
  if (!Number.isInteger(entry.byteOffset) || entry.byteOffset < 0 ||
    !Number.isInteger(entry.byteLength) || entry.byteLength < 0) {
    throw new Error(`Tensor header ${entry.name} has invalid byte geometry.`);
  }
}

export function planTensorDeltaDownload(
  localHeaders: readonly TensorHeaderEntry[],
  remoteHeaders: readonly TensorHeaderEntry[],
): TensorDeltaPlan {
  const localByName = new Map<string, TensorHeaderEntry>();
  for (const t of localHeaders) {
    assertTensorHeaderGeometry(t);
    if (localByName.has(t.name)) throw new Error(`Duplicate local tensor header: ${t.name}.`);
    localByName.set(t.name, t);
  }
  const seenRemote = new Set<string>();
  for (const t of remoteHeaders) {
    assertTensorHeaderGeometry(t);
    if (seenRemote.has(t.name)) throw new Error(`Duplicate remote tensor header: ${t.name}.`);
    seenRemote.add(t.name);
  }

  const reusedTensors: string[] = [];
  const rangesToFetch: TensorByteRangeFetch[] = [];
  let totalRemoteBytes = 0;
  let downloadBytes = 0;
  let reusedBytes = 0;

  for (const remote of remoteHeaders) {
    totalRemoteBytes += remote.byteLength;
    const local = localByName.get(remote.name);
    if (local && local.sha256 === remote.sha256 && local.byteLength === remote.byteLength && local.dtype === remote.dtype) {
      reusedTensors.push(remote.name);
      reusedBytes += remote.byteLength;
    } else {
      rangesToFetch.push({
        name: remote.name,
        startByte: remote.byteOffset,
        endByteInclusive: Math.max(remote.byteOffset, remote.byteOffset + remote.byteLength - 1),
        byteLength: remote.byteLength,
        reason: local ? "changed" : "added",
      });
      downloadBytes += remote.byteLength;
    }
  }

  const savingsPct =
    totalRemoteBytes > 0 ? Math.round(((totalRemoteBytes - downloadBytes) / totalRemoteBytes) * 10000) / 100 : 0;

  return { reusedTensors, rangesToFetch, totalRemoteBytes, downloadBytes, reusedBytes, savingsPct };
}

export interface HubFileState {
  readonly relativePath: string;
  readonly sha256: string;
  readonly userModified?: boolean;
  readonly complete?: boolean;
}

export interface EditSafeHubRefreshPlan {
  readonly filesToUpdate: readonly string[];
  readonly preservedUserFiles: readonly string[];
  readonly conflictingFiles: readonly string[];
  readonly refusedIncompleteFiles: readonly string[];
  readonly canApplyCleanly: boolean;
}

const PRESERVE_LOCAL_EDIT_FILES = new Set(["chat_template.jinja", "tokenizer_config.json"]);
const REQUIRED_COMPLETE_TABLES = /(?:ngram-table|engram|ple_table)\.safetensors$/iu;

/**
 * Plans an edit-safe Hugging Face Hub refresh: keeps user-edited `chat_template.jinja`, refuses
 * incomplete PLE/ngram tables before overwriting local copies, and reports all conflicts at once.
 */
export function planEditSafeHubRefresh(
  localFiles: readonly HubFileState[],
  remoteFiles: readonly HubFileState[],
): EditSafeHubRefreshPlan {
  const localMap = new Map<string, HubFileState>();
  for (const f of localFiles) localMap.set(f.relativePath, f);

  const filesToUpdate: string[] = [];
  const preservedUserFiles: string[] = [];
  const conflictingFiles: string[] = [];
  const refusedIncompleteFiles: string[] = [];

  for (const remote of remoteFiles) {
    if (remote.complete === false && REQUIRED_COMPLETE_TABLES.test(remote.relativePath)) {
      refusedIncompleteFiles.push(remote.relativePath);
      continue;
    }
    const local = localMap.get(remote.relativePath);
    if (!local) {
      filesToUpdate.push(remote.relativePath);
      continue;
    }
    if (local.sha256 === remote.sha256) continue;
    if (local.userModified) {
      const base = remote.relativePath.split("/").at(-1) ?? remote.relativePath;
      if (PRESERVE_LOCAL_EDIT_FILES.has(base)) {
        preservedUserFiles.push(remote.relativePath);
      } else {
        conflictingFiles.push(remote.relativePath);
      }
      continue;
    }
    filesToUpdate.push(remote.relativePath);
  }

  return {
    filesToUpdate,
    preservedUserFiles,
    conflictingFiles,
    refusedIncompleteFiles,
    canApplyCleanly: conflictingFiles.length === 0 && refusedIncompleteFiles.length === 0,
  };
}

/**
 * Filters macOS AppleDouble (`._*`) resource-fork sidecar files on exFAT external SSDs so model
 * loaders never try to parse corrupt 4 KiB AppleDouble files as `.safetensors` or `.gguf`.
 */
export function filterModelWeightEntries(filePaths: readonly string[]): {
  readonly accepted: readonly string[];
  readonly ignoredAppleDouble: readonly string[];
} {
  const accepted: string[] = [];
  const ignoredAppleDouble: string[] = [];
  for (const raw of filePaths) {
    const leaf = raw.split(/[\\/]/u).at(-1) ?? raw;
    if (leaf.startsWith("._")) {
      ignoredAppleDouble.push(raw);
    } else {
      accepted.push(raw);
    }
  }
  return { accepted, ignoredAppleDouble };
}

export interface ColdKvStoragePolicy {
  readonly useFNocache: boolean;
  readonly segmentBytes: number;
  readonly prewarmInitialWeightPages: boolean;
  readonly reason: string;
}

/**
 * Computes storage I/O hints for Apple Silicon cold KV spills and external/NAS weight directories:
 * enables `F_NOCACHE` on cold KV segments so spills do not evict hot model weights from unified
 * page cache, and enables pre-dispatch weight page warm-up on external/network volumes.
 */
export function resolveColdKvStoragePolicy(options: {
  readonly platform: NodeJS.Platform;
  readonly isExternalOrNetworkVolume: boolean;
  readonly coldKvActive: boolean;
}): ColdKvStoragePolicy {
  const useFNocache = options.platform === "darwin" && options.coldKvActive;
  const prewarmInitialWeightPages = options.isExternalOrNetworkVolume;
  const reasons: string[] = [];
  if (useFNocache) reasons.push("Enable macOS F_NOCACHE on cold KV SSD segments to preserve unified weight page cache.");
  if (prewarmInitialWeightPages) reasons.push("Pre-warm initial weight pages before Metal dispatch to prevent slow-disk GPU watchdogs.");
  if (reasons.length === 0) reasons.push("Standard internal-NVMe buffered I/O policy.");
  return {
    useFNocache,
    segmentBytes: 4 * 1024 * 1024,
    prewarmInitialWeightPages,
    reason: reasons.join(" "),
  };
}
