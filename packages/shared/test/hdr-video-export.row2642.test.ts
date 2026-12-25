// Run with: pnpm exec tsx --test packages/shared/test/hdr-video-export.row2642.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { encodeExrFrame, encodeHlgFrame, hlgOetf, toHalf } from "../src/hdr-video-export.js";

test("half-float bits match IEEE reference values", () => {
  assert.equal(toHalf(1), 0x3c00);
  assert.equal(toHalf(0.5), 0x3800);
  assert.equal(toHalf(0), 0);
  assert.equal(toHalf(-2), 0xc000);
  assert.equal(toHalf(1e9), 0x7bff);
});

test("HLG OETF reference points: 0, 1/12 knee, reference white 0.75 and peak 1", () => {
  assert.equal(hlgOetf(0), 0);
  assert.ok(Math.abs(hlgOetf(1 / 12) - 0.5) < 1e-6);
  assert.ok(Math.abs(hlgOetf(1) - 1) < 1e-6);
  assert.ok(Math.abs(hlgOetf(0.2646) - 0.75) < 1e-3);
});

test("EXR frame has the magic, an offset table and expands white above 1.0", () => {
  const frame = encodeExrFrame(Buffer.alloc(2 * 2 * 3, 255), 2, 2, 1000);
  assert.deepEqual([...frame.subarray(0, 4)], [0x76, 0x2f, 0x31, 0x01]);
  const text = frame.toString("latin1");
  assert.ok(text.includes("whiteLuminance") && text.includes("chromaticities"));
  const hlg = encodeHlgFrame(Buffer.alloc(2 * 2 * 3, 255), 2, 2, 1000);
  assert.equal(hlg.length, 2 * 2 * 6);
  assert.ok(hlg.readUInt16LE(0) > 0.9 * 65535);
});
