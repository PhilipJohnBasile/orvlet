// Pure per-frame HDR conversion and an OpenEXR scanline writer for streamed video export (row 2642,
// specs/hdr-video-export-row2642.md). No I/O: the caller feeds one frame at a time.
import { expandHighlights, srgbToLinear, DEFAULT_HDR_PEAK_NITS } from "./hdr-convert.js";

export const EXR_WHITE_LUMINANCE = 203;
/** Scene-linear value whose HLG signal is 0.75 (reference white). */
const HLG_REFERENCE_E = 0.2646;
const HLG_A = 0.17883277;
const HLG_B = 0.28466892;
const HLG_C = 0.55991073;

const SRGB_LUT = new Float32Array(256).map((_, i) => srgbToLinear(i / 255));

/** BT.709 linear to BT.2020 linear. */
function toBt2020(r: number, g: number, b: number): [number, number, number] {
  return [0.6274039 * r + 0.3292830 * g + 0.0433131 * b, 0.0690973 * r + 0.9195404 * g + 0.0113623 * b, 0.0163914 * r + 0.0880133 * g + 0.8955953 * b];
}

/** Linear (1 = SDR white) BT.2020 triple for an 8-bit sRGB pixel, highlights expanded to the peak. */
export function sdrPixelToLinearHdr(r8: number, g8: number, b8: number, peakNits: number): [number, number, number] {
  const e = (v: number) => expandHighlights(SRGB_LUT[v] as number, peakNits);
  return toBt2020(e(r8), e(g8), e(b8));
}

export function hlgOetf(sceneLinear: number): number {
  const e = Math.min(Math.max(sceneLinear, 0), 1);
  return e <= 1 / 12 ? Math.sqrt(3 * e) : HLG_A * Math.log(12 * e - HLG_B) + HLG_C;
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** IEEE half-float bits for a finite number (round to nearest, overflow to the largest finite half). */
export function toHalf(value: number): number {
  f32[0] = value;
  const x = u32[0] as number;
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = x & 0x7fffff;
  if (exp >= 31) return sign | 0x7bff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    const m = (mant | 0x800000) >>> (1 - exp);
    return sign | ((m + 0x1000) >>> 13);
  }
  const h = sign | (exp << 10) | (mant >>> 13);
  return mant & 0x1000 ? h + 1 : h;
}

export function frameBytesRgb24(width: number, height: number): number {
  return width * height * 3;
}

/** Converts one rgb24 frame to an uncompressed scanline EXR (HALF B,G,R, linear BT.2020, white 203 nits). */
export function encodeExrFrame(rgb24: Uint8Array, width: number, height: number, peakNits = DEFAULT_HDR_PEAK_NITS): Buffer {
  const attr = (name: string, type: string, data: Buffer) => Buffer.concat([Buffer.from(`${name}\0${type}\0`), int32(data.length), data]);
  const int32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeInt32LE(n);
    return b;
  };
  const floats = (...v: number[]) => {
    const b = Buffer.alloc(4 * v.length);
    v.forEach((x, i) => b.writeFloatLE(x, i * 4));
    return b;
  };
  const chan = (name: string) => Buffer.concat([Buffer.from(`${name}\0`), int32(1), int32(0), int32(1), int32(1)]);
  const channels = Buffer.concat([chan("B"), chan("G"), chan("R"), Buffer.from([0])]);
  const box = Buffer.concat([int32(0), int32(0), int32(width - 1), int32(height - 1)]);
  const header = Buffer.concat([
    Buffer.from([0x76, 0x2f, 0x31, 0x01, 2, 0, 0, 0]),
    attr("channels", "chlist", channels),
    attr("chromaticities", "chromaticities", floats(0.708, 0.292, 0.17, 0.797, 0.131, 0.046, 0.3127, 0.329)),
    attr("compression", "compression", Buffer.from([0])),
    attr("dataWindow", "box2i", box),
    attr("displayWindow", "box2i", box),
    attr("lineOrder", "lineOrder", Buffer.from([0])),
    attr("pixelAspectRatio", "float", floats(1)),
    attr("screenWindowCenter", "v2f", floats(0, 0)),
    attr("screenWindowWidth", "float", floats(1)),
    attr("whiteLuminance", "float", floats(EXR_WHITE_LUMINANCE)),
    Buffer.from([0]),
  ]);
  const lineData = width * 3 * 2;
  const blockSize = 8 + lineData;
  const tableBytes = height * 8;
  const out = Buffer.alloc(header.length + tableBytes + height * blockSize);
  header.copy(out, 0);
  let pos = header.length + tableBytes;
  for (let y = 0; y < height; y += 1) {
    out.writeBigUInt64LE(BigInt(pos), header.length + y * 8);
    out.writeInt32LE(y, pos);
    out.writeInt32LE(lineData, pos + 4);
    const base = pos + 8;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const [r, g, b] = sdrPixelToLinearHdr(rgb24[i] as number, rgb24[i + 1] as number, rgb24[i + 2] as number, peakNits);
      out.writeUInt16LE(toHalf(b), base + x * 2);
      out.writeUInt16LE(toHalf(g), base + width * 2 + x * 2);
      out.writeUInt16LE(toHalf(r), base + width * 4 + x * 2);
    }
    pos += blockSize;
  }
  return out;
}

/** Converts one rgb24 frame to HLG-encoded rgb48le (BT.2020), ready for a 10-bit HEVC encoder. */
export function encodeHlgFrame(rgb24: Uint8Array, width: number, height: number, peakNits = DEFAULT_HDR_PEAK_NITS, out?: Buffer): Buffer {
  const target = out ?? Buffer.alloc(width * height * 6);
  for (let p = 0; p < width * height; p += 1) {
    const [r, g, b] = sdrPixelToLinearHdr(rgb24[p * 3] as number, rgb24[p * 3 + 1] as number, rgb24[p * 3 + 2] as number, peakNits);
    target.writeUInt16LE(Math.round(hlgOetf(r * HLG_REFERENCE_E) * 65535), p * 6);
    target.writeUInt16LE(Math.round(hlgOetf(g * HLG_REFERENCE_E) * 65535), p * 6 + 2);
    target.writeUInt16LE(Math.round(hlgOetf(b * HLG_REFERENCE_E) * 65535), p * 6 + 4);
  }
  return target;
}
