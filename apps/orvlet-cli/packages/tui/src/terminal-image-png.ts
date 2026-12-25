// specs/tui.md, "Inline image previews": a small bounded PNG decoder and downscaler (no dependencies).
import { inflateSync } from "node:zlib";

export type RgbaImage = { width: number; height: number; rgba: Uint8Array };

export const PREVIEW_MAX_INPUT_BYTES = 5 * 1024 * 1024;
export const PREVIEW_MAX_DIMENSION = 4096;
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function dataUrlBytes(dataUrl: string): Buffer | undefined {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl);
  if (!match || match[1]!.length > Math.ceil(PREVIEW_MAX_INPUT_BYTES * 4 / 3) + 4) return undefined;
  return Buffer.from(match[1]!, "base64");
}

/** Decodes an 8-bit, non-interlaced PNG; undefined for anything else or anything corrupt. */
export function decodePng(bytes: Uint8Array): RgbaImage | undefined {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length > PREVIEW_MAX_INPUT_BYTES || data.length < 8 || !data.subarray(0, 8).equals(SIGNATURE)) return undefined;
  let width = 0, height = 0, colorType = -1;
  let palette: Buffer | undefined, trns: Buffer | undefined;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= data.length;) {
    const length = data.readUInt32BE(at);
    const type = data.toString("latin1", at + 4, at + 8);
    const body = data.subarray(at + 8, at + 8 + length);
    if (body.length !== length) return undefined;
    if (type === "IHDR") {
      if (length !== 13 || body[8] !== 8 || body[12] !== 0 || body[10] !== 0 || body[11] !== 0) return undefined;
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); colorType = body[9]!;
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") trns = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  const channels = CHANNELS[colorType];
  if (!channels || width < 1 || height < 1 || width > PREVIEW_MAX_DIMENSION || height > PREVIEW_MAX_DIMENSION) return undefined;
  if (colorType === 3 && !palette) return undefined;
  const stride = width * channels;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height }); } catch { return undefined; }
  if (raw.length !== (stride + 1) * height) return undefined;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const cur = raw[y * (stride + 1) + 1 + x]!;
      const left = x >= channels ? pixels[y * stride + x - channels]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels]! : 0;
      let value: number;
      if (filter === 0) value = cur;
      else if (filter === 1) value = cur + left;
      else if (filter === 2) value = cur + up;
      else if (filter === 3) value = cur + ((left + up) >> 1);
      else if (filter === 4) {
        const p = left + up - upLeft, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        value = cur + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      } else return undefined;
      pixels[y * stride + x] = value & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels, d = i * 4;
    if (colorType === 6) { rgba.set(pixels.subarray(s, s + 4), d); continue; }
    if (colorType === 2) { rgba.set(pixels.subarray(s, s + 3), d); rgba[d + 3] = 255; continue; }
    if (colorType === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = pixels[s]!; rgba[d + 3] = 255; continue; }
    if (colorType === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = pixels[s]!; rgba[d + 3] = pixels[s + 1]!; continue; }
    const index = pixels[s]!;
    if (index * 3 + 2 >= palette!.length) return undefined;
    rgba.set(palette!.subarray(index * 3, index * 3 + 3), d);
    rgba[d + 3] = trns && index < trns.length ? trns[index]! : 255;
  }
  return { width, height, rgba };
}

/** Box-average downscale to at most the given size; never upscales. */
export function downscale(image: RgbaImage, maxWidth: number, maxHeight: number): RgbaImage {
  const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height);
  if (scale === 1) return image;
  const width = Math.max(1, Math.floor(image.width * scale)), height = Math.max(1, Math.floor(image.height * scale));
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * image.height / height), y1 = Math.max(y0 + 1, Math.floor((y + 1) * image.height / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * image.width / width), x1 = Math.max(x0 + 1, Math.floor((x + 1) * image.width / width));
      const sum = [0, 0, 0, 0];
      let count = 0;
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
        const at = (sy * image.width + sx) * 4;
        for (let c = 0; c < 4; c++) sum[c]! += image.rgba[at + c]!;
        count++;
      }
      for (let c = 0; c < 4; c++) out[(y * width + x) * 4 + c] = Math.round(sum[c]! / count);
    }
  }
  return { width, height, rgba: out };
}
