// The PMTiles v3 format, read by Orvlet's own code from the public specification
// (specs/places-basemap.md, "Tile reader"): Hilbert tile ids, varint directories and the header.
// Pure; no I/O.

export type MapTileType = "png" | "jpeg" | "webp" | "mvt";

export class MapTileError extends Error {}

export const PMTILES_HEADER_BYTES = 127;
export const PMTILES_TILE_TYPES: Record<number, MapTileType> = { 1: "mvt", 2: "png", 3: "jpeg", 4: "webp" };

// ---------- Hilbert tile ids (PMTiles v3) ----------

/** The PMTiles v3 tile id of z/x/y: tiles of all lower zooms, then the position on the Hilbert curve. */
export function pmtilesTileId(z: number, x: number, y: number): number {
  let id = (4 ** z - 1) / 3;
  const n = 2 ** z;
  let px = x;
  let py = y;
  for (let s = n / 2; s >= 1; s /= 2) {
    const rx = (px & s) > 0 ? 1 : 0;
    const ry = (py & s) > 0 ? 1 : 0;
    id += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        px = n - 1 - px;
        py = n - 1 - py;
      }
      const swap = px;
      px = py;
      py = swap;
    }
  }
  return id;
}

// ---------- Varints and directories ----------

export interface PmtilesEntry {
  tileId: number;
  offset: number;
  length: number;
  runLength: number;
}

class Reader {
  position = 0;
  constructor(private readonly bytes: Uint8Array) {}
  varint(): number {
    let value = 0;
    let factor = 1;
    for (let shift = 0; shift < 64; shift += 7) {
      if (this.position >= this.bytes.length) throw new MapTileError("The tile pack directory is truncated.");
      const byte = this.bytes[this.position++]!;
      value += (byte & 0x7f) * factor;
      if (value > Number.MAX_SAFE_INTEGER) throw new MapTileError("The tile pack directory has an oversized number.");
      if (byte < 0x80) return value;
      factor *= 128;
    }
    throw new MapTileError("The tile pack directory has an invalid number.");
  }
}

export function decodePmtilesDirectory(bytes: Uint8Array): PmtilesEntry[] {
  const reader = new Reader(bytes);
  const count = reader.varint();
  if (count > bytes.length) throw new MapTileError("The tile pack directory is malformed.");
  const entries: PmtilesEntry[] = [];
  let last = 0;
  for (let index = 0; index < count; index++) {
    last += reader.varint();
    entries.push({ tileId: last, offset: 0, length: 0, runLength: 0 });
  }
  for (const entry of entries) entry.runLength = reader.varint();
  for (const entry of entries) entry.length = reader.varint();
  for (let index = 0; index < count; index++) {
    const value = reader.varint();
    const entry = entries[index]!;
    if (value === 0 && index > 0) {
      const previous = entries[index - 1]!;
      entry.offset = previous.offset + previous.length;
    } else {
      entry.offset = value - 1;
    }
  }
  return entries;
}

/** Writes a directory in the same encoding; used by tests and fixtures to build packs. */
export function encodePmtilesDirectory(entries: readonly PmtilesEntry[]): Uint8Array {
  const out: number[] = [];
  const varint = (value: number) => {
    let rest = value;
    while (rest >= 0x80) {
      out.push((rest % 128) | 0x80);
      rest = Math.floor(rest / 128);
    }
    out.push(rest);
  };
  varint(entries.length);
  let last = 0;
  for (const entry of entries) {
    varint(entry.tileId - last);
    last = entry.tileId;
  }
  for (const entry of entries) varint(entry.runLength);
  for (const entry of entries) varint(entry.length);
  entries.forEach((entry, index) => {
    const previous = entries[index - 1];
    varint(previous && entry.offset === previous.offset + previous.length ? 0 : entry.offset + 1);
  });
  return Uint8Array.from(out);
}

/** The entry that holds `tileId`: the last entry at or before it, a leaf pointer or a run covering it. */
export function findPmtilesEntry(entries: readonly PmtilesEntry[], tileId: number): PmtilesEntry | null {
  let low = 0;
  let high = entries.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = entries[middle]!.tileId;
    if (candidate === tileId) return entries[middle]!;
    if (candidate < tileId) low = middle + 1;
    else high = middle - 1;
  }
  if (high < 0) return null;
  const entry = entries[high]!;
  if (entry.runLength === 0) return entry;
  return tileId - entry.tileId < entry.runLength ? entry : null;
}

// ---------- Packs ----------

export interface PmtilesHeader {
  rootOffset: number;
  rootLength: number;
  metadataOffset: number;
  metadataLength: number;
  leafOffset: number;
  leafLength: number;
  dataOffset: number;
  dataLength: number;
  internalCompression: number;
  tileCompression: number;
  tileType: number;
  minZoom: number;
  maxZoom: number;
  bounds: [number, number, number, number];
}


function u64(view: DataView, offset: number): number {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new MapTileError("The tile pack header has an oversized offset.");
  return Number(value);
}

export function parsePmtilesHeader(bytes: Uint8Array): PmtilesHeader {
  if (bytes.length < PMTILES_HEADER_BYTES || Buffer.from(bytes.subarray(0, 7)).toString("latin1") !== "PMTiles")
    throw new MapTileError("The file is not a PMTiles pack.");
  if (bytes[7] !== 3) throw new MapTileError("Only PMTiles version 3 packs are supported.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const degrees = (offset: number) => view.getInt32(offset, true) / 10_000_000;
  return {
    rootOffset: u64(view, 8),
    rootLength: u64(view, 16),
    metadataOffset: u64(view, 24),
    metadataLength: u64(view, 32),
    leafOffset: u64(view, 40),
    leafLength: u64(view, 48),
    dataOffset: u64(view, 56),
    dataLength: u64(view, 64),
    internalCompression: bytes[97]!,
    tileCompression: bytes[98]!,
    tileType: bytes[99]!,
    minZoom: bytes[100]!,
    maxZoom: bytes[101]!,
    bounds: [degrees(102), degrees(106), degrees(110), degrees(114)],
  };
}
