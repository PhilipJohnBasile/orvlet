// Remote GGUF expert geometry (row 2760, specs/model-run-plan.md): before a download, read only the
// tensor headers of a repository's GGUF files with HTTP range requests and split the bytes into
// dense weights and routed experts. The Model details plan uses this to say whether routed experts
// may stream from the SSD. Bounded prefixes may include initial tensor bytes; no model is acquired and no credential is sent.
import type { OrvletEngineModelHubSource } from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import {
  parseGgufTensorIndex,
  summarizeGgufExpertGeometry,
  type GgufExpertGeometry,
  type GgufTensorIndex,
} from "@orvlet/shared/gguf-geometry";
import { createServiceDescriptor } from "../descriptors.js";
import { createServiceLogger } from "../logger/serviceLogger.js";

const log = createServiceLogger("model-geometry");
const FIRST_RANGE_BYTES = 8 * 1024 * 1024;
const MAX_HEADER_BYTES = 256 * 1024 * 1024;

export interface ModelGeometryFile {
  path: string;
  size: number;
}

export interface IModelGeometryService {
  /**
   * Reads the header of every GGUF shard of one variant. Returns null when the listing has no
   * readable GGUF file; a network failure is reported as null (the plan then says it is not known).
   */
  read(params: {
    source?: OrvletEngineModelHubSource;
    repositoryId: string;
    revision: string;
    files: readonly ModelGeometryFile[];
    requestId?: string;
  }): Promise<GgufExpertGeometry | null>;
  cancel(requestId: string): Promise<void>;
}

export const IModelGeometryService = createServiceDescriptor<IModelGeometryService>(
  ServiceChannels.ModelGeometry,
);

function huggingFaceFileUrl(repositoryId: string, revision: string, path: string): string {
  const encoded = path.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `https://huggingface.co/${repositoryId}/resolve/${encodeURIComponent(revision)}/${encoded}`;
}

async function readRange(url: string, endInclusive: number, fileSize: number, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetchImpl(url, {
    headers: { Range: `bytes=0-${endInclusive}` }, credentials: "omit", signal,
  });
  const reader = response.body?.getReader();
  try {
    const expected = endInclusive + 1;
    if (response.status === 206) {
      if (response.headers.get("content-range") !== `bytes 0-${endInclusive}/${fileSize}`) throw new Error("The model header range identity changed.");
    } else if (response.status !== 200 || expected !== fileSize) {
      throw new Error("The model server did not honor the bounded header range.");
    }
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) !== expected)) throw new Error("The model header length differs from the requested prefix.");
    if (!reader) throw new Error("The model header response has no body.");
    const chunks: Uint8Array[] = []; let size = 0;
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength;
      if (size > expected) throw new Error("The model header response exceeds the requested prefix.");
      chunks.push(next.value);
    }
    if (size !== expected) throw new Error("The model header prefix is truncated.");
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } finally { await reader?.cancel().catch(() => {}); }
}

async function readShard(
  url: string,
  size: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  reserve: (bytes: number) => void,
): Promise<GgufTensorIndex | undefined> {
  let want = Math.min(size - 1, FIRST_RANGE_BYTES - 1);
  for (;;) {
    reserve(want + 1);
    const bytes = await readRange(url, want, size, fetchImpl, signal);
    const parsed = parseGgufTensorIndex(bytes, size);
    if (parsed.complete) return parsed;
    const needed = parsed.neededBytes ?? bytes.byteLength * 2;
    // A metadata-only shard can hold its whole (small) file as header. Larger files must have
    // their tensor table inside the bounded prefix.
    if (needed > MAX_HEADER_BYTES || (needed >= size && size > MAX_HEADER_BYTES)) return undefined;
    const next = Math.min(size, MAX_HEADER_BYTES, Math.max(needed, bytes.byteLength * 2));
    if (next <= bytes.byteLength) return undefined;
    want = next - 1;
  }
}

export function createModelGeometryService(fetchImpl: typeof fetch = fetch): IModelGeometryService {
  const pending = new Map<string, AbortController>();
  return {
    async cancel(requestId) { pending.get(requestId)?.abort(); },
    async read({ source = "huggingface", repositoryId, revision, files, requestId }) {
      if (source !== "huggingface" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(repositoryId) || repositoryId.length > 256 || !/^[a-f0-9]{40}$/u.test(revision)
        || files.length === 0 || files.length > 64 || new Set(files.map(file => file.path)).size !== files.length
        || files.some(file => !Number.isSafeInteger(file.size) || file.size <= 0 || file.path.length > 1024 || /[\\\x00-\x1f\x7f]/u.test(file.path) || file.path.split("/").some(part => !part || part === "." || part === ".."))) return null;
      if (requestId !== undefined && (!/^[a-f0-9-]{36}$/u.test(requestId) || pending.has(requestId))) return null;
      if (pending.size >= 4) return null;
      const id = requestId ?? crypto.randomUUID(); const controller = new AbortController();
      pending.set(id, controller);
      const boundedSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
      let requestedBytes = 0;
      const reserve = (bytes: number) => { requestedBytes += bytes; if (requestedBytes > 512 * 1024 ** 2) throw new Error("The model header request exceeds the aggregate prefix limit."); };
      const shards = files.filter(
        (file) =>
          file.size > 0 &&
          /\.gguf$/iu.test(file.path) &&
          !/^mmproj/iu.test(file.path) &&
          !/^dspark/iu.test(file.path),
      );
      if (shards.length === 0) { pending.delete(id); return null; }
      const indexes: GgufTensorIndex[] = [];
      try {
        for (const shard of shards) {
          boundedSignal.throwIfAborted();
          const index = await readShard(
            huggingFaceFileUrl(repositoryId, revision, shard.path),
            shard.size,
            fetchImpl,
            AbortSignal.any([boundedSignal, AbortSignal.timeout(30_000)]),
            reserve,
          );
          if (!index) return null;
          indexes.push(index);
        }
      } catch (error) {
        log.warn("remote_geometry_unavailable", {
          repositoryId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      } finally { pending.delete(id); }
      return summarizeGgufExpertGeometry(indexes);
    },
  };
}
