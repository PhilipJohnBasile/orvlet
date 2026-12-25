import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { encodePng } from "../src/element-edit-png.js";
import { convertSdrPngToHdr, expandHighlights, pqEncode } from "../src/hdr-convert.js";

function sdr(pixels: number[], width: number, colorType: 2 | 6 = 2): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = colorType;
  return encodePng({ width, height: 1, colorType, pixels: Uint8Array.from(pixels), otherChunks: [], header });
}

function chunks(png: Buffer) {
  const found: Record<string, Buffer> = {};
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    found[png.toString("latin1", offset + 4, offset + 8)] = png.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
  }
  return found;
}

test("PQ reference points", () => {
  assert.ok(Math.abs(pqEncode(0)) < 1e-5);
  assert.ok(Math.abs(pqEncode(10000) - 1) < 1e-9);
  assert.ok(Math.abs(pqEncode(203) - 0.5807) < 0.002); // SDR reference white in PQ
});

test("highlights expand, shadows and midtones do not", () => {
  assert.equal(expandHighlights(0.5, 1000), 0.5);
  assert.ok(Math.abs(expandHighlights(1, 1000) - 1000 / 203) < 1e-9);
  assert.ok(expandHighlights(0.9, 1000) > 0.9);
});

test("converts to a 16-bit BT.2020 PQ PNG with cICP, white brighter than mid gray, black at zero", () => {
  const out = convertSdrPngToHdr(sdr([0, 0, 0, 128, 128, 128, 255, 255, 255], 3));
  const parts = chunks(out);
  assert.deepEqual([...parts.cICP!], [9, 16, 0, 1]);
  assert.equal(parts.IHDR!.readUInt32BE(0), 3);
  assert.equal(parts.IHDR![8], 16);
  assert.equal(parts.IHDR![9], 2);
  const raw = inflateSync(parts.IDAT!);
  const sample = (pixel: number, channel: number) => raw.readUInt16BE(1 + (pixel * 3 + channel) * 2);
  assert.equal(sample(0, 0), 0);
  assert.ok(sample(1, 1) > 0 && sample(1, 1) < sample(2, 1));
  // 1000-nit white encodes to about 0.75 of the PQ range.
  assert.ok(Math.abs(sample(2, 1) / 65535 - pqEncode(1000)) < 0.03);
});

test("keeps alpha and refuses an out-of-range peak", () => {
  const out = convertSdrPngToHdr(sdr([10, 20, 30, 200], 1, 6));
  assert.equal(chunks(out).IHDR![9], 6);
  assert.equal(inflateSync(chunks(out).IDAT!).readUInt16BE(1 + 6), 200 * 257);
  assert.throws(() => convertSdrPngToHdr(sdr([0, 0, 0], 1), { peakNits: 50 }));
});
