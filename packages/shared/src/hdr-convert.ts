// SDR (8-bit sRGB PNG) to HDR (16-bit BT.2020 PQ PNG with a cICP chunk), row 2691, specs/hdr-image-conversion.md.
import { deflateSync } from "node:zlib";
import { channelsOf, crc32, decodePng, PngEditError } from "./element-edit-png.js";

export const SDR_REFERENCE_WHITE_NITS = 203;
export const DEFAULT_HDR_PEAK_NITS = 1000;
const KNEE = 0.75;

const M1 = 2610 / 16384;
const M2 = (2523 / 4096) * 128;
const C1 = 3424 / 4096;
const C2 = (2413 / 4096) * 32;
const C3 = (2392 / 4096) * 32;

/** SMPTE ST 2084 inverse EOTF: absolute nits to a 0..1 signal. */
export function pqEncode(nits: number): number {
  const y = Math.min(Math.max(nits, 0) / 10000, 1);
  const p = Math.pow(y, M1);
  return Math.pow((C1 + C2 * p) / (1 + C3 * p), M2);
}

export function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

/** Linear SDR (1 = reference white) to linear HDR relative to reference white, expanding only highlights. */
export function expandHighlights(linear: number, peakNits: number): number {
  if (linear <= KNEE) return linear;
  const headroom = peakNits / SDR_REFERENCE_WHITE_NITS - 1; // extra range above white
  const t = (linear - KNEE) / (1 - KNEE); // 0..1 across the SDR highlight band
  return KNEE + (1 - KNEE) * t + headroom * t * t * t;
}

export interface HdrOptions {
  peakNits?: number;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function convertSdrPngToHdr(bytes: Uint8Array, options: HdrOptions = {}): Buffer {
  const peak = options.peakNits ?? DEFAULT_HDR_PEAK_NITS;
  if (!(peak >= SDR_REFERENCE_WHITE_NITS && peak <= 4000)) throw new PngEditError("The HDR peak must be from 203 to 4000 nits.");
  const image = decodePng(bytes);
  const channels = channelsOf(image.colorType);
  const hasAlpha = image.colorType === 4 || image.colorType === 6;
  const colorChannels = image.colorType === 0 || image.colorType === 4 ? 1 : 3;
  const outChannels = hasAlpha ? 4 : 3;
  const stride = image.width * outChannels * 2;
  const raw = Buffer.alloc((stride + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    const row = y * (stride + 1) + 1;
    for (let x = 0; x < image.width; x += 1) {
      const source = (y * image.width + x) * channels;
      const lin = [0, 1, 2].map((c) => expandHighlights(srgbToLinear(image.pixels[source + (colorChannels === 1 ? 0 : c)]! / 255), peak));
      const [r, g, b] = lin as [number, number, number];
      // BT.709 to BT.2020 primaries (linear light).
      const out = [
        0.6274 * r + 0.3293 * g + 0.0433 * b,
        0.0691 * r + 0.9195 * g + 0.0114 * b,
        0.0164 * r + 0.088 * g + 0.8956 * b,
      ];
      for (let c = 0; c < 3; c += 1) raw.writeUInt16BE(Math.round(pqEncode(out[c]! * SDR_REFERENCE_WHITE_NITS) * 65535), row + (x * outChannels + c) * 2);
      if (hasAlpha) raw.writeUInt16BE(image.pixels[source + channels - 1]! * 257, row + (x * outChannels + 3) * 2);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 16;
  header[9] = hasAlpha ? 6 : 2;
  const cicp = Buffer.from([9, 16, 0, 1]); // BT.2020 primaries, PQ transfer, identity matrix, full range
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("cICP", cicp),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}
