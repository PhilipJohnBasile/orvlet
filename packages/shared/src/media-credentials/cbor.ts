/**
 * Minimal, bounded CBOR (RFC 8949) reader and the small encoder COSE needs for C2PA Content
 * Credentials (specs/media-content-credentials.md). Maps decode to `Map` so integer keys (COSE
 * headers) survive. Inputs come from untrusted files, so depth, item counts and lengths are bounded.
 */

export class CborTag {
  constructor(
    readonly tag: number,
    readonly value: CborValue,
  ) {}
}

export type CborValue =
  | number
  | bigint
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | CborValue[]
  | Map<CborValue, CborValue>
  | CborTag;

const MAX_DEPTH = 64;
const MAX_ITEMS = 1_000_000;

export class CborError extends Error {}

/** Decodes exactly one CBOR item that must span the whole input. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const reader = new Reader(bytes);
  const value = reader.item(0);
  if (reader.offset !== bytes.length) throw new CborError("Trailing bytes after CBOR item.");
  return value;
}

class Reader {
  offset = 0;
  private items = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private need(count: number): void {
    if (count < 0 || this.offset + count > this.bytes.length) throw new CborError("Truncated CBOR data.");
  }

  private argument(info: number): number | bigint {
    if (info < 24) return info;
    if (info === 24) {
      this.need(1);
      return this.bytes[this.offset++]!;
    }
    if (info === 25) {
      this.need(2);
      const value = this.view.getUint16(this.offset);
      this.offset += 2;
      return value;
    }
    if (info === 26) {
      this.need(4);
      const value = this.view.getUint32(this.offset);
      this.offset += 4;
      return value;
    }
    if (info === 27) {
      this.need(8);
      const value = this.view.getBigUint64(this.offset);
      this.offset += 8;
      return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
    }
    throw new CborError(`Unsupported CBOR additional information ${info}.`);
  }

  private length(info: number): number {
    const value = this.argument(info);
    if (typeof value === "bigint" || value > this.bytes.length) throw new CborError("CBOR length is too large.");
    return value;
  }

  item(depth: number): CborValue {
    if (depth > MAX_DEPTH) throw new CborError("CBOR nesting is too deep.");
    if (++this.items > MAX_ITEMS) throw new CborError("CBOR has too many items.");
    this.need(1);
    const initial = this.bytes[this.offset++]!;
    const major = initial >> 5;
    const info = initial & 0x1f;
    switch (major) {
      case 0:
        return this.argument(info);
      case 1: {
        const value = this.argument(info);
        return typeof value === "bigint" ? -1n - value : -1 - value;
      }
      case 2:
        return info === 31 ? this.indefiniteBytes(2) : this.take(this.length(info));
      case 3: {
        const raw = info === 31 ? this.indefiniteBytes(3) : this.take(this.length(info));
        return new TextDecoder("utf-8", { fatal: true }).decode(raw);
      }
      case 4: {
        const out: CborValue[] = [];
        if (info === 31) {
          while (!this.breakNext()) out.push(this.item(depth + 1));
          return out;
        }
        const count = this.length(info);
        for (let index = 0; index < count; index += 1) out.push(this.item(depth + 1));
        return out;
      }
      case 5: {
        const out = new Map<CborValue, CborValue>();
        if (info === 31) {
          while (!this.breakNext()) out.set(this.item(depth + 1), this.item(depth + 1));
          return out;
        }
        const count = this.length(info);
        for (let index = 0; index < count; index += 1) out.set(this.item(depth + 1), this.item(depth + 1));
        return out;
      }
      case 6: {
        const tag = this.argument(info);
        return new CborTag(Number(tag), this.item(depth + 1));
      }
      default:
        return this.simple(info);
    }
  }

  private simple(info: number): CborValue {
    if (info === 20) return false;
    if (info === 21) return true;
    if (info === 22) return null;
    if (info === 23) return undefined;
    if (info === 24) {
      this.need(1);
      this.offset += 1;
      return undefined;
    }
    if (info === 25) {
      this.need(2);
      const half = this.view.getUint16(this.offset);
      this.offset += 2;
      return decodeHalf(half);
    }
    if (info === 26) {
      this.need(4);
      const value = this.view.getFloat32(this.offset);
      this.offset += 4;
      return value;
    }
    if (info === 27) {
      this.need(8);
      const value = this.view.getFloat64(this.offset);
      this.offset += 8;
      return value;
    }
    if (info < 20) return undefined;
    throw new CborError(`Unsupported CBOR simple value ${info}.`);
  }

  private breakNext(): boolean {
    this.need(1);
    if (this.bytes[this.offset] === 0xff) {
      this.offset += 1;
      return true;
    }
    return false;
  }

  private take(count: number): Uint8Array {
    this.need(count);
    const out = this.bytes.slice(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }

  private indefiniteBytes(major: number): Uint8Array {
    const parts: Uint8Array[] = [];
    while (!this.breakNext()) {
      this.need(1);
      const initial = this.bytes[this.offset++]!;
      if (initial >> 5 !== major || (initial & 0x1f) === 31) throw new CborError("Invalid indefinite-length chunk.");
      parts.push(this.take(this.length(initial & 0x1f)));
    }
    return concatBytes(parts);
  }
}

function decodeHalf(half: number): number {
  const exponent = (half >> 10) & 0x1f;
  const fraction = half & 0x3ff;
  const sign = half & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function head(major: number, length: number): Uint8Array {
  if (length < 24) return Uint8Array.of((major << 5) | length);
  if (length < 0x100) return Uint8Array.of((major << 5) | 24, length);
  if (length < 0x10000) return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff);
  return Uint8Array.of((major << 5) | 26, (length >>> 24) & 0xff, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff);
}

/** Encodes the COSE Sig_structure items used here: arrays, text strings and byte strings. */
export function encodeCborSimple(value: string | Uint8Array | readonly (string | Uint8Array)[]): Uint8Array {
  if (typeof value === "string") {
    const text = new TextEncoder().encode(value);
    return concatBytes([head(3, text.length), text]);
  }
  if (value instanceof Uint8Array) return concatBytes([head(2, value.length), value]);
  return concatBytes([head(4, value.length), ...value.map((item) => encodeCborSimple(item))]);
}

/** Reads a field from a decoded CBOR map by text or integer key. */
export function cborField(value: CborValue, key: string | number): CborValue {
  return value instanceof Map ? value.get(key) : undefined;
}

export function cborText(value: CborValue): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function cborBytes(value: CborValue): Uint8Array | undefined {
  return value instanceof Uint8Array ? value : undefined;
}

export function cborNumber(value: CborValue): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function cborArray(value: CborValue): CborValue[] {
  return Array.isArray(value) ? value : [];
}
