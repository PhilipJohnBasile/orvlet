// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { MAX_HEADER_BYTES, parseSafetensorsIndex, readWeightValue, shapeElements, weightDtypeBytes,
  type SafetensorsTensorEntry } from "@orvlet/shared/weight-space";
import { filterModelWeightEntries } from "../model-foundry/tensorDeltaSync.js";

const MAX_BYTES = 16 * 1024 ** 3;
const BLOCK = 4 * 1024 ** 2;

async function readInto(handle: FileHandle, buffer: Buffer, position: number) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesRead) throw new Error("Unexpected end of safetensors file.");
    offset += bytesRead;
  }
}

async function range(handle: FileHandle, start: number, length: number) {
  const buffer = Buffer.allocUnsafe(length);
  await readInto(handle, buffer, start);
  return buffer;
}

async function shardMap(path: string): Promise<Map<string, string> | undefined> {
  const handle = await open(join(dirname(path), "model.safetensors.index.json"), "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!handle) return;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_HEADER_BYTES) throw new Error("Invalid safetensors shard index size.");
    const { weight_map } = JSON.parse((await range(handle, 0, info.size)).toString("utf8"));
    if (!weight_map || typeof weight_map !== "object" || Array.isArray(weight_map)) throw new Error("Invalid safetensors shard index.");
    const map = new Map<string, string>();
    for (const [tensor, shard] of Object.entries(weight_map)) {
      if (typeof shard !== "string" || !/^[^/\\]+\.safetensors$/u.test(shard) || filterModelWeightEntries([shard]).ignoredAppleDouble.length > 0) {
        throw new Error("Invalid safetensors shard name.");
      }
      map.set(tensor, shard);
    }
    return [...map.values()].includes(basename(path)) ? map : undefined;
  } finally {
    await handle.close();
  }
}

/** One descriptor at a time. Tensor offsets are always relative to their own shard. */
export async function visitSafetensors(path: string, visit: (entry: SafetensorsTensorEntry,
  sample: (maxRows: number, maxColumns: number) => Promise<number[][]>) => Promise<void>) {
  if (filterModelWeightEntries([basename(path)]).ignoredAppleDouble.length > 0) {
    throw new Error("macOS AppleDouble metadata file (._*) is not a valid safetensors checkpoint.");
  }
  const map = await shardMap(path);
  if (!map && /-\d+-of-\d+\.safetensors$/u.test(basename(path))) throw new Error("The selected shard requires its model.safetensors.index.json mapping.");
  const shards = map ? [...new Set(map.values())].sort() : [basename(path)];
  const identities = new Map<string, { ino: number; dev: number; ctimeMs: number }>();
  const digests: [string, string][] = [];
  const metadata: Record<string, string> = Object.create(null);
  const seen = new Set<string>();
  let bytes = 0;
  let headerBytes = 0;
  let mtimeMs = 0;
  const block = Buffer.allocUnsafe(BLOCK);
  for (const shard of shards) {
    const handle = await open(join(dirname(path), shard), "r");
    try {
      const info = await handle.stat();
      identities.set(shard, info);
      bytes += info.size;
      if (!info.isFile() || bytes > MAX_BYTES) throw new Error("Checkpoint exceeds the 16 GiB limit or is not a regular file.");
      mtimeMs = Math.max(mtimeMs, info.mtimeMs);
      const length = Number((await range(handle, 0, 8)).readBigUInt64LE());
      headerBytes += length;
      if (headerBytes > MAX_HEADER_BYTES) throw new Error("Checkpoint headers exceed the 32 MiB metadata limit.");
      if (length < 1 || length > MAX_HEADER_BYTES || length + 8 > info.size) throw new Error("Invalid safetensors header length.");
      const index = parseSafetensorsIndex(await range(handle, 0, 8 + length));
      Object.assign(metadata, index.metadata);
      let end = 0;
      for (const entry of [...index.tensors.values()].sort((a, b) => a.dataStart - b.dataStart || a.dataEnd - b.dataEnd)) {
        if (entry.dataStart !== end || index.dataStart + entry.dataEnd > info.size || seen.has(entry.name) ||
            (map && map.get(entry.name) !== shard)) throw new Error(`Invalid tensor span or shard mapping for ${entry.name}.`);
        seen.add(entry.name);
        end = entry.dataEnd;
        const columns = entry.shape.at(-1)!;
        const rows = shapeElements(entry.shape.slice(0, -1));
        const stride = weightDtypeBytes(entry.dtype);
        await visit(entry, async (maxRows, maxColumns) => {
          if (!Number.isSafeInteger(maxRows) || !Number.isSafeInteger(maxColumns) || maxRows < 0 || maxColumns < 0 || maxRows * maxColumns > 4096) {
            throw new Error("Tensor sample exceeds the 4096-element window.");
          }
          const sampled: number[][] = [];
          for (let row = 0; row < Math.min(rows, maxRows); row++) {
            const data = await range(handle, index.dataStart + entry.dataStart + row * columns * stride, Math.min(columns, maxColumns) * stride);
            const view = new DataView(data.buffer, data.byteOffset, data.length);
            sampled.push(Array.from({ length: data.length / stride }, (_, col) => readWeightValue(view, col * stride, entry.dtype)));
          }
          return sampled;
        });
      }
      if (index.dataStart + end !== info.size) throw new Error("Safetensors data length differs from its header.");
      const hash = createHash("sha256");
      for (let pos = 0; pos < info.size; pos += BLOCK) {
        const chunk = block.subarray(0, Math.min(BLOCK, info.size - pos));
        await readInto(handle, chunk, pos);
        hash.update(chunk);
      }
      if ((await handle.stat()).ctimeMs !== info.ctimeMs) throw new Error("Checkpoint changed during inspection.");
      digests.push([shard, hash.digest("hex")]);
    } finally {
      await handle.close();
    }
  }
  if (map && seen.size !== map.size) throw new Error("Missing tensor in safetensors shard index.");
  const sha256 = shards.length === 1 ? digests[0]![1] : createHash("sha256").update(JSON.stringify(digests)).digest("hex");
  async function assertUnchanged() {
    for (const [name, original] of identities) {
      const current = await stat(join(dirname(path), name));
      if (current.ino !== original.ino || current.dev !== original.dev || current.ctimeMs !== original.ctimeMs) {
        throw new Error("Checkpoint changed during recipe evaluation.");
      }
    }
  }
  await assertUnchanged();
  return { bytes, sha256, mtimeMs, metadata, shards, assertUnchanged };
}
