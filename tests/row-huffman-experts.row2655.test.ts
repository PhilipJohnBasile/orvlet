// Run with: pnpm exec tsx --test tests/row-huffman-experts.row2655.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// @ts-expect-error plain ESM script
import { buildLengths, decodeAll, decodeRow, encodeTensor, nibbleHistogram, openContainer } from "../scripts/lib/row-huffman.mjs";
// @ts-expect-error plain ESM script
import { listCodeTensors, measureTensor } from "../scripts/measure-row-huffman.mjs";

function skewed(rows: number, rowBytes: number, seed = 1): Uint8Array {
  let state = seed; const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
  const out = new Uint8Array(rows * rowBytes);
  const nib = () => { const r = next(); return r < 0.4 ? 7 : r < 0.65 ? 8 : r < 0.8 ? 6 : Math.floor(next() * 16); };
  for (let i = 0; i < out.length; i += 1) out[i] = nib() | (nib() << 4);
  return out;
}

test("skewed rows round-trip bit-exactly, compress, and decode one row by index", () => {
  const raw = skewed(64, 256);
  const container = encodeTensor(raw, 256);
  assert.ok(container.length < raw.length * 0.9);
  const opened = openContainer(container);
  assert.deepEqual(decodeAll(opened), raw);
  assert.deepEqual(decodeRow(opened, 37), raw.subarray(37 * 256, 38 * 256));
  assert.throws(() => decodeRow(opened, 64), RangeError);
});

test("uniform data, one-symbol data and corrupt containers are handled", () => {
  const constant = new Uint8Array(4 * 16).fill(0x55);
  assert.deepEqual(decodeAll(openContainer(encodeTensor(constant, 16))), constant);
  const lengths = buildLengths(nibbleHistogram(skewed(8, 64, 9)));
  assert.ok(Math.max(...lengths) <= 15);
  const container = encodeTensor(skewed(4, 32, 3), 32);
  assert.throws(() => openContainer(container.subarray(0, container.length - 1)), /corrupt/);
  assert.throws(() => openContainer(new Uint8Array(40)), /not a row-Huffman/);
});

test("a synthetic safetensors expert tensor is found and measured bit-exactly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-rhf-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = Buffer.from(skewed(2 * 16, 64));
  const name = "model.layers.3.mlp.switch_mlp.up_proj.tq2_packed";
  const header = Buffer.from(JSON.stringify({ [name]: { dtype: "U32", shape: [2, 16, 16], data_offsets: [0, data.length] } }));
  const size = Buffer.alloc(8); size.writeBigUInt64LE(BigInt(header.length));
  const file = join(dir, "model-00001.safetensors");
  await writeFile(file, Buffer.concat([size, header, data]));
  const [info] = listCodeTensors(file);
  assert.equal(info.name, name);
  const result = measureTensor(info, { rows: 32, full: true });
  assert.equal(result.bitExact, true);
  assert.ok(result.ratio < 1 && result.entropyBound < 1);
});
