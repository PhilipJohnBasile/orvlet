// SPDX-License-Identifier: Apache-2.0
// Tensor-level HTTP Range delta downloader for `.safetensors` model checkpoints
// (specs/dec-2026-audit-council-upgrades.md, row 3456). Async I/O only, atomic temp-file writes,
// verified per-tensor SHA-256 reuse, and clean fallback to full download when Range is unsupported.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  MAX_HEADER_BYTES,
  parseSafetensorsIndex,
  type SafetensorsIndex,
} from "@orvlet/shared/weight-space";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  copyFileSpanAndHash,
  downloadFileAtomically,
  fetchHttpByteRange,
  hashFileSpan,
  readExact,
  sha256File,
  writeAll,
} from "./hubDeltaIo.js";
import {
  filterModelWeightEntries,
  planTensorDeltaDownload,
  type TensorHeaderEntry,
} from "./tensorDeltaSync.js";

export { downloadFileAtomically, sha256File } from "./hubDeltaIo.js";

const log = createServiceLogger("model-hub-delta-sync");
const SHA256_HEX = /^[a-f0-9]{64}$/iu;

export interface LocalSafetensorsHeaderSummary {
  readonly index: SafetensorsIndex;
  readonly fileSize: number;
  readonly headers: readonly TensorHeaderEntry[];
}

export interface SafetensorsDeltaDownloadOptions {
  /** Existing local `.safetensors` file to reuse unchanged tensors from (optional). */
  readonly localPath?: string;
  /** Target path to atomically write the updated `.safetensors` checkpoint. */
  readonly destinationPath: string;
  readonly remoteUrl: string;
  /** Optional authoritative per-tensor SHA-256 map (fallback reads `__metadata__.tensor_sha256`). */
  readonly remoteTensorHashes?: Readonly<Record<string, string>>;
  /** Optional expected SHA-256 of the complete remote file. */
  readonly expectedFileSha256?: string;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface SafetensorsDeltaDownloadResult {
  readonly strategy: "tensor-delta" | "full-initial" | "full-fallback";
  readonly bytesDownloaded: number;
  readonly bytesReused: number;
  readonly totalBytes: number;
  readonly savingsPct: number;
  readonly reusedTensors: readonly string[];
  readonly fetchedTensors: readonly string[];
  readonly sha256: string;
  readonly fallbackReason?: string;
}

type RemoteHeaderProbe =
  | {
      readonly supported: true;
      readonly rawHeader: Buffer;
      readonly totalFileBytes: number;
      readonly index: SafetensorsIndex;
    }
  | {
      readonly supported: false;
      readonly reason: string;
    };

/** Reads a local `.safetensors` header and computes per-tensor SHA-256 entries asynchronously. */
export async function readLocalSafetensorsTensorHeaders(
  filePath: string,
): Promise<LocalSafetensorsHeaderSummary> {
  if (filterModelWeightEntries([basename(filePath)]).ignoredAppleDouble.length > 0) {
    throw new Error("macOS AppleDouble metadata file (._*) is not a valid safetensors checkpoint.");
  }
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 9) {
      throw new Error("Local safetensors checkpoint is missing or truncated.");
    }
    const prefix = await readExact(handle, 0, 8);
    const headerLen = Number(prefix.readBigUInt64LE(0));
    if (
      !Number.isSafeInteger(headerLen) ||
      headerLen <= 0 ||
      headerLen > MAX_HEADER_BYTES ||
      8 + headerLen > info.size
    ) {
      throw new Error("Local safetensors header length is invalid.");
    }
    const rawHeader = await readExact(handle, 0, 8 + headerLen);
    const index = parseSafetensorsIndex(rawHeader);
    const headers: TensorHeaderEntry[] = [];
    for (const tensor of index.tensors.values()) {
      const byteOffset = index.dataStart + tensor.dataStart;
      const byteLength = tensor.dataEnd - tensor.dataStart;
      if (byteOffset + byteLength > info.size) {
        throw new Error(`Local tensor ${tensor.name} extends beyond file end.`);
      }
      const sha256 = await hashFileSpan(handle, byteOffset, byteLength);
      headers.push({
        name: tensor.name,
        dtype: tensor.dtype,
        byteOffset,
        byteLength,
        sha256,
      });
    }
    return { index, fileSize: info.size, headers };
  } finally {
    await handle.close();
  }
}

async function fetchRemoteSafetensorsHeader(
  url: string,
  fetchImpl: typeof fetch,
  extraHeaders: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal | undefined,
): Promise<RemoteHeaderProbe> {
  const lenRange = await fetchHttpByteRange(url, 0, 7, fetchImpl, extraHeaders, signal);
  if (lenRange.status === "unsupported") return { supported: false, reason: lenRange.reason };
  const headerLength = Number(lenRange.bytes.readBigUInt64LE(0));
  if (
    !Number.isSafeInteger(headerLength) ||
    headerLength <= 0 ||
    headerLength > MAX_HEADER_BYTES ||
    8 + headerLength > lenRange.totalBytes
  ) {
    return {
      supported: false,
      reason: "Remote safetensors header length is invalid or exceeds limit.",
    };
  }
  const bodyRange = await fetchHttpByteRange(
    url,
    8,
    7 + headerLength,
    fetchImpl,
    extraHeaders,
    signal,
  );
  if (bodyRange.status === "unsupported") return { supported: false, reason: bodyRange.reason };
  if (bodyRange.totalBytes !== lenRange.totalBytes) {
    return { supported: false, reason: "Remote safetensors file size changed during header read." };
  }
  const rawHeader = Buffer.concat([lenRange.bytes, bodyRange.bytes]);
  try {
    const index = parseSafetensorsIndex(rawHeader);
    return { supported: true, rawHeader, totalFileBytes: lenRange.totalBytes, index };
  } catch (error) {
    return {
      supported: false,
      reason: `Remote safetensors header parse failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function resolveRemoteTensorHashes(
  index: SafetensorsIndex,
  explicitHashes?: Readonly<Record<string, string>>,
): Map<string, string> | null {
  let source: Record<string, unknown> | undefined = explicitHashes
    ? { ...explicitHashes }
    : undefined;
  if (!source && typeof index.metadata.tensor_sha256 === "string") {
    try {
      const parsed = JSON.parse(index.metadata.tensor_sha256) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        source = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  if (!source) return null;
  const hashes = new Map<string, string>();
  for (const name of index.tensors.keys()) {
    const raw = source[name];
    if (typeof raw !== "string" || !SHA256_HEX.test(raw)) return null;
    hashes.set(name, raw.toLowerCase());
  }
  return hashes;
}

/**
 * Downloads an updated `.safetensors` checkpoint using tensor-level HTTP Range requests when a
 * valid local checkpoint exists and the remote supports byte ranges + verifiable tensor digests.
 * Falls back cleanly to atomic full download whenever range requests or digests are unavailable.
 */
export async function downloadSafetensorsWithTensorDelta(
  options: SafetensorsDeltaDownloadOptions,
): Promise<SafetensorsDeltaDownloadResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const fullDownload = async (
    strategy: "full-initial" | "full-fallback",
    fallbackReason?: string,
  ): Promise<SafetensorsDeltaDownloadResult> => {
    const done = await downloadFileAtomically({
      remoteUrl: options.remoteUrl,
      destinationPath: options.destinationPath,
      expectedFileSha256: options.expectedFileSha256,
      fetchImpl,
      headers: options.headers,
      signal: options.signal,
    });
    return {
      strategy,
      bytesDownloaded: done.bytesDownloaded,
      bytesReused: 0,
      totalBytes: done.bytesDownloaded,
      savingsPct: 0,
      reusedTensors: [],
      fetchedTensors: [],
      sha256: done.sha256,
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  };

  if (!options.localPath) return fullDownload("full-initial");
  const localInfo = await stat(options.localPath).catch(() => null);
  if (!localInfo?.isFile()) return fullDownload("full-initial");

  let local: LocalSafetensorsHeaderSummary;
  try {
    local = await readLocalSafetensorsTensorHeaders(options.localPath);
  } catch (error) {
    const reason = `Local safetensors header unreadable: ${error instanceof Error ? error.message : String(error)}`;
    log.warn("tensor_delta_fallback_local", { reason });
    return fullDownload("full-fallback", reason);
  }

  const probe = await fetchRemoteSafetensorsHeader(
    options.remoteUrl,
    fetchImpl,
    options.headers,
    options.signal,
  );
  if (!probe.supported) {
    log.info("tensor_delta_fallback_range", { reason: probe.reason });
    return fullDownload("full-fallback", probe.reason);
  }

  const remoteHashMap = resolveRemoteTensorHashes(probe.index, options.remoteTensorHashes);
  if (!remoteHashMap) {
    return fullDownload(
      "full-fallback",
      "Remote safetensors header lacks verifiable per-tensor SHA-256 digests.",
    );
  }

  const remoteHeaders: TensorHeaderEntry[] = [];
  for (const tensor of probe.index.tensors.values()) {
    const byteOffset = probe.index.dataStart + tensor.dataStart;
    const byteLength = tensor.dataEnd - tensor.dataStart;
    if (byteOffset + byteLength > probe.totalFileBytes) {
      return fullDownload(
        "full-fallback",
        `Remote tensor ${tensor.name} extends beyond declared file size.`,
      );
    }
    remoteHeaders.push({
      name: tensor.name,
      dtype: tensor.dtype,
      byteOffset,
      byteLength,
      sha256: remoteHashMap.get(tensor.name)!,
    });
  }

  const plan = planTensorDeltaDownload(local.headers, remoteHeaders);
  const localByName = new Map(local.headers.map((entry) => [entry.name, entry]));
  const remoteByName = new Map(remoteHeaders.map((entry) => [entry.name, entry]));

  await mkdir(dirname(options.destinationPath), { recursive: true });
  const tmpPath = `${options.destinationPath}.${randomUUID()}.tmp`;
  let bytesDownloaded = probe.rawHeader.byteLength;
  let bytesReused = 0;
  let midTransferFallbackReason: string | undefined;

  const localHandle = await open(options.localPath, "r");
  const destHandle = await open(tmpPath, "wx");
  try {
    await destHandle.truncate(probe.totalFileBytes);
    await writeAll(destHandle, probe.rawHeader, 0);

    for (const tensorName of plan.reusedTensors) {
      const localEntry = localByName.get(tensorName)!;
      const remoteEntry = remoteByName.get(tensorName)!;
      const copiedSha = await copyFileSpanAndHash(
        localHandle,
        localEntry.byteOffset,
        destHandle,
        remoteEntry.byteOffset,
        remoteEntry.byteLength,
      );
      if (copiedSha !== remoteEntry.sha256) {
        throw new Error(
          `Local reused tensor ${tensorName} changed while assembling delta checkpoint.`,
        );
      }
      bytesReused += remoteEntry.byteLength;
    }

    for (const fetchRange of plan.rangesToFetch) {
      if (fetchRange.byteLength === 0) continue;
      const fetched = await fetchHttpByteRange(
        options.remoteUrl,
        fetchRange.startByte,
        fetchRange.endByteInclusive,
        fetchImpl,
        options.headers,
        options.signal,
      );
      if (fetched.status === "unsupported") {
        midTransferFallbackReason = fetched.reason;
        break;
      }
      const expectedTensorSha = remoteByName.get(fetchRange.name)?.sha256;
      const actualTensorSha = createHash("sha256").update(fetched.bytes).digest("hex");
      if (expectedTensorSha && actualTensorSha !== expectedTensorSha) {
        throw new Error(`Fetched tensor ${fetchRange.name} SHA-256 mismatch.`);
      }
      await writeAll(destHandle, fetched.bytes, fetchRange.startByte);
      bytesDownloaded += fetched.bytes.byteLength;
    }

    if (!midTransferFallbackReason) {
      await destHandle.sync();
    }
  } catch (error) {
    await destHandle.close().catch(() => undefined);
    await localHandle.close().catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await destHandle.close();
  await localHandle.close();

  if (midTransferFallbackReason) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    log.info("tensor_delta_fallback_mid_transfer", { reason: midTransferFallbackReason });
    return fullDownload("full-fallback", midTransferFallbackReason);
  }

  const finalDigest = await sha256File(tmpPath);
  if (
    finalDigest.bytes !== probe.totalFileBytes ||
    (options.expectedFileSha256 && finalDigest.sha256 !== options.expectedFileSha256.toLowerCase())
  ) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw new Error("Assembled tensor-delta checkpoint failed final integrity check.");
  }

  await rename(tmpPath, options.destinationPath);
  return {
    strategy: "tensor-delta",
    bytesDownloaded,
    bytesReused,
    totalBytes: probe.totalFileBytes,
    savingsPct: plan.savingsPct,
    reusedTensors: plan.reusedTensors,
    fetchedTensors: plan.rangesToFetch.map((range) => range.name),
    sha256: finalDigest.sha256,
  };
}
