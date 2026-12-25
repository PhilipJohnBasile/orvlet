/**
 * The context a managed llama.cpp server starts with (specs/managed-engine-installs-row-1631.md,
 * row 2457): the GGUF's own trained window trimmed to the memory this Mac has left after the weights,
 * instead of letting llama.cpp allocate the whole checkpoint context and fail to start. Pure except
 * for the bounded header read. No network, no model execution.
 */
import { open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { totalmem } from "node:os";
import { ORVLET_ENGINE_OVERHEAD_BYTES, fitContextToMemoryBudget } from "@orvlet/shared/local-model-fit";

/** The share of physical memory the managed server may use; macOS and Orvlet keep the rest. */
export const MANAGED_ENGINE_MEMORY_SHARE = 0.8;
/** Below this a chat model cannot hold the system prompt and one exchange, so Orvlet refuses. */
export const MANAGED_ENGINE_MIN_CONTEXT = 4_096;
/** Metadata beyond this size is not read; real checkpoints keep it far below. */
const MAX_HEADER_BYTES = 16 * 1024 * 1024;

/**
 * The vision projector beside a managed engine's GGUF, when the repository put one there. F16 and
 * BF16 come first, then the rest by name; the folder is read only, never changed.
 */
export async function findGgufProjector(modelPath: string): Promise<string | undefined> {
  const folder = dirname(modelPath);
  const entries = await readdir(folder).catch(() => [] as string[]);
  const projectors = entries
    .filter((name) => /^mmproj.*\.gguf$/iu.test(name))
    .sort((a, b) => {
      const rank = (name: string) => (/bf16/iu.test(name) ? 1 : /f16/iu.test(name) ? 0 : 2);
      return rank(a) - rank(b) || a.localeCompare(b);
    });
  return projectors[0] ? join(folder, projectors[0]) : undefined;
}

export interface GgufGeometry {
  readonly architecture?: string;
  /** The trained context window from `general.architecture`'s `context_length`. */
  readonly contextTokens?: number;
  readonly blockCount?: number;
  readonly headCount?: number;
  readonly kvHeadCount?: number;
  readonly keyLength?: number;
  readonly valueLength?: number;
  readonly embeddingLength?: number;
}

const enum GgufValueType {
  Uint8 = 0,
  Int8 = 1,
  Uint16 = 2,
  Int16 = 3,
  Uint32 = 4,
  Int32 = 5,
  Float32 = 6,
  Bool = 7,
  String = 8,
  Array = 9,
  Uint64 = 10,
  Int64 = 11,
  Float64 = 12,
}

const FIXED_VALUE_BYTES: Readonly<Record<number, number>> = {
  [GgufValueType.Uint8]: 1,
  [GgufValueType.Int8]: 1,
  [GgufValueType.Uint16]: 2,
  [GgufValueType.Int16]: 2,
  [GgufValueType.Uint32]: 4,
  [GgufValueType.Int32]: 4,
  [GgufValueType.Float32]: 4,
  [GgufValueType.Bool]: 1,
  [GgufValueType.Uint64]: 8,
  [GgufValueType.Int64]: 8,
  [GgufValueType.Float64]: 8,
};

/**
 * Reads the metadata Orvlet needs from a GGUF header: architecture, context window and attention
 * geometry. Undefined when the file is not a GGUF or the header cannot be read in the cap.
 */
export async function readGgufGeometry(path: string): Promise<GgufGeometry | undefined> {
  const handle = await open(path, "r").catch(() => null);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.allocUnsafe(MAX_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_HEADER_BYTES, 0);
    const data = buffer.subarray(0, bytesRead);
    return parseGgufHeader(data);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Parses the header bytes of a GGUF file. Pure; exported for tests. */
export function parseGgufHeader(data: Buffer): GgufGeometry | undefined {
  if (data.length < 24 || data.toString("latin1", 0, 4) !== "GGUF") return undefined;
  const version = data.readUInt32LE(4);
  if (version < 2 || version > 3) return undefined;
  let offset = 8;
  // tensor count then metadata count (both u64).
  offset += 8;
  const metadataCount = readUInt64(data, offset);
  offset += 8;
  if (metadataCount === undefined || metadataCount > 1_000_000) return undefined;
  const values = new Map<string, number | string>();
  try {
    for (let index = 0; index < metadataCount; index += 1) {
      const keyLength = readUInt64(data, offset);
      if (keyLength === undefined || keyLength > 1024) return undefined;
      offset += 8;
      const key = data.toString("utf8", offset, offset + keyLength);
      offset += keyLength;
      const type = data.readUInt32LE(offset);
      offset += 4;
      const read = readValue(data, offset, type);
      if (!read) return undefined;
      offset = read.offset;
      if (typeof read.value === "number" || typeof read.value === "string") values.set(key, read.value);
    }
  } catch {
    return undefined;
  }
  const architecture = values.get("general.architecture");
  const prefix = typeof architecture === "string" ? `${architecture}.` : "";
  const number = (key: string): number | undefined => {
    const value = values.get(`${prefix}${key}`);
    return typeof value === "number" ? value : undefined;
  };
  const headCount = number("attention.head_count");
  const kvHeadCount = number("attention.head_count_kv") ?? headCount;
  const embeddingLength = number("embedding_length");
  return {
    ...(typeof architecture === "string" ? { architecture } : {}),
    ...(number("context_length") ? { contextTokens: number("context_length")! } : {}),
    ...(number("block_count") ? { blockCount: number("block_count")! } : {}),
    ...(headCount ? { headCount } : {}),
    ...(kvHeadCount ? { kvHeadCount } : {}),
    ...(embeddingLength ? { embeddingLength } : {}),
    ...(number("attention.key_length") ? { keyLength: number("attention.key_length")! } : {}),
    ...(number("attention.value_length") ? { valueLength: number("attention.value_length")! } : {}),
  };
}

function readUInt64(data: Buffer, offset: number): number | undefined {
  if (offset + 8 > data.length) return undefined;
  const value = data.readBigUInt64LE(offset);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(value);
}

function readValue(
  data: Buffer,
  offset: number,
  type: number,
): { value: number | string | undefined; offset: number } | undefined {
  const fixed = FIXED_VALUE_BYTES[type];
  if (fixed !== undefined) {
    if (offset + fixed > data.length) return undefined;
    switch (type) {
      case GgufValueType.Uint8:
        return { value: data.readUInt8(offset), offset: offset + 1 };
      case GgufValueType.Int8:
        return { value: data.readInt8(offset), offset: offset + 1 };
      case GgufValueType.Uint16:
        return { value: data.readUInt16LE(offset), offset: offset + 2 };
      case GgufValueType.Int16:
        return { value: data.readInt16LE(offset), offset: offset + 2 };
      case GgufValueType.Uint32:
        return { value: data.readUInt32LE(offset), offset: offset + 4 };
      case GgufValueType.Int32:
        return { value: data.readInt32LE(offset), offset: offset + 4 };
      case GgufValueType.Float32:
        return { value: Math.round(data.readFloatLE(offset)), offset: offset + 4 };
      case GgufValueType.Bool:
        return { value: data.readUInt8(offset), offset: offset + 1 };
      case GgufValueType.Uint64: {
        const value = readUInt64(data, offset);
        return value === undefined ? undefined : { value, offset: offset + 8 };
      }
      case GgufValueType.Int64: {
        const value = data.readBigInt64LE(offset);
        return { value: Number(value), offset: offset + 8 };
      }
      case GgufValueType.Float64:
        return { value: Math.round(data.readDoubleLE(offset)), offset: offset + 8 };
      default:
        return undefined;
    }
  }
  if (type === GgufValueType.String) {
    const length = readUInt64(data, offset);
    if (length === undefined || length > data.length) return undefined;
    const start = offset + 8;
    if (start + length > data.length) return undefined;
    return { value: data.toString("utf8", start, start + length), offset: start + length };
  }
  if (type === GgufValueType.Array) {
    if (offset + 12 > data.length) return undefined;
    const elementType = data.readUInt32LE(offset);
    const count = readUInt64(data, offset + 4);
    if (count === undefined) return undefined;
    let cursor = offset + 12;
    // Arrays of numbers are skipped by their width; a head-count map keeps its first value.
    const fixed = FIXED_VALUE_BYTES[elementType];
    if (fixed !== undefined) {
      if (count > (data.length - cursor) / fixed) return undefined;
      const first = count > 0 ? readValue(data, cursor, elementType)?.value : undefined;
      return { value: first, offset: cursor + count * fixed };
    }
    // A tokenizer metadata array holds every token string, far more than the first few; skipping
    // only a prefix would desync the rest of the header (row 2457, a real Qwen GGUF failed this).
    for (let index = 0; index < count; index += 1) {
      if (index >= 1_000_000) return undefined;
      const element = readValue(data, cursor, elementType);
      if (!element) return undefined;
      cursor = element.offset;
    }
    return { value: undefined, offset: cursor };
  }
  return undefined;
}

/** The KV cache bytes per token a GGUF geometry implies at a 16-bit cache. Pure. */
export function ggufKvBytesPerToken(geometry: GgufGeometry): number | undefined {
  const heads = geometry.kvHeadCount;
  const blocks = geometry.blockCount;
  const embedding = geometry.embeddingLength;
  const headCount = geometry.headCount;
  if (!heads || !blocks) return undefined;
  const keyLength = geometry.keyLength ?? (embedding && headCount ? Math.round(embedding / headCount) : undefined);
  const valueLength = geometry.valueLength ?? keyLength;
  if (!keyLength || !valueLength) return undefined;
  return blocks * heads * (keyLength + valueLength) * 2;
}

export interface ManagedEngineContext {
  /** `--ctx-size` for the server, absent when the model's size is unknown (llama.cpp keeps its own). */
  readonly contextTokens?: number;
  /** Why Orvlet will not start this model here, in plain English. */
  readonly refusal?: string;
}

/**
 * The context a managed llama.cpp server starts this GGUF with (row 2457): its trained window, trimmed
 * to this Mac's memory after the weights, the KV cache at that context and the engine's overhead. A
 * model whose weights do not fit is refused with a reason instead of starting and failing.
 */
export function fittedManagedContext(options: {
  readonly totalMemoryBytes?: number;
  readonly modelBytes?: number;
  readonly geometry?: GgufGeometry;
}): ManagedEngineContext {
  const total = options.totalMemoryBytes ?? totalmem();
  const modelBytes = options.modelBytes;
  const geometry = options.geometry;
  const perToken = geometry ? ggufKvBytesPerToken(geometry) : undefined;
  if (!modelBytes || !perToken) {
    // Without a size Orvlet cannot fit the context; llama.cpp then keeps the checkpoint's own window.
    return {};
  }
  const fit = fitContextToMemoryBudget({
    budgetBytes: Math.floor(total * MANAGED_ENGINE_MEMORY_SHARE),
    weightsBytes: modelBytes,
    kvCacheBytesPerToken: perToken,
    overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES,
    ...(geometry?.contextTokens ? { maxContextTokens: geometry.contextTokens } : {}),
  });
  if (!fit.ok) {
    return {
      refusal: `${fit.reason} This managed engine starts only with a context that fits; choose a smaller quantization or free memory.`,
    };
  }
  if (fit.contextTokens === undefined) return {};
  const rounded = Math.max(512, Math.floor(fit.contextTokens / 512) * 512);
  if (rounded < MANAGED_ENGINE_MIN_CONTEXT) {
    return {
      refusal: `Only about ${rounded.toLocaleString("en-US")} tokens of context fit this Mac with this model. Choose a smaller quantization or free memory.`,
    };
  }
  return { contextTokens: rounded };
}
