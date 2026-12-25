// First-party zero-dependency RGBA bitmap codec & macOS ImageIO/vImage bridge (specs/native-dependency-diet-and-license-reduction.md).
// Replaces jimp (-58 transitive npm packages): pure Node zlib RFC 2083 PNG + separable bicubic resampler + macOS ImageIO (sips) JPEG/GIF/BMP transcoding.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";

const execFileAsync = promisify(execFile);
const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = buildCrc32Table();

export interface BitmapImage {
  width: number;
  height: number;
  data: Uint8Array; // RGBA, 4 bytes per pixel
  mime: string;
}

function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function isPng(data: Uint8Array): boolean {
  if (data.byteLength < 24) return false;
  for (let i = 0; i < 8; i += 1) if (data[i] !== PNG_SIG[i]) return false;
  return true;
}

function sniffMime(data: Uint8Array): string {
  if (isPng(data)) return "image/png";
  if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.byteLength >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return "image/gif";
  if (data.byteLength >= 2 && data[0] === 0x42 && data[1] === 0x4d) return "image/bmp";
  if (
    data.byteLength >= 4 &&
    ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00) ||
      (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  return "application/octet-stream";
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilterScanlines(raw: Uint8Array, width: number, height: number, bpp: number, rowBytes: number): Uint8Array {
  const out = new Uint8Array(height * rowBytes);
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    if (src >= raw.length) throw new Error("Truncated PNG scanline data");
    const filter = raw[src++]!;
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const v = raw[src++] ?? 0;
      const a = x >= bpp ? out[rowStart + x - bpp]! : 0;
      const b = y > 0 ? out[prevStart + x]! : 0;
      const c = y > 0 && x >= bpp ? out[prevStart + x - bpp]! : 0;
      if (filter === 0) out[rowStart + x] = v;
      else if (filter === 1) out[rowStart + x] = (v + a) & 0xff;
      else if (filter === 2) out[rowStart + x] = (v + b) & 0xff;
      else if (filter === 3) out[rowStart + x] = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out[rowStart + x] = (v + paeth(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter ${filter}`);
    }
  }
  return out;
}

function unpackSamplesToRgba(
  scan: Uint8Array,
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  palette: Uint8Array | undefined,
  trns: Uint8Array | undefined,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
  const scaleMask = (1 << bitDepth) - 1;
  const readSample = (rowOff: number, idx: number): number => {
    if (bitDepth === 8) return scan[rowOff + idx]!;
    if (bitDepth === 16) return scan[rowOff + idx * 2]!;
    const bitPos = idx * bitDepth;
    const byte = scan[rowOff + (bitPos >> 3)]!;
    const shift = 8 - bitDepth - (bitPos & 7);
    return (byte >> shift) & scaleMask;
  };
  const scaleTo8 = (val: number): number => (bitDepth >= 8 ? val : Math.round((val * 255) / scaleMask));

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowBytes;
    for (let x = 0; x < width; x += 1) {
      const dst = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[dst] = readSample(rowOff, x * 4);
        rgba[dst + 1] = readSample(rowOff, x * 4 + 1);
        rgba[dst + 2] = readSample(rowOff, x * 4 + 2);
        rgba[dst + 3] = readSample(rowOff, x * 4 + 3);
      } else if (colorType === 2) {
        const r = readSample(rowOff, x * 3);
        const g = readSample(rowOff, x * 3 + 1);
        const b = readSample(rowOff, x * 3 + 2);
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = trns && trns.length >= 6 && r === trns[1] && g === trns[3] && b === trns[5] ? 0 : 255;
      } else if (colorType === 0) {
        const rawG = readSample(rowOff, x);
        const g = scaleTo8(rawG);
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = trns && trns.length >= 2 && rawG === trns[1] ? 0 : 255;
      } else if (colorType === 4) {
        const g = readSample(rowOff, x * 2);
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = readSample(rowOff, x * 2 + 1);
      } else if (colorType === 3 && palette) {
        const idx = readSample(rowOff, x);
        rgba[dst] = palette[idx * 3] ?? 0;
        rgba[dst + 1] = palette[idx * 3 + 1] ?? 0;
        rgba[dst + 2] = palette[idx * 3 + 2] ?? 0;
        rgba[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      }
    }
  }
  return rgba;
}

export function decodePngRgba(input: Uint8Array): BitmapImage {
  if (!isPng(input)) throw new Error("Not a valid PNG image");
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= input.byteLength) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      input[offset + 4]!,
      input[offset + 5]!,
      input[offset + 6]!,
      input[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > input.byteLength) break;
    const chunk = input.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = input[dataStart + 8]!;
      colorType = input[dataStart + 9]!;
      interlace = input[dataStart + 12]!;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      trns = chunk;
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error("Invalid or empty PNG IHDR/IDAT");
  }
  const compressed = Buffer.concat(idatChunks);
  const inflated = inflateSync(compressed);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));

  if (interlace === 0) {
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    const scan = unfilterScanlines(inflated, width, height, bpp, rowBytes);
    const rgba = unpackSamplesToRgba(scan, width, height, bitDepth, colorType, palette, trns);
    return { width, height, data: rgba, mime: "image/png" };
  }

  // Adam7 interlaced PNG support
  const passes = [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
  ] as const;
  const rgba = new Uint8Array(width * height * 4);
  let pos = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((width - x0) / dx);
    const ph = Math.ceil((height - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const rowBytes = Math.ceil((pw * channels * bitDepth) / 8);
    const passBytes = ph * (rowBytes + 1);
    const passScan = unfilterScanlines(inflated.subarray(pos, pos + passBytes), pw, ph, bpp, rowBytes);
    pos += passBytes;
    const passRgba = unpackSamplesToRgba(passScan, pw, ph, bitDepth, colorType, palette, trns);
    for (let py = 0; py < ph; py += 1) {
      for (let px = 0; px < pw; px += 1) {
        const s = (py * pw + px) * 4;
        const d = ((y0 + py * dy) * width + (x0 + px * dx)) * 4;
        rgba[d] = passRgba[s]!;
        rgba[d + 1] = passRgba[s + 1]!;
        rgba[d + 2] = passRgba[s + 2]!;
        rgba[d + 3] = passRgba[s + 3]!;
      }
    }
  }
  return { width, height, data: rgba, mime: "image/png" };
}

function pngChunk(type: string, payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  out.write(type, 4, 4, "ascii");
  out.set(payload, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + payload.length)), 8 + payload.length);
  return out;
}

export function encodePngRgba(width: number, height: number, rgba: Uint8Array, deflateLevel = 6): Buffer {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const filtered = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * stride;
    const dstRow = y * (stride + 1);
    filtered[dstRow] = 1; // Sub filter for strong compression + fast decode
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? rgba[srcRow + x - 4]! : 0;
      filtered[dstRow + 1 + x] = (rgba[srcRow + x]! - left) & 0xff;
    }
  }
  const idat = deflateSync(filtered, { level: deflateLevel });
  return Buffer.concat([
    Buffer.from(PNG_SIG),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function transcodeWithMacOsSips(
  input: Uint8Array,
  inExt: string,
  outFormat: "png" | "jpeg" | "gif" | "bmp" | "tiff",
  quality?: number,
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-img-"));
  const inPath = join(dir, `in.${inExt}`);
  const outPath = join(dir, `out.${outFormat}`);
  try {
    await writeFile(inPath, input);
    const args = ["-s", "format", outFormat];
    if (outFormat === "jpeg" && quality !== undefined) {
      args.push("-s", "formatOptions", String(Math.max(1, Math.min(100, Math.round(quality)))));
    }
    args.push(inPath, "--out", outPath);
    await execFileAsync("/usr/bin/sips", args, { timeout: 30_000 });
    return await readFile(outPath);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function decodeBitmap(input: Uint8Array): Promise<BitmapImage> {
  const mime = sniffMime(input);
  if (mime === "image/png") return decodePngRgba(input);
  if (process.platform === "darwin" && mime !== "application/octet-stream") {
    const ext = mime === "image/jpeg" ? "jpg" : mime === "image/gif" ? "gif" : mime === "image/bmp" ? "bmp" : "tiff";
    const pngBytes = await transcodeWithMacOsSips(input, ext, "png");
    const decoded = decodePngRgba(pngBytes);
    return { ...decoded, mime };
  }
  throw new Error(`Unsupported or corrupt image data (${mime})`);
}

export async function encodeBitmap(
  image: BitmapImage,
  mediaType: string,
  options: { quality?: number; deflateLevel?: number } = {},
): Promise<Buffer> {
  const png = encodePngRgba(image.width, image.height, image.data, options.deflateLevel ?? 6);
  const lower = mediaType.toLowerCase();
  if (lower === "image/png") return png;
  if (process.platform === "darwin") {
    const fmt =
      lower === "image/jpeg" || lower === "image/jpg"
        ? "jpeg"
        : lower === "image/gif"
          ? "gif"
          : lower === "image/bmp"
            ? "bmp"
            : lower === "image/tiff"
              ? "tiff"
              : "png";
    if (fmt === "png") return png;
    return transcodeWithMacOsSips(png, "png", fmt, options.quality);
  }
  return png;
}

function cubicWeight(t: number): number {
  const a = Math.abs(t);
  if (a <= 1) return 1.5 * a * a * a - 2.5 * a * a + 1;
  if (a < 2) return -0.5 * a * a * a + 2.5 * a * a - 4 * a + 2;
  return 0;
}

export function resizeBitmapBicubic(image: BitmapImage, targetWidth: number, targetHeight: number): BitmapImage {
  const w = Math.max(1, Math.round(targetWidth));
  const h = Math.max(1, Math.round(targetHeight));
  if (w === image.width && h === image.height) {
    return { width: w, height: h, data: new Uint8Array(image.data), mime: image.mime };
  }
  const src = image.data;
  const sw = image.width;
  const sh = image.height;
  // Pass 1: horizontal bicubic resample into Float32 buffer
  const horiz = new Float32Array(w * sh * 4);
  const scaleX = sw / w;
  for (let x = 0; x < w; x += 1) {
    const cx = (x + 0.5) * scaleX - 0.5;
    const x0 = Math.floor(cx);
    const weights = [cubicWeight(cx - (x0 - 1)), cubicWeight(cx - x0), cubicWeight(cx - (x0 + 1)), cubicWeight(cx - (x0 + 2))];
    const wSum = weights[0]! + weights[1]! + weights[2]! + weights[3]! || 1;
    const xs = [x0 - 1, x0, x0 + 1, x0 + 2].map((v) => Math.max(0, Math.min(sw - 1, v)));
    for (let y = 0; y < sh; y += 1) {
      const dst = (y * w + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        let acc = 0;
        for (let k = 0; k < 4; k += 1) acc += src[(y * sw + xs[k]!) * 4 + c]! * weights[k]!;
        horiz[dst + c] = acc / wSum;
      }
    }
  }
  // Pass 2: vertical bicubic resample into RGBA Uint8Array
  const out = new Uint8Array(w * h * 4);
  const scaleY = sh / h;
  for (let y = 0; y < h; y += 1) {
    const cy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.floor(cy);
    const weights = [cubicWeight(cy - (y0 - 1)), cubicWeight(cy - y0), cubicWeight(cy - (y0 + 1)), cubicWeight(cy - (y0 + 2))];
    const wSum = weights[0]! + weights[1]! + weights[2]! + weights[3]! || 1;
    const ys = [y0 - 1, y0, y0 + 1, y0 + 2].map((v) => Math.max(0, Math.min(sh - 1, v)));
    for (let x = 0; x < w; x += 1) {
      const dst = (y * w + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        let acc = 0;
        for (let k = 0; k < 4; k += 1) acc += horiz[(ys[k]! * w + x) * 4 + c]! * weights[k]!;
        out[dst + c] = Math.max(0, Math.min(255, Math.round(acc / wSum)));
      }
    }
  }
  return { width: w, height: h, data: out, mime: image.mime };
}

export function scaleToFitBitmap(image: BitmapImage, maxEdge: number): BitmapImage {
  const longest = Math.max(image.width, image.height);
  if (longest <= maxEdge) return { width: image.width, height: image.height, data: new Uint8Array(image.data), mime: image.mime };
  const ratio = maxEdge / longest;
  return resizeBitmapBicubic(image, Math.max(1, Math.round(image.width * ratio)), Math.max(1, Math.round(image.height * ratio)));
}
