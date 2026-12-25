// Minimal PNG helpers for image-edit tests: an 8-bit RGB encoder and a decoder for the 8-bit,
// non-interlaced RGB or RGBA PNGs the Orvlet Engine writes.
import { crc32, deflateSync, inflateSync } from "node:zlib";

export function encodePng(side: number, pixel: (x: number, y: number) => readonly [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(side * (side * 3 + 1));
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) rows.set(pixel(x, y), y * (side * 3 + 1) + 1 + x * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function decodePng(png: Buffer): { width: number; height: number; rgb: Uint8Array } {
  let offset = 8;
  let width = 0, height = 0, colorType = -1;
  const data: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0 || (body[9] !== 2 && body[9] !== 6)) {
        throw new Error("Only 8-bit, non-interlaced RGB or RGBA PNGs are supported.");
      }
      colorType = body[9]!;
    } else if (type === "IDAT") data.push(body);
    offset += 12 + length;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) throw new Error(`Unknown PNG filter ${filter}.`);
    for (let x = 0; x < stride; x += 1) {
      const value = raw[y * (stride + 1) + 1 + x]!;
      const a = x >= bpp ? out[y * stride + x - bpp]! : 0;
      const b = y > 0 ? out[(y - 1) * stride + x]! : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp]! : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * stride + x] = (value + [0, a, b, (a + b) >> 1, paeth][filter]!) & 0xff;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let pixel = 0; pixel < width * height; pixel += 1) rgb.set(out.subarray(pixel * bpp, pixel * bpp + 3), pixel * 3);
  return { width, height, rgb };
}

/** Pixels that differ inside and outside a region, comparing two RGB buffers of the same size. */
export function pixelChanges(
  before: Uint8Array,
  after: Uint8Array,
  width: number,
  inside: (x: number, y: number) => boolean,
): { inside: number; outside: number } {
  let changedInside = 0, changedOutside = 0;
  for (let pixel = 0; pixel < before.length / 3; pixel += 1) {
    const offset = pixel * 3;
    const same = before[offset] === after[offset] && before[offset + 1] === after[offset + 1] && before[offset + 2] === after[offset + 2];
    if (same) continue;
    if (inside(pixel % width, Math.floor(pixel / width))) changedInside += 1;
    else changedOutside += 1;
  }
  return { inside: changedInside, outside: changedOutside };
}
