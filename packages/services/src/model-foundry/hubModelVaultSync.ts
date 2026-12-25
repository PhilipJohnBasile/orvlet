// SPDX-License-Identifier: Apache-2.0
// Edit-safe Model Vault / HuggingFace Hub refresh coordinator
// (specs/dec-2026-audit-council-upgrades.md, row 3456). Wires `planEditSafeHubRefresh` (preserving
// user-edited `chat_template.jinja` / `tokenizer_config.json` and refusing incomplete PLE tables)
// together with `downloadSafetensorsWithTensorDelta` (`planTensorDeltaDownload`) and AppleDouble
// filtering (`filterModelWeightEntries`). Async I/O only; atomic writes.
import { readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  downloadFileAtomically,
  downloadSafetensorsWithTensorDelta,
  sha256File,
} from "./hubSafetensorsDelta.js";
import {
  filterModelWeightEntries,
  planEditSafeHubRefresh,
  type EditSafeHubRefreshPlan,
  type HubFileState,
} from "./tensorDeltaSync.js";

const log = createServiceLogger("model-hub-delta-sync");
const REPO_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const REVISION_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/u;
const METADATA_IGNORE_NAMES = new Set([".orvlet-model.json", ".DS_Store"]);

export interface RemoteHubFileDescriptor extends HubFileState {
  /** Optional explicit remote download URL; defaults to Hugging Face resolve URL. */
  readonly url?: string;
  /** Optional per-tensor SHA-256 map enabling tensor-level Range delta download for `.safetensors`. */
  readonly remoteTensorHashes?: Readonly<Record<string, string>>;
}

export interface ModelVaultHubFileUpdateOutcome {
  readonly relativePath: string;
  readonly strategy: "tensor-delta" | "full-initial" | "full-fallback" | "full-file";
  readonly bytesDownloaded: number;
  readonly bytesReused: number;
  readonly savingsPct: number;
  readonly sha256: string;
  readonly fallbackReason?: string;
}

export interface ModelVaultHubRefreshOptions {
  readonly modelDir: string;
  readonly repositoryId: string;
  readonly revision: string;
  readonly remoteFiles: readonly RemoteHubFileDescriptor[];
  /** Baseline SHA-256 hashes from the prior installed revision (used to detect local user edits). */
  readonly baselineHashes?: Readonly<Record<string, string>>;
  /** Explicit user-modified relative paths (supplements `baselineHashes` mismatch detection). */
  readonly userModifiedPaths?: readonly string[];
  /** Hub origin (defaults to `https://huggingface.co`; tests may point at a loopback server). */
  readonly hubBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ModelVaultHubRefreshResult {
  readonly applied: boolean;
  readonly plan: EditSafeHubRefreshPlan;
  readonly updatedFiles: readonly ModelVaultHubFileUpdateOutcome[];
  readonly preservedUserFiles: readonly string[];
  readonly conflictingFiles: readonly string[];
  readonly refusedIncompleteFiles: readonly string[];
  readonly ignoredAppleDouble: readonly string[];
  readonly totalBytesDownloaded: number;
  readonly totalBytesReused: number;
}

function assertSafeRelativePath(relativePath: string): void {
  if (
    !relativePath ||
    isAbsolute(relativePath) ||
    relativePath.includes("\\") ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/u.test(relativePath)
  ) {
    throw new Error(`Invalid model relative path: ${relativePath}`);
  }
  const parts = relativePath.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe model relative path: ${relativePath}`);
  }
}

function confinePath(rootDir: string, relativePath: string): string {
  assertSafeRelativePath(relativePath);
  const root = resolve(rootDir);
  const target = resolve(root, relativePath);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Model file path escapes model directory: ${relativePath}`);
  }
  return target;
}

/** Builds a validated Hugging Face Hub resolve URL for a pinned revision and relative file path. */
export function buildHuggingFaceResolveUrl(
  repositoryId: string,
  revision: string,
  relativePath: string,
  hubBaseUrl = "https://huggingface.co",
): string {
  if (!REPO_SLUG_PATTERN.test(repositoryId)) {
    throw new Error(`Invalid Hub repository identifier: ${repositoryId}`);
  }
  if (!REVISION_PATTERN.test(revision) || revision.includes("..")) {
    throw new Error(`Invalid Hub revision: ${revision}`);
  }
  assertSafeRelativePath(relativePath);
  const base = hubBaseUrl.replace(/\/+$/u, "");
  const encodedPath = relativePath.split("/").map(encodeURIComponent).join("/");
  return `${base}/${repositoryId}/resolve/${encodeURIComponent(revision)}/${encodedPath}`;
}

async function listModelFilesRecursively(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".revisions" || entry.name.endsWith(".tmp") || METADATA_IGNORE_NAMES.has(entry.name)) {
      continue;
    }
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listModelFilesRecursively(rootDir, full)));
    } else if (entry.isFile()) {
      results.push(relative(rootDir, full).split(sep).join("/"));
    }
  }
  return results;
}

/**
 * Scans a local model directory asynchronously, ignoring macOS AppleDouble (`._*`) sidecars,
 * computing SHA-256 digests, and marking locally edited files relative to `baselineHashes`.
 */
export async function scanLocalModelFolderFiles(
  modelDir: string,
  baselineHashes?: Readonly<Record<string, string>>,
  userModifiedPaths?: readonly string[],
): Promise<{ readonly files: readonly HubFileState[]; readonly ignoredAppleDouble: readonly string[] }> {
  const allRelative = await listModelFilesRecursively(resolve(modelDir));
  const { accepted, ignoredAppleDouble } = filterModelWeightEntries(allRelative);
  const explicitModified = new Set(userModifiedPaths ?? []);
  const files: HubFileState[] = [];
  for (const relativePath of accepted.toSorted()) {
    const fullPath = confinePath(modelDir, relativePath);
    const { sha256 } = await sha256File(fullPath);
    const baseline = baselineHashes?.[relativePath]?.toLowerCase();
    const userModified = explicitModified.has(relativePath) || (baseline !== undefined && baseline !== sha256);
    files.push({
      relativePath,
      sha256,
      ...(userModified ? { userModified: true } : {}),
    });
  }
  return { files, ignoredAppleDouble };
}

/**
 * Executes an edit-safe Hub refresh for a Model Vault folder:
 * 1. Scans local files and invokes `planEditSafeHubRefresh` to preserve user-edited
 *    `chat_template.jinja` / `tokenizer_config.json` and refuse incomplete PLE tables or conflicts.
 * 2. Routes updated `.safetensors` files through `downloadSafetensorsWithTensorDelta`
 *    (`planTensorDeltaDownload`) with automatic full-download fallback when Range is unsupported.
 * 3. Downloads non-weight files atomically with SHA-256 verification.
 */
export async function refreshModelVaultFromHub(
  options: ModelVaultHubRefreshOptions,
): Promise<ModelVaultHubRefreshResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const localScan = await scanLocalModelFolderFiles(
    options.modelDir,
    options.baselineHashes,
    options.userModifiedPaths,
  );
  const remoteFilter = filterModelWeightEntries(options.remoteFiles.map((f) => f.relativePath));
  const acceptedRemoteSet = new Set(remoteFilter.accepted);
  const filteredRemote = options.remoteFiles.filter((f) => acceptedRemoteSet.has(f.relativePath));
  for (const remote of filteredRemote) assertSafeRelativePath(remote.relativePath);

  const plan = planEditSafeHubRefresh(localScan.files, filteredRemote);
  const ignoredAppleDouble = [...localScan.ignoredAppleDouble, ...remoteFilter.ignoredAppleDouble];

  if (!plan.canApplyCleanly) {
    log.warn("hub_refresh_refused", {
      repositoryId: options.repositoryId,
      conflictingFiles: plan.conflictingFiles,
      refusedIncompleteFiles: plan.refusedIncompleteFiles,
    });
    return {
      applied: false,
      plan,
      updatedFiles: [],
      preservedUserFiles: plan.preservedUserFiles,
      conflictingFiles: plan.conflictingFiles,
      refusedIncompleteFiles: plan.refusedIncompleteFiles,
      ignoredAppleDouble,
      totalBytesDownloaded: 0,
      totalBytesReused: 0,
    };
  }

  const localPaths = new Set(localScan.files.map((f) => f.relativePath));
  const remoteByPath = new Map(filteredRemote.map((f) => [f.relativePath, f]));
  const updatedFiles: ModelVaultHubFileUpdateOutcome[] = [];
  let totalBytesDownloaded = 0;
  let totalBytesReused = 0;

  for (const relativePath of plan.filesToUpdate) {
    options.signal?.throwIfAborted();
    const remote = remoteByPath.get(relativePath)!;
    const destinationPath = confinePath(options.modelDir, relativePath);
    const remoteUrl =
      remote.url ??
      buildHuggingFaceResolveUrl(
        options.repositoryId,
        options.revision,
        relativePath,
        options.hubBaseUrl,
      );
    const expectedFileSha256 = /^[a-f0-9]{64}$/iu.test(remote.sha256)
      ? remote.sha256.toLowerCase()
      : undefined;

    if (relativePath.toLowerCase().endsWith(".safetensors")) {
      const outcome = await downloadSafetensorsWithTensorDelta({
        localPath: localPaths.has(relativePath) ? destinationPath : undefined,
        destinationPath,
        remoteUrl,
        remoteTensorHashes: remote.remoteTensorHashes,
        expectedFileSha256,
        fetchImpl,
        headers: options.headers,
        signal: options.signal,
      });
      updatedFiles.push({
        relativePath,
        strategy: outcome.strategy,
        bytesDownloaded: outcome.bytesDownloaded,
        bytesReused: outcome.bytesReused,
        savingsPct: outcome.savingsPct,
        sha256: outcome.sha256,
        ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}),
      });
      totalBytesDownloaded += outcome.bytesDownloaded;
      totalBytesReused += outcome.bytesReused;
    } else {
      const outcome = await downloadFileAtomically({
        remoteUrl,
        destinationPath,
        expectedFileSha256,
        fetchImpl,
        headers: options.headers,
        signal: options.signal,
      });
      updatedFiles.push({
        relativePath,
        strategy: "full-file",
        bytesDownloaded: outcome.bytesDownloaded,
        bytesReused: 0,
        savingsPct: 0,
        sha256: outcome.sha256,
      });
      totalBytesDownloaded += outcome.bytesDownloaded;
    }
  }

  return {
    applied: true,
    plan,
    updatedFiles,
    preservedUserFiles: plan.preservedUserFiles,
    conflictingFiles: plan.conflictingFiles,
    refusedIncompleteFiles: plan.refusedIncompleteFiles,
    ignoredAppleDouble,
    totalBytesDownloaded,
    totalBytesReused,
  };
}
