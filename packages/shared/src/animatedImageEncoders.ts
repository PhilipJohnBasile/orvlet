/**
 * Animated image encoding for terminal recordings (specs/terminal-workbench.md, "Recording"):
 * GIF (shared 256-color palette, LZW, changed-rectangle frames) and animated WebP (muxing
 * still WebP frames into a VP8X/ANIM/ANMF container). Local and pure: bytes in, bytes out.
 */

export interface RgbaFrame {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row by row. */
  data: Uint8Array | Uint8ClampedArray;
  delayMs: number;
}

const PALETTE_SIZE = 256;

/** A palette of at most 256 colors from the most frequent 15-bit colors of the frames. */
export function buildGifPalette(frames: readonly RgbaFrame[]): Uint8Array {
  const counts = new Float64Array(32768);
  const sums = new Float64Array(32768 * 3);
  for (const frame of frames) {
    const pixels = frame.width * frame.height;
    const step = Math.max(1, Math.floor(pixels / 200_000));
    for (let pixel = 0; pixel < pixels; pixel += step) {
      const offset = pixel * 4;
      const r = frame.data[offset]!;
      const g = frame.data[offset + 1]!;
      const b = frame.data[offset + 2]!;
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[key] = counts[key]! + 1;
      sums[key * 3] = sums[key * 3]! + r;
      sums[key * 3 + 1] = sums[key * 3 + 1]! + g;
      sums[key * 3 + 2] = sums[key * 3 + 2]! + b;
    }
  }
  const keys: number[] = [];
  for (let key = 0; key < counts.length; key += 1) if (counts[key]! > 0) keys.push(key);
  keys.sort((a, b) => counts[b]! - counts[a]!);
  const palette = new Uint8Array(PALETTE_SIZE * 3);
  keys.slice(0, PALETTE_SIZE).forEach((key, index) => {
    const count = counts[key]!;
    palette[index * 3] = Math.round(sums[key * 3]! / count);
    palette[index * 3 + 1] = Math.round(sums[key * 3 + 1]! / count);
    palette[index * 3 + 2] = Math.round(sums[key * 3 + 2]! / count);
  });
  return palette;
}

function indexFrame(frame: RgbaFrame, palette: Uint8Array, colors: number, cache: Int16Array): Uint8Array {
  const pixels = frame.width * frame.height;
  const indices = new Uint8Array(pixels);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const offset = pixel * 4;
    const r = frame.data[offset]!;
    const g = frame.data[offset + 1]!;
    const b = frame.data[offset + 2]!;
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let index = cache[key]!;
    if (index < 0) {
      let best = 0;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (let candidate = 0; candidate < colors; candidate += 1) {
        const dr = palette[candidate * 3]! - r;
        const dg = palette[candidate * 3 + 1]! - g;
        const db = palette[candidate * 3 + 2]! - b;
        const distance = dr * dr * 2 + dg * dg * 4 + db * db * 3;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = candidate;
        }
      }
      index = best;
      cache[key] = index;
    }
    indices[pixel] = index;
  }
  return indices;
}

class ByteWriter {
  private chunks: Uint8Array[] = [];
  private current = new Uint8Array(65536);
  private length = 0;
  byte(value: number): void {
    if (this.length === this.current.length) {
      this.chunks.push(this.current);
      this.current = new Uint8Array(65536);
      this.length = 0;
    }
    this.current[this.length++] = value & 0xff;
  }
  word(value: number): void {
    this.byte(value & 0xff);
    this.byte((value >> 8) & 0xff);
  }
  bytes(values: ArrayLike<number>): void {
    for (let index = 0; index < values.length; index += 1) this.byte(values[index]!);
  }
  ascii(text: string): void {
    for (let index = 0; index < text.length; index += 1) this.byte(text.charCodeAt(index));
  }
  result(): Uint8Array {
    const total = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0) + this.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    out.set(this.current.subarray(0, this.length), offset);
    return out;
  }
}

/** GIF LZW of `indices` (minimum code size 8), written as data sub-blocks with the terminator. */
function writeLzw(writer: ByteWriter, indices: Uint8Array): void {
  const minCodeSize = 8;
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  let nextCode = endCode + 1;
  let codeSize = minCodeSize + 1;
  let table = new Map<number, number>();
  const block = new Uint8Array(255);
  let blockLength = 0;
  let bitBuffer = 0;
  let bitCount = 0;
  writer.byte(minCodeSize);
  const flushByte = (value: number) => {
    block[blockLength++] = value;
    if (blockLength === 255) {
      writer.byte(255);
      writer.bytes(block);
      blockLength = 0;
    }
  };
  const emit = (code: number) => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      flushByte(bitBuffer & 0xff);
      bitBuffer >>>= 8;
      bitCount -= 8;
    }
  };
  emit(clearCode);
  if (indices.length > 0) {
    let prefix = indices[0]!;
    for (let position = 1; position < indices.length; position += 1) {
      const symbol = indices[position]!;
      const key = (prefix << 8) | symbol;
      const known = table.get(key);
      if (known !== undefined) {
        prefix = known;
        continue;
      }
      emit(prefix);
      if (nextCode === 4096) {
        emit(clearCode);
        table = new Map();
        nextCode = endCode + 1;
        codeSize = minCodeSize + 1;
      } else {
        if (nextCode >= 1 << codeSize) codeSize += 1;
        table.set(key, nextCode);
        nextCode += 1;
      }
      prefix = symbol;
    }
    emit(prefix);
  }
  emit(endCode);
  if (bitCount > 0) flushByte(bitBuffer & 0xff);
  if (blockLength > 0) {
    writer.byte(blockLength);
    writer.bytes(block.subarray(0, blockLength));
  }
  writer.byte(0);
}

function changedRectangle(previous: Uint8Array, next: Uint8Array, width: number, height: number) {
  let top = height;
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (previous[row + x] !== next[row + x]) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  return bottom < 0 ? null : { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** An animated GIF that loops forever. Frames must share one size; unchanged frames are merged. */
export function encodeGif(frames: readonly RgbaFrame[]): Uint8Array {
  if (frames.length === 0) throw new Error("A GIF needs at least one frame.");
  const { width, height } = frames[0]!;
  if (frames.some((frame) => frame.width !== width || frame.height !== height)) {
    throw new Error("Every frame of a GIF must have the same size.");
  }
  if (width < 1 || height < 1 || width > 65535 || height > 65535) throw new Error("The GIF size is out of range.");
  const palette = buildGifPalette(frames);
  const cache = new Int16Array(32768).fill(-1);
  const indexed = frames.map((frame) => ({ indices: indexFrame(frame, palette, PALETTE_SIZE, cache), delayMs: frame.delayMs }));
  const merged: { indices: Uint8Array; delayMs: number }[] = [];
  for (const frame of indexed) {
    const previous = merged[merged.length - 1];
    if (previous && changedRectangle(previous.indices, frame.indices, width, height) === null) {
      previous.delayMs += frame.delayMs;
    } else {
      merged.push({ ...frame });
    }
  }

  const writer = new ByteWriter();
  writer.ascii("GIF89a");
  writer.word(width);
  writer.word(height);
  writer.byte(0xf7); // global color table, 8 bits per channel, 256 entries
  writer.byte(0);
  writer.byte(0);
  writer.bytes(palette);
  // Loop forever (NETSCAPE2.0 application extension).
  writer.bytes([0x21, 0xff, 0x0b]);
  writer.ascii("NETSCAPE2.0");
  writer.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);

  let previous: Uint8Array | null = null;
  for (const frame of merged) {
    const rectangle = previous
      ? (changedRectangle(previous, frame.indices, width, height) ?? { left: 0, top: 0, width: 1, height: 1 })
      : { left: 0, top: 0, width, height };
    const delay = Math.max(2, Math.min(65535, Math.round(frame.delayMs / 10)));
    writer.bytes([0x21, 0xf9, 0x04, 0x04]); // graphic control: keep the previous frame
    writer.word(delay);
    writer.bytes([0x00, 0x00]);
    writer.byte(0x2c);
    writer.word(rectangle.left);
    writer.word(rectangle.top);
    writer.word(rectangle.width);
    writer.word(rectangle.height);
    writer.byte(0);
    const sub = new Uint8Array(rectangle.width * rectangle.height);
    for (let y = 0; y < rectangle.height; y += 1) {
      const from = (rectangle.top + y) * width + rectangle.left;
      sub.set(frame.indices.subarray(from, from + rectangle.width), y * rectangle.width);
    }
    writeLzw(writer, sub);
    previous = frame.indices;
  }
  writer.byte(0x3b);
  return writer.result();
}

export interface WebpStill {
  /** A complete still WebP file (RIFF/WEBP), for example from `canvas.toBlob("image/webp")`. */
  bytes: Uint8Array;
  delayMs: number;
}

interface RiffChunk {
  fourcc: string;
  data: Uint8Array;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
}

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/** The chunks of a still WebP file. */
export function readWebpChunks(bytes: Uint8Array): RiffChunk[] {
  if (bytes.length < 12 || fourcc(bytes, 0) !== "RIFF" || fourcc(bytes, 8) !== "WEBP") {
    throw new Error("Not a WebP image.");
  }
  const end = Math.min(bytes.length, 8 + readUint32(bytes, 4));
  const chunks: RiffChunk[] = [];
  let offset = 12;
  while (offset + 8 <= end) {
    const size = readUint32(bytes, offset + 4);
    if (offset + 8 + size > end) throw new Error("The WebP image is truncated.");
    chunks.push({ fourcc: fourcc(bytes, offset), data: bytes.subarray(offset + 8, offset + 8 + size) });
    offset += 8 + size + (size % 2);
  }
  return chunks;
}

/** Width and height of a still WebP from its VP8 or VP8L bitstream. */
function webpSize(chunks: readonly RiffChunk[]): { width: number; height: number } {
  const vp8 = chunks.find((chunk) => chunk.fourcc === "VP8 ");
  if (vp8) {
    const data = vp8.data;
    if (data.length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) throw new Error("Invalid VP8 frame.");
    return { width: (data[6]! | (data[7]! << 8)) & 0x3fff, height: (data[8]! | (data[9]! << 8)) & 0x3fff };
  }
  const lossless = chunks.find((chunk) => chunk.fourcc === "VP8L");
  if (lossless) {
    const data = lossless.data;
    if (data.length < 5 || data[0] !== 0x2f) throw new Error("Invalid VP8L frame.");
    const bits = readUint32(data, 1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  throw new Error("The WebP image has no image data.");
}

function uint24(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
}

function chunkBytes(writer: ByteWriter, name: string, data: ArrayLike<number>): void {
  writer.ascii(name);
  const size = data.length;
  writer.bytes([size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >>> 24) & 0xff]);
  writer.bytes(data);
  if (size % 2) writer.byte(0);
}

/** Muxes still WebP frames of one size into an animated WebP that loops forever. */
export function muxAnimatedWebp(frames: readonly WebpStill[]): Uint8Array {
  if (frames.length === 0) throw new Error("An animated WebP needs at least one frame.");
  const parsed = frames.map((frame) => {
    const chunks = readWebpChunks(frame.bytes);
    const image = chunks.filter((chunk) => chunk.fourcc === "ALPH" || chunk.fourcc === "VP8 " || chunk.fourcc === "VP8L");
    return { ...webpSize(chunks), image, delayMs: frame.delayMs };
  });
  const { width, height } = parsed[0]!;
  if (parsed.some((frame) => frame.width !== width || frame.height !== height)) {
    throw new Error("Every frame of an animated WebP must have the same size.");
  }
  const hasAlpha = parsed.some((frame) => frame.image.some((chunk) => chunk.fourcc === "ALPH" || chunk.fourcc === "VP8L"));
  const body = new ByteWriter();
  body.ascii("WEBP");
  chunkBytes(body, "VP8X", [(hasAlpha ? 0x10 : 0) | 0x02, 0, 0, 0, ...uint24(width - 1), ...uint24(height - 1)]);
  chunkBytes(body, "ANIM", [0, 0, 0, 0, 0, 0]);
  for (const frame of parsed) {
    const frameWriter = new ByteWriter();
    frameWriter.bytes([...uint24(0), ...uint24(0), ...uint24(width - 1), ...uint24(height - 1)]);
    frameWriter.bytes(uint24(Math.max(1, Math.min(0xffffff, Math.round(frame.delayMs)))));
    frameWriter.byte(0x02); // do not blend, do not dispose
    for (const chunk of frame.image) chunkBytes(frameWriter, chunk.fourcc, chunk.data);
    chunkBytes(body, "ANMF", frameWriter.result());
  }
  const payload = body.result();
  const out = new ByteWriter();
  out.ascii("RIFF");
  const size = payload.length;
  out.bytes([size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >>> 24) & 0xff]);
  out.bytes(payload);
  return out.result();
}
