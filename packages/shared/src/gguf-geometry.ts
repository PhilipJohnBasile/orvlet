import { declaredGgufKvCache, GGUF_CACHE_KEY, isGgufKvCacheGeometry, type GgufKvCacheGeometry } from "./gguf-kv-geometry.js";
export { GGUF_DEFAULT_SWA_UBATCH, ggufKvCacheBytes, isGgufKvCacheGeometry, type GgufKvCacheGeometry } from "./gguf-kv-geometry.js";
// GGUF header geometry (row 2760, specs/model-run-plan.md): split a mixture of experts' bytes into
// dense and routed-expert parts from tensor metadata only. Pure: the caller supplies the header
// bytes and the file size; no weights are read.
export interface GgufTensorIndexEntry {
  name: string;
  /** Bytes from the start of this shard's tensor data section. */
  offset: number;
  /** Computed from the next tensor's offset (tensors are contiguous), or the file end. */
  bytes: number;
}

export interface GgufTensorIndex {
  complete: boolean;
  architecture?: string;
  cacheMetadata?: Readonly<Record<string, number | null>>;
  cacheArrays?: Readonly<Record<string, readonly number[] | null>>;
  cacheFloats?: Readonly<Record<string, number | null>>;
  kvCache?: GgufKvCacheGeometry | null;
  /** Bytes from the file start to the tensor data section (after alignment padding). */
  dataStart: number;
  tensors: GgufTensorIndexEntry[];
  /** Header bytes the parser needed; when incomplete, fetch at least this many. */
  neededBytes?: number;
}

class Reader {
  constructor(private readonly view: DataView, public at = 0) {}
  get remaining(): number {
    return this.view.byteLength - this.at;
  }
  u8(): number {
    this.need(1);
    const value = this.view.getUint8(this.at);
    this.at += 1;
    return value;
  }
  u16(): number {
    this.need(2);
    const value = this.view.getUint16(this.at, true);
    this.at += 2;
    return value;
  }
  u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.at, true);
    this.at += 4;
    return value;
  }
  u64(): number {
    this.need(8);
    const value = Number(this.view.getBigUint64(this.at, true));
    this.at += 8;
    return value;
  }
  integer(type: number): number | null {
    if (type === 0 || type === 7) return this.u8();
    if (type === 2) return this.u16();
    if (type === 4) return this.u32();
    if (type === 10) return this.u64();
    const size = type === 1 ? 1 : type === 3 ? 2 : type === 5 ? 4 : type === 11 ? 8 : 0;
    if (!size) return null;
    this.need(size);
    const n = size === 1 ? this.view.getInt8(this.at) : size === 2 ? this.view.getInt16(this.at, true)
      : size === 4 ? this.view.getInt32(this.at, true) : Number(this.view.getBigInt64(this.at, true));
    this.at += size;
    return n;
  }
  float(type: number): number | null {
    if (type === 6) {
      this.need(4);
      const value = this.view.getFloat32(this.at, true);
      this.at += 4;
      return value;
    }
    if (type === 12) {
      this.need(8);
      const value = this.view.getFloat64(this.at, true);
      this.at += 8;
      return value;
    }
    return null;
  }
  skip(bytes: number): void {
    this.need(bytes);
    this.at += bytes;
  }
  text(start: number, length: number): string {
    return new TextDecoder().decode(new Uint8Array(this.view.buffer, this.view.byteOffset + start, length));
  }
  private need(bytes: number): void {
    if (this.at + bytes > this.view.byteLength) throw new IncompleteHeader();
  }
}

class IncompleteHeader extends Error {}

function readString(reader: Reader): string {
  const length = reader.u64();
  if (length > 1_000_000) throw new Error("The GGUF header has an unreasonable string length.");
  const start = reader.at;
  reader.skip(length);
  return reader.text(start, length);
}

/** Skips one GGUF metadata value of `type` (the GGUF enum: 0..12). */
function skipValue(reader: Reader, type: number): void {
  switch (type) {
    case 0: // UINT8
    case 1: // INT8
    case 7: // BOOL
      reader.skip(1);
      return;
    case 2: // UINT16
    case 3: // INT16
      reader.skip(2);
      return;
    case 4: // UINT32
    case 5: // INT32
    case 6: // FLOAT32
      reader.skip(4);
      return;
    case 8: // STRING
      readString(reader);
      return;
    case 9: {
      // ARRAY
      const elementType = reader.u32();
      const count = reader.u64();
      if (count > 100_000_000) throw new Error("The GGUF header has an unreasonable array length.");
      for (let index = 0; index < count; index += 1) skipValue(reader, elementType);
      return;
    }
    case 10: // UINT64
    case 11: // INT64
    case 12: // FLOAT64
      reader.skip(8);
      return;
    default:
      throw new Error(`The GGUF header uses an unknown metadata type ${type}.`);
  }
}

const ROUTED_EXPERT = /^blk\.(\d+)\.ffn_(?:gate|up|down|gate_up)_exps\.weight$/u;
const ALIGNMENT_KEY = "general.alignment";

/**
 * Parses a GGUF header prefix into a tensor index. `bytes` may end before the tensor table is
 * complete; the result then has `complete: false` and the number of header bytes to fetch.
 */
export function parseGgufTensorIndex(bytes: Uint8Array, fileSize: number): GgufTensorIndex {
  const reader = new Reader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  try {
    const magic = reader.u32();
    if (magic !== 0x46554747) throw new Error("This is not a GGUF file.");
    const version = reader.u32();
    if (version !== 2 && version !== 3) throw new Error(`Unsupported GGUF version ${version}.`);
    const tensorCount = reader.u64();
    const metadataCount = reader.u64();
    if (metadataCount > 1_000_000) throw new Error("The GGUF header lists an unreasonable metadata count.");
    if (tensorCount > 1_000_000) throw new Error("The GGUF header lists an unreasonable tensor count.");
    let alignment = 32;
    let architecture: string | undefined;
    const cacheValues: Record<string, number | null> = {};
    const cacheArrays: Record<string, readonly number[] | null> = {};
    const cacheFloats: Record<string, number | null> = {};
    let cacheOverflow = false;
    for (let index = 0; index < metadataCount; index += 1) {
      const key = readString(reader);
      const type = reader.u32();
      if (key === ALIGNMENT_KEY && type === 4) {
        alignment = reader.u32();
      } else if (key === "general.architecture") {
        if (architecture !== undefined || type !== 8) cacheOverflow = true;
        if (type === 8) architecture = readString(reader); else skipValue(reader, type);
      } else if (key === "bailingmoe3.attention.head_count_kv" && type === 9) {
        if (Object.hasOwn(cacheArrays, key)) cacheOverflow = true;
        const elementType = reader.u32();
        const count = reader.u64();
        if ((elementType === 4 || elementType === 5) && count > 0 && count <= 512) {
          const items: number[] = [];
          let valid = true;
          for (let i = 0; i < count; i += 1) {
            const v = reader.integer(elementType);
            if (v === null || !Number.isSafeInteger(v) || v < 0 || v > 4096) valid = false;
            else items.push(v);
          }
          if (Object.keys(cacheArrays).length < 16) cacheArrays[key] = valid ? items : null;
          else cacheOverflow = true;
        } else {
          if (count > 100_000_000) throw new Error("The GGUF header has an unreasonable array length.");
          for (let i = 0; i < count; i += 1) skipValue(reader, elementType);
          cacheArrays[key] = null;
        }
      } else if (
        (key === "gemma4.attention.head_count_kv" ||
          key === "gemma4.attention.sliding_window_pattern" ||
          key === "gemma4.feed_forward_length" ||
          key === "gemma4.expert_feed_forward_length" ||
          key === "laguna.attention.head_count" ||
          key === "laguna.attention.head_count_kv" ||
          key === "laguna.attention.sliding_window_pattern" ||
          key === "laguna.expert_feed_forward_length") &&
        type === 9
      ) {
        if (Object.hasOwn(cacheArrays, key)) cacheOverflow = true;
        const elementType = reader.u32();
        const count = reader.u64();
        const isPattern = key.endsWith(".attention.sliding_window_pattern");
        const isHeads = key.endsWith(".attention.head_count") || key.endsWith(".attention.head_count_kv");
        const validElem = isPattern
          ? (elementType === 4 || elementType === 5 || elementType === 7)
          : isHeads
            ? (elementType === 4 || elementType === 5)
            : (elementType === 4 || elementType === 5 || elementType === 10 || elementType === 11);
        const minVal = isPattern ? 0 : 1;
        const maxVal = isPattern ? 1 : isHeads ? 4096 : 1_048_576;
        if (validElem && count > 0 && count <= 512) {
          const items: number[] = [];
          let valid = true;
          for (let i = 0; i < count; i += 1) {
            const v = reader.integer(elementType);
            if (v === null || !Number.isSafeInteger(v) || v < minVal || v > maxVal) valid = false;
            else items.push(v);
          }
          if (Object.keys(cacheArrays).length < 16) cacheArrays[key] = valid ? items : null;
          else cacheOverflow = true;
        } else {
          if (count > 100_000_000) throw new Error("The GGUF header has an unreasonable array length.");
          for (let i = 0; i < count; i += 1) skipValue(reader, elementType);
          cacheArrays[key] = null;
        }
      } else if (GGUF_CACHE_KEY.test(key)) {
        const floatValue = reader.float(type);
        if (floatValue !== null) {
          if (Object.hasOwn(cacheFloats, key)) cacheOverflow = true;
          if (Object.keys(cacheFloats).length < 16) cacheFloats[key] = floatValue; else cacheOverflow = true;
        } else {
          const value = reader.integer(type);
          if (value === null) skipValue(reader, type);
          if (Object.hasOwn(cacheValues, key)) cacheOverflow = true;
          if (Object.keys(cacheValues).length < 64) cacheValues[key] = value; else cacheOverflow = true;
        }
      } else {
        skipValue(reader, type);
      }
    }
    if (!Number.isInteger(alignment) || alignment <= 0 || alignment > 1_000_000) alignment = 32;
    const tensors: Array<{ name: string; offset: number }> = [];
    for (let index = 0; index < tensorCount; index += 1) {
      const name = readString(reader);
      const dimensions = reader.u32();
      if (dimensions > 8) throw new Error("The GGUF header has a tensor with too many dimensions.");
      for (let dimension = 0; dimension < dimensions; dimension += 1) reader.u64();
      reader.u32(); // tensor type
      const offset = reader.u64();
      tensors.push({ name, offset });
    }
    const headerEnd = reader.at;
    const dataStart = Math.ceil(headerEnd / alignment) * alignment;
    const sorted = [...tensors].sort((left, right) => left.offset - right.offset);
    const indexed: GgufTensorIndexEntry[] = sorted.map((tensor, index) => {
      const next = index + 1 < sorted.length ? sorted[index + 1] : undefined;
      const end = next ? next.offset : Math.max(0, fileSize - dataStart);
      return { name: tensor.name, offset: tensor.offset, bytes: Math.max(0, end - tensor.offset) };
    });
    const kvCache = cacheOverflow ? null : declaredGgufKvCache(architecture, cacheValues, cacheArrays, cacheFloats);
    return {
      complete: true,
      dataStart,
      tensors: indexed,
      ...(architecture !== undefined ? { architecture } : {}),
      ...(Object.keys(cacheValues).length ? { cacheMetadata: cacheValues } : {}),
      ...(Object.keys(cacheArrays).length ? { cacheArrays } : {}),
      ...(Object.keys(cacheFloats).length ? { cacheFloats } : {}),
      ...(kvCache !== undefined ? { kvCache } : {}),
    };
  } catch (error) {
    if (error instanceof IncompleteHeader) {
      // The parser stopped inside the header: ask for the rest of the file (bounded) next time.
      return { complete: false, dataStart: 0, tensors: [], neededBytes: Math.min(fileSize, Math.max(reader.at + 1, bytes.byteLength * 2)) };
    }
    throw error;
  }
}

export interface GgufExpertGeometry {
  kvCache?: GgufKvCacheGeometry | null;
  shards: number;
  denseBytes: number;
  routedExpertBytes: number;
  expertLayers: number;
  largestLayerExpertBytes: number;
}

/** Splits parsed tensors into dense and routed-expert bytes (the engine's classification). */
export function summarizeGgufExpertGeometry(shards: readonly GgufTensorIndex[]): GgufExpertGeometry {
  let denseBytes = 0;
  let routedExpertBytes = 0;
  const layers = new Map<number, number>();
  for (const shard of shards) {
    for (const tensor of shard.tensors) {
      const match = ROUTED_EXPERT.exec(tensor.name);
      if (!match) {
        denseBytes += tensor.bytes;
        continue;
      }
      routedExpertBytes += tensor.bytes;
      const layer = Number(match[1]);
      layers.set(layer, (layers.get(layer) ?? 0) + tensor.bytes);
    }
  }
  const caches = shards.flatMap(shard => shard.kvCache === undefined ? [] : [shard.kvCache]);
  const first = caches[0];
  const metadata = new Map<string, number | null>();
  const arrayMetadata = new Map<string, string>();
  const floatMetadata = new Map<string, number | null>();
  let conflicting = false;
  for (const shard of shards) {
    for (const [key, value] of Object.entries(shard.cacheMetadata ?? {})) {
      if (metadata.has(key) && metadata.get(key) !== value) conflicting = true;
      metadata.set(key, value);
    }
    for (const [key, value] of Object.entries(shard.cacheArrays ?? {})) {
      const encoded = JSON.stringify(value);
      if (arrayMetadata.has(key) && arrayMetadata.get(key) !== encoded) conflicting = true;
      arrayMetadata.set(key, encoded);
    }
    for (const [key, value] of Object.entries(shard.cacheFloats ?? {})) {
      if (floatMetadata.has(key) && !Object.is(floatMetadata.get(key), value)) conflicting = true;
      floatMetadata.set(key, value);
    }
  }
  const kvCache = caches.length === 0 ? undefined : !conflicting && first && isGgufKvCacheGeometry(first) && shards.every(shard => shard.complete && (shard.architecture === undefined || shard.architecture === first.architecture)) && caches.every(cache =>
    isGgufKvCacheGeometry(cache) && cache.architecture === first.architecture && cache.bytesPerToken === first.bytesPerToken && cache.contextTokens === first.contextTokens && cache.recurrentStateBytes === first.recurrentStateBytes && cache.slidingWindowBytesPerToken === first.slidingWindowBytesPerToken && cache.slidingWindowSize === first.slidingWindowSize) ? first : null;
  return {
    ...(kvCache !== undefined ? { kvCache } : {}),
    shards: shards.length,
    denseBytes,
    routedExpertBytes,
    expertLayers: layers.size,
    largestLayerExpertBytes: layers.size > 0 ? Math.max(...layers.values()) : 0,
  };
}
