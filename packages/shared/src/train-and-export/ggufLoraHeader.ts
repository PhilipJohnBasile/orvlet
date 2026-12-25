/**
 * Pure binary GGUF header parser for standalone `.gguf` LoRA adapter inspection
 * (specs/train-and-export.md, "External adapter import"). Zero I/O, browser- and Node-safe.
 */

export interface ParsedGgufLoRAHeader {
  readonly ok: true;
  readonly version: number;
  readonly tensorCount: number;
  readonly metadataCount: number;
  readonly loraAlpha?: number;
  readonly rank?: number;
  readonly architecture?: string;
  readonly adapterType?: string;
  readonly generalType?: string;
  readonly suggestedName?: string;
  readonly suggestedBaseModel?: string;
  readonly warnings: readonly string[];
}

const MAX_GGUF_METADATA_COUNT = 100_000;
const MAX_GGUF_KEY_BYTES = 1024;
const MAX_GGUF_ARRAY_SCAN = 1_000_000;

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

const GGUF_FIXED_BYTES: Readonly<Record<number, number>> = {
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

const GGUF_WANTED_STRING_KEYS = new Set([
  "general.type",
  "general.architecture",
  "general.name",
  "general.base_model.0.name",
  "general.base_model.0.repo_url",
  "adapter.type",
]);

const GGUF_WANTED_NUMBER_KEYS = new Set([
  "adapter.lora.alpha",
  "adapter.lora.rank",
  "adapter.lora.r",
]);

function readU64LE(view: DataView, offset: number): number | undefined {
  if (offset + 8 > view.byteLength) return undefined;
  const value = view.getBigUint64(offset, true);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(value);
}

function readGgufValue(
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  type: number,
  captureString: boolean,
  decoder: TextDecoder,
): { readonly value?: number | string; readonly offset: number; readonly truncated?: boolean } | undefined {
  const fixed = GGUF_FIXED_BYTES[type];
  if (fixed !== undefined) {
    if (offset + fixed > view.byteLength) return { offset, truncated: true };
    switch (type) {
      case GgufValueType.Uint8:
        return { value: view.getUint8(offset), offset: offset + 1 };
      case GgufValueType.Int8:
        return { value: view.getInt8(offset), offset: offset + 1 };
      case GgufValueType.Uint16:
        return { value: view.getUint16(offset, true), offset: offset + 2 };
      case GgufValueType.Int16:
        return { value: view.getInt16(offset, true), offset: offset + 2 };
      case GgufValueType.Uint32:
        return { value: view.getUint32(offset, true), offset: offset + 4 };
      case GgufValueType.Int32:
        return { value: view.getInt32(offset, true), offset: offset + 4 };
      case GgufValueType.Float32:
        return { value: view.getFloat32(offset, true), offset: offset + 4 };
      case GgufValueType.Bool:
        return { value: view.getUint8(offset), offset: offset + 1 };
      case GgufValueType.Uint64: {
        const value = readU64LE(view, offset);
        return value === undefined ? undefined : { value, offset: offset + 8 };
      }
      case GgufValueType.Int64:
        return { value: Number(view.getBigInt64(offset, true)), offset: offset + 8 };
      case GgufValueType.Float64:
        return { value: view.getFloat64(offset, true), offset: offset + 8 };
      default:
        return undefined;
    }
  }
  if (type === GgufValueType.String) {
    const length = readU64LE(view, offset);
    if (length === undefined) return offset + 8 > view.byteLength ? { offset, truncated: true } : undefined;
    const start = offset + 8;
    if (start + length > view.byteLength) return { offset, truncated: true };
    const value = captureString && length <= 4096 ? decoder.decode(bytes.subarray(start, start + length)) : undefined;
    return { ...(value !== undefined ? { value } : {}), offset: start + length };
  }
  if (type === GgufValueType.Array) {
    if (offset + 12 > view.byteLength) return { offset, truncated: true };
    const elemType = view.getUint32(offset, true);
    const count = readU64LE(view, offset + 4);
    if (count === undefined) return undefined;
    let cursor = offset + 12;
    const elemFixed = GGUF_FIXED_BYTES[elemType];
    if (elemFixed !== undefined) {
      if (count > (view.byteLength - cursor) / elemFixed) return { offset, truncated: true };
      return { offset: cursor + count * elemFixed };
    }
    if (count > MAX_GGUF_ARRAY_SCAN) return { offset, truncated: true };
    for (let i = 0; i < count; i += 1) {
      const next = readGgufValue(view, bytes, cursor, elemType, false, decoder);
      if (!next) return undefined;
      if (next.truncated) return { offset, truncated: true };
      cursor = next.offset;
    }
    return { offset: cursor };
  }
  return undefined;
}

/**
 * Validates the GGUF magic header (`GGUF`), version, and bounded metadata KV entries of a standalone
 * `.gguf` LoRA adapter file. Pass `totalFileSize` when reading a bounded header prefix of a large file.
 */
export function parseGgufLoRAHeader(
  bytes: Uint8Array,
  totalFileSize = bytes.byteLength,
): ParsedGgufLoRAHeader | { readonly ok: false; readonly error: string } {
  if (bytes.byteLength < 24) {
    return { ok: false, error: "The file is too small to be a valid GGUF file (expected at least 24 bytes)." };
  }
  if (bytes[0] !== 0x47 || bytes[1] !== 0x47 || bytes[2] !== 0x55 || bytes[3] !== 0x46) {
    return { ok: false, error: "Not a valid GGUF file (missing GGUF magic header)." };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version < 1 || version > 3) {
    return { ok: false, error: `Unsupported GGUF format version ${version} (expected 1–3).` };
  }
  const tensorCount = readU64LE(view, 8);
  const metadataCount = readU64LE(view, 16);
  if (tensorCount === undefined || metadataCount === undefined || metadataCount > MAX_GGUF_METADATA_COUNT) {
    return { ok: false, error: "The GGUF header has an invalid or oversized tensor/metadata count." };
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const strings = new Map<string, string>();
  const numbers = new Map<string, number>();
  let offset = 24;
  const isPrefixRead = totalFileSize > bytes.byteLength;

  for (let i = 0; i < metadataCount; i += 1) {
    if (offset + 8 > bytes.byteLength) {
      if (isPrefixRead) break;
      return { ok: false, error: "The GGUF metadata header ended unexpectedly." };
    }
    const keyLength = readU64LE(view, offset);
    if (keyLength === undefined || keyLength === 0 || keyLength > MAX_GGUF_KEY_BYTES) {
      return { ok: false, error: "The GGUF header contains an invalid metadata key length." };
    }
    offset += 8;
    if (offset + keyLength + 4 > bytes.byteLength) {
      if (isPrefixRead) break;
      return { ok: false, error: "The GGUF metadata header is truncated." };
    }
    const key = decoder.decode(bytes.subarray(offset, offset + keyLength));
    offset += keyLength;
    const type = view.getUint32(offset, true);
    offset += 4;
    const parsed = readGgufValue(view, bytes, offset, type, GGUF_WANTED_STRING_KEYS.has(key), decoder);
    if (!parsed) {
      return { ok: false, error: `The GGUF header contains an unsupported value type (${type}) for "${key.slice(0, 64)}".` };
    }
    if (parsed.truncated) {
      if (isPrefixRead) break;
      return { ok: false, error: `The GGUF metadata value for "${key.slice(0, 64)}" is truncated.` };
    }
    offset = parsed.offset;
    if (typeof parsed.value === "string" && GGUF_WANTED_STRING_KEYS.has(key)) strings.set(key, parsed.value.trim());
    if (typeof parsed.value === "number" && Number.isFinite(parsed.value) && GGUF_WANTED_NUMBER_KEYS.has(key)) {
      numbers.set(key, parsed.value);
    }
  }

  const generalType = strings.get("general.type");
  if (generalType && generalType.toLowerCase() !== "adapter") {
    return { ok: false, error: `This GGUF file has general.type="${generalType}", not "adapter". Choose a GGUF LoRA file rather than a full model.` };
  }
  const adapterType = strings.get("adapter.type");
  if (adapterType && adapterType.toLowerCase() !== "lora") {
    return { ok: false, error: `Unsupported GGUF adapter type "${adapterType}". Only LoRA adapters are supported.` };
  }

  const rawAlpha = numbers.get("adapter.lora.alpha");
  const loraAlpha = rawAlpha !== undefined && rawAlpha > 0 && rawAlpha <= 65_536 ? Number(rawAlpha.toFixed(4)) : undefined;
  const rawRank = numbers.get("adapter.lora.rank") ?? numbers.get("adapter.lora.r");
  const rank = rawRank !== undefined && Number.isInteger(rawRank) && rawRank >= 1 && rawRank <= 4096 ? rawRank : undefined;
  const architecture = strings.get("general.architecture") || undefined;
  const suggestedName = strings.get("general.name") || undefined;
  const suggestedBaseModel = strings.get("general.base_model.0.name") || strings.get("general.base_model.0.repo_url") || undefined;

  return {
    ok: true,
    version,
    tensorCount,
    metadataCount,
    ...(loraAlpha !== undefined ? { loraAlpha } : {}),
    ...(rank !== undefined ? { rank } : {}),
    ...(architecture ? { architecture } : {}),
    ...(adapterType ? { adapterType } : {}),
    ...(generalType ? { generalType } : {}),
    ...(suggestedName ? { suggestedName } : {}),
    ...(suggestedBaseModel ? { suggestedBaseModel } : {}),
    warnings: [],
  };
}
