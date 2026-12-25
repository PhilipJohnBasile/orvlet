// PNG pixels for element edits on image regions (specs/element-feedback.md, "Applying edits"):
// decodes 8-bit, non-interlaced grayscale, RGB, grayscale+alpha and RGBA PNGs, fills a rectangle
// and encodes the image again, keeping every chunk other than the image data. Node only (zlib).
import { deflateSync, inflateSync } from "node:zlib";

export class PngEditError extends Error {}

export interface PngImage {
  width: number;
  height: number;
  /** 0 grayscale, 2 RGB, 4 grayscale+alpha, 6 RGBA. */
  colorType: 0 | 2 | 4 | 6;
  /** Unfiltered pixel rows, `width * channels` bytes each. */
  pixels: Uint8Array;
  /** The chunks other than IHDR, IDAT and IEND, in order (copied unchanged when encoding). */
  otherChunks: Array<{ type: string; data: Uint8Array; beforeData: boolean }>;
  header: Uint8Array;
}

const SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
const MAX_PIXELS = 40_000_000;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array, seed = 0xffffffff): number {
  let crc = seed;
  for (let index = 0; index < data.length; index += 1) crc = CRC_TABLE[(crc ^ data[index]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function u32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function channelsOf(colorType: number): number {
  return CHANNELS[colorType] ?? 0;
}

export function decodePng(bytes: Uint8Array): PngImage {
  if (bytes.length < 33 || !SIGNATURE.every((value, index) => bytes[index] === value)) throw new PngEditError("The image is not a PNG file.");
  let offset = 8;
  let header: Uint8Array | null = null;
  const data: Uint8Array[] = [];
  const otherChunks: PngImage["otherChunks"] = [];
  while (offset + 12 <= bytes.length) {
    const length = u32(bytes, offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") header = body;
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    else otherChunks.push({ type, data: body, beforeData: data.length === 0 });
    offset += 12 + length;
  }
  if (!header || header.length !== 13) throw new PngEditError("The PNG has no valid header.");
  const width = u32(header, 0);
  const height = u32(header, 4);
  const bitDepth = header[8]!;
  const colorType = header[9]!;
  const interlace = header[12]!;
  const channels = channelsOf(colorType);
  if (bitDepth !== 8 || channels === 0 || interlace !== 0) {
    throw new PngEditError("Region edits support 8-bit, non-interlaced grayscale, RGB and RGBA PNG images.");
  }
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) throw new PngEditError("The PNG is empty or too large for a region edit.");
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(data.map((chunk) => Buffer.from(chunk))));
  if (raw.length < (stride + 1) * height) throw new PngEditError("The PNG image data is incomplete.");
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const source = y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x]!;
      const left = x >= channels ? pixels[row + x - channels]! : 0;
      const up = y > 0 ? pixels[row - stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[row - stride + x - channels]! : 0;
      const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : filter === 4 ? paeth(left, up, upLeft) : -1;
      if (predicted < 0) throw new PngEditError("The PNG uses an unknown row filter.");
      pixels[row + x] = (value + predicted) & 0xff;
    }
  }
  return { width, height, colorType: colorType as PngImage["colorType"], pixels, otherChunks, header };
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodePng(image: PngImage): Buffer {
  const stride = image.width * channelsOf(image.colorType);
  const raw = Buffer.alloc((stride + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(image.pixels.buffer, image.pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from(SIGNATURE),
    chunk("IHDR", image.header),
    ...image.otherChunks.filter((entry) => entry.beforeData).map((entry) => chunk(entry.type, entry.data)),
    chunk("IDAT", deflateSync(raw)),
    ...image.otherChunks.filter((entry) => !entry.beforeData).map((entry) => chunk(entry.type, entry.data)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

/** The pixel rectangle of a region given as fractions (at least one pixel, inside the image). */
export function regionPixels(width: number, height: number, region: { x: number; y: number; w: number; h: number }) {
  const left = Math.min(width - 1, Math.max(0, Math.floor(region.x * width)));
  const top = Math.min(height - 1, Math.max(0, Math.floor(region.y * height)));
  const right = Math.min(width, Math.max(left + 1, Math.ceil((region.x + region.w) * width)));
  const bottom = Math.min(height, Math.max(top + 1, Math.ceil((region.y + region.h) * height)));
  return { left, top, right, bottom };
}

/** `#rrggbb` or `#rrggbbaa` as RGBA bytes. */
export function parseFillColor(fill: string): [number, number, number, number] {
  const match = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/u.exec(fill.trim());
  if (!match) throw new PngEditError('The fill color must look like "#rrggbb" or "#rrggbbaa".');
  const value = match[1]!;
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
    match[2] ? Number.parseInt(match[2], 16) : 255,
  ];
}

/** Fills the rectangle with the color (gray images use the color's luminance). */
export function fillRegion(image: PngImage, rect: ReturnType<typeof regionPixels>, rgba: [number, number, number, number]): void {
  const channels = channelsOf(image.colorType);
  const gray = Math.round(0.299 * rgba[0] + 0.587 * rgba[1] + 0.114 * rgba[2]);
  const value =
    image.colorType === 6 ? rgba : image.colorType === 2 ? rgba.slice(0, 3) : image.colorType === 4 ? [gray, rgba[3]] : [gray];
  for (let y = rect.top; y < rect.bottom; y += 1) {
    for (let x = rect.left; x < rect.right; x += 1) {
      const at = (y * image.width + x) * channels;
      for (let channel = 0; channel < channels; channel += 1) image.pixels[at + channel] = value[channel]!;
    }
  }
}
