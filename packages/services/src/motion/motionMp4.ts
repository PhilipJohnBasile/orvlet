// Bounded in-process H.264 Baseline intra encoder (every picture is an IDR of I_PCM macroblocks)
// and ISO BMFF MP4 muxer (specs/editable-motion.md, "MP4 export"). Lossless and large by design;
// it is not a hardware encoder.
import type { Canvas } from "./motionRaster.js";

class BitWriter {
  private bytes: number[] = [];
  private current = 0;
  private used = 0;
  bit(value: number): void {
    this.current = (this.current << 1) | (value & 1);
    this.used += 1;
    if (this.used === 8) {
      this.bytes.push(this.current);
      this.current = 0;
      this.used = 0;
    }
  }
  bits(value: number, count: number): void {
    for (let index = count - 1; index >= 0; index -= 1) this.bit((value >>> index) & 1);
  }
  ue(value: number): void {
    const code = value + 1;
    const length = 32 - Math.clz32(code);
    this.bits(0, length - 1);
    this.bits(code, length);
  }
  se(value: number): void {
    this.ue(value <= 0 ? -2 * value : 2 * value - 1);
  }
  align(): void {
    while (this.used !== 0) this.bit(0);
  }
  pushBytes(data: Uint8Array): void {
    if (this.used !== 0) throw new Error("PCM samples must be byte aligned.");
    for (const byte of data) this.bytes.push(byte);
  }
  trailing(): void {
    this.bit(1);
    this.align();
  }
  result(): Buffer {
    if (this.used !== 0) throw new Error("Unaligned bitstream.");
    return Buffer.from(this.bytes);
  }
}

/** RBSP to EBSP: insert 0x03 after two zero bytes when the next byte is 0..3. */
function escapeRbsp(rbsp: Buffer): Buffer {
  const out: number[] = [];
  let zeros = 0;
  for (const byte of rbsp) {
    if (zeros >= 2 && byte <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

function nal(refIdc: number, type: number, rbsp: Buffer): Buffer {
  return Buffer.concat([Buffer.from([(refIdc << 5) | type]), escapeRbsp(rbsp)]);
}

export interface H264Config {
  width: number;
  height: number;
  sps: Buffer;
  pps: Buffer;
}

export function h264Config(width: number, height: number): H264Config {
  const mbW = Math.ceil(width / 16);
  const mbH = Math.ceil(height / 16);
  const cropRight = (mbW * 16 - width) / 2;
  const cropBottom = (mbH * 16 - height) / 2;
  const sps = new BitWriter();
  sps.bits(66, 8); // Baseline
  sps.bits(0, 8);
  sps.bits(40, 8); // level 4.0
  sps.ue(0); // sps id
  sps.ue(0); // log2_max_frame_num_minus4
  sps.ue(2); // pic_order_cnt_type: output order is decode order
  sps.ue(1); // max_num_ref_frames
  sps.bit(0);
  sps.ue(mbW - 1);
  sps.ue(mbH - 1);
  sps.bit(1); // frame_mbs_only
  sps.bit(1); // direct_8x8_inference
  if (cropRight || cropBottom) {
    sps.bit(1);
    sps.ue(0);
    sps.ue(cropRight);
    sps.ue(0);
    sps.ue(cropBottom);
  } else sps.bit(0);
  sps.bit(0); // no VUI
  sps.trailing();
  const pps = new BitWriter();
  pps.ue(0);
  pps.ue(0);
  pps.bit(0); // CAVLC
  pps.bit(0);
  pps.ue(0);
  pps.ue(0);
  pps.ue(0);
  pps.bit(0);
  pps.bits(0, 2);
  pps.se(0);
  pps.se(0);
  pps.se(0);
  pps.bit(0);
  pps.bit(0);
  pps.bit(0);
  pps.trailing();
  return { width, height, sps: nal(3, 7, sps.result()), pps: nal(3, 8, pps.result()) };
}

function toI420(canvas: Canvas): { y: Uint8Array; u: Uint8Array; v: Uint8Array; w: number; h: number } {
  const w = Math.ceil(canvas.width / 16) * 16;
  const h = Math.ceil(canvas.height / 16) * 16;
  const y = new Uint8Array(w * h);
  const u = new Uint8Array((w / 2) * (h / 2));
  const v = new Uint8Array((w / 2) * (h / 2));
  const pixel = (px: number, py: number) => {
    const at = (Math.min(canvas.height - 1, py) * canvas.width + Math.min(canvas.width - 1, px)) * 4;
    return [canvas.data[at]!, canvas.data[at + 1]!, canvas.data[at + 2]!] as const;
  };
  for (let py = 0; py < h; py += 1)
    for (let px = 0; px < w; px += 1) {
      const [r, g, b] = pixel(px, py);
      y[py * w + px] = Math.max(1, Math.min(255, 16 + ((66 * r + 129 * g + 25 * b + 128) >> 8)));
    }
  for (let py = 0; py < h / 2; py += 1)
    for (let px = 0; px < w / 2; px += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < 2; dy += 1)
        for (let dx = 0; dx < 2; dx += 1) {
          const [pr, pg, pb] = pixel(px * 2 + dx, py * 2 + dy);
          r += pr;
          g += pg;
          b += pb;
        }
      r = (r + 2) >> 2;
      g = (g + 2) >> 2;
      b = (b + 2) >> 2;
      u[py * (w / 2) + px] = Math.max(1, Math.min(255, 128 + ((-38 * r - 74 * g + 112 * b + 128) >> 8)));
      v[py * (w / 2) + px] = Math.max(1, Math.min(255, 128 + ((112 * r - 94 * g - 18 * b + 128) >> 8)));
    }
  return { y, u, v, w, h };
}

/** One IDR picture as a single I_PCM-only slice NAL unit (without a length prefix). */
export function encodeIdrPicture(canvas: Canvas, pictureIndex: number): Buffer {
  const { y, u, v, w, h } = toI420(canvas);
  const writer = new BitWriter();
  writer.ue(0); // first_mb_in_slice
  writer.ue(7); // slice_type I (all slices)
  writer.ue(0); // pps id
  writer.bits(0, 4); // frame_num
  writer.ue(pictureIndex & 1); // idr_pic_id differs between consecutive IDR pictures
  writer.bit(0); // no_output_of_prior_pics_flag
  writer.bit(0); // long_term_reference_flag
  writer.se(0); // slice_qp_delta
  const block = new Uint8Array(384);
  for (let mbY = 0; mbY < h / 16; mbY += 1)
    for (let mbX = 0; mbX < w / 16; mbX += 1) {
      writer.ue(25); // I_PCM
      writer.align();
      let at = 0;
      for (let row = 0; row < 16; row += 1)
        for (let col = 0; col < 16; col += 1) block[at++] = y[(mbY * 16 + row) * w + mbX * 16 + col]!;
      for (let row = 0; row < 8; row += 1)
        for (let col = 0; col < 8; col += 1) block[at++] = u[(mbY * 8 + row) * (w / 2) + mbX * 8 + col]!;
      for (let row = 0; row < 8; row += 1)
        for (let col = 0; col < 8; col += 1) block[at++] = v[(mbY * 8 + row) * (w / 2) + mbX * 8 + col]!;
      writer.pushBytes(block);
    }
  writer.trailing();
  return nal(3, 5, writer.result());
}

export function lengthPrefixed(unit: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(unit.length);
  return Buffer.concat([header, unit]);
}

// ---------------------------------------------------------------------------------------------
// ISO BMFF

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}
function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}
function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, "latin1"), body]);
}
function fullBox(type: string, version: number, flags: number, ...payload: Buffer[]): Buffer {
  return box(type, Buffer.from([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...payload);
}

export const MP4_TIMESCALE = 30_000;

export function ftypBox(): Buffer {
  return box("ftyp", Buffer.from("isom", "latin1"), u32(512), Buffer.from("isomiso2avc1mp41", "latin1"));
}

export function mdatHeader(payloadBytes: number): Buffer {
  return Buffer.concat([u32(8 + payloadBytes), Buffer.from("mdat", "latin1")]);
}

export interface MoovInput {
  config: H264Config;
  fps: number;
  sampleSizes: number[];
  /** Absolute file offset of the first sample. */
  firstSampleOffset: number;
}

export function moovBox(input: MoovInput): Buffer {
  const { config, fps, sampleSizes, firstSampleOffset } = input;
  const delta = MP4_TIMESCALE / fps;
  if (!Number.isInteger(delta)) throw new Error("Unsupported frame rate.");
  const count = sampleSizes.length;
  const mediaDuration = count * delta;
  const movieDuration = Math.round((mediaDuration * 1000) / MP4_TIMESCALE);
  const matrix = Buffer.concat([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)]);
  const mvhd = fullBox("mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(movieDuration), u32(0x10000), u16(0x100), Buffer.alloc(10), matrix, Buffer.alloc(24), u32(2));
  const tkhd = fullBox("tkhd", 0, 3, u32(0), u32(0), u32(1), u32(0), u32(movieDuration), Buffer.alloc(8), u16(0), u16(0), u16(0), u16(0), matrix, u32(config.width << 16), u32(config.height << 16));
  const mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(MP4_TIMESCALE), u32(mediaDuration), u16(0x55c4), u16(0));
  const hdlr = fullBox("hdlr", 0, 0, u32(0), Buffer.from("vide", "latin1"), Buffer.alloc(12), Buffer.from("OrvletVideo\0", "latin1"));
  const vmhd = fullBox("vmhd", 0, 1, Buffer.alloc(8));
  const dinf = box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)));
  const avcC = box(
    "avcC",
    Buffer.from([1, config.sps[1]!, config.sps[2]!, config.sps[3]!, 0xff, 0xe1]),
    u16(config.sps.length),
    config.sps,
    Buffer.from([1]),
    u16(config.pps.length),
    config.pps,
  );
  const avc1 = box(
    "avc1",
    Buffer.alloc(6),
    u16(1),
    Buffer.alloc(16),
    u16(config.width),
    u16(config.height),
    u32(0x480000),
    u32(0x480000),
    u32(0),
    u16(1),
    Buffer.alloc(32),
    u16(0x18),
    Buffer.from([0xff, 0xff]),
    avcC,
  );
  const stsd = fullBox("stsd", 0, 0, u32(1), avc1);
  const stts = fullBox("stts", 0, 0, u32(1), u32(count), u32(delta));
  const stsc = fullBox("stsc", 0, 0, u32(1), u32(1), u32(count), u32(1));
  const stsz = fullBox("stsz", 0, 0, u32(0), u32(count), ...sampleSizes.map(u32));
  const stco = fullBox("stco", 0, 0, u32(1), u32(firstSampleOffset));
  const stbl = box("stbl", stsd, stts, stsc, stsz, stco);
  const minf = box("minf", vmhd, dinf, stbl);
  const mdia = box("mdia", mdhd, hdlr, minf);
  return box("moov", mvhd, box("trak", tkhd, mdia));
}
