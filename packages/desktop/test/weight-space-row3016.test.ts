// Row 3016: the Weight-Space Programming file reader, edit grammar, diff and signed receipt.
// Run with: pnpm exec tsx --test packages/desktop/test/weight-space-row3016.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalJson,
  combineTensorDiffs,
  diffWeightValues,
  editedWeightValue,
  formatChangedFraction,
  normalizeWeightEdit,
  numberToBfloat16,
  numberToHalf,
  parseSafetensorsIndex,
  sampleTensor,
  WeightEditError,
  type WeightEdit,
} from "@orvlet/shared/weight-space";
import { applyWeightEdits, previewWeightEdits } from "../src/main/weight-space/weightSpaceEdit.js";
import { loadWeightFile } from "../src/main/weight-space/weightSpaceLoad.js";
import { verifyReceipt } from "../src/main/weight-space/weightSpaceReceipt.js";
import { readNpz, writeNpz } from "../src/main/weight-space/weightSpaceNpz.js";

function float32(values: readonly number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
}

function bf16(values: readonly number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => buffer.writeUInt16LE(numberToBfloat16(value), index * 2));
  return buffer;
}

/** A tiny valid safetensors file: one [2,3] F32 matrix and one [4] BF16 vector. */
function tinySafetensors(): Buffer {
  const matrix = float32([0.5, -1, 2, 3, 4, 5]);
  const vector = bf16([1, 2, 3, 4]);
  const header = {
    __metadata__: { format: "pt" },
    "blk.0.weight": { dtype: "F32", shape: [2, 3], data_offsets: [0, matrix.byteLength] },
    "blk.0.bias": { dtype: "BF16", shape: [4], data_offsets: [matrix.byteLength, matrix.byteLength + vector.byteLength] },
  };
  const text = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(text.byteLength));
  return Buffer.concat([prefix, text, matrix, vector]);
}

test("safetensors header, dtypes and sampled rows", () => {
  const bytes = new Uint8Array(tinySafetensors());
  const index = parseSafetensorsIndex(bytes);
  assert.equal(index.tensors.size, 2);
  assert.equal(index.metadata.format, "pt");
  assert.deepEqual([...index.tensors.get("blk.0.weight")!.shape], [2, 3]);
  const sample = sampleTensor(bytes, index, "blk.0.weight", 2, 3);
  assert.deepEqual(sample.sampleRows, [{ row: 0, values: [0.5, -1, 2] }, { row: 1, values: [3, 4, 5] }]);
  assert.equal(sample.stats.sampled, 6);
  assert.deepEqual(sampleTensor(bytes, index, "blk.0.bias").sampleRows[0]?.values, [1, 2, 3, 4]);
});

test("column and row edits count exactly, and a bad range is refused", () => {
  const target = { name: "blk.0.weight", shape: [2, 3], dtype: "F32" as const };
  const columns = normalizeWeightEdit({ tensor: "blk.0.weight", op: "zero", axis: "columns", from: 1, to: 3, factor: 1 }, target);
  assert.equal(columns.changed, 4);
  const rows = normalizeWeightEdit({ tensor: "blk.0.weight", op: "scale", axis: "rows", from: 1, to: 2, factor: 0.5 }, target);
  assert.equal(rows.changed, 3);
  assert.throws(() => normalizeWeightEdit({ tensor: "blk.0.weight", op: "zero", axis: "columns", from: 2, to: 4, factor: 1 }, target), WeightEditError);
  assert.throws(() => normalizeWeightEdit({ tensor: "blk.0.weight", op: "zero", axis: "columns", from: 2, to: 2, factor: 1 }, target), WeightEditError);
});

test("diff and changed fraction are exact", () => {
  const base = [0, 1, 2, 3];
  const edited = [0, 1.5, 2, 6];
  const local = diffWeightValues(base, edited);
  assert.equal(local.changed, 2);
  assert.equal(local.maxAbsDelta, 3);
  const combined = combineTensorDiffs([{ name: "a", total: 4, ...local }], 10);
  assert.equal(combined.changedParameters, 2);
  assert.equal(combined.changedFraction, 0.2);
  assert.equal(formatChangedFraction(0.00016), "0.016%");
  assert.equal(formatChangedFraction(1), "100%");
  assert.deepEqual(JSON.parse(canonicalJson({ b: 1, a: [2] })), { a: [2], b: 1 });
  assert.equal(canonicalJson({ b: 1, a: [2] }), '{"a":[2],"b":1}');
  assert.equal(numberToHalf(1), 0x3c00);
  assert.equal(numberToHalf(-2), 0xc000);
  assert.equal(editedWeightValue(4, { op: "scale", factor: 0.25 }), 1);
  assert.equal(editedWeightValue(4, { op: "zero", factor: 1 }), 0);
});

test("apply writes a new file, a real diff and a verifiable receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "weight-space-row3016-"));
  try {
    const directory = join(root, "weights");
    const workspace = join(root, "project");
    await import("node:fs/promises").then(({ mkdir }) => Promise.all([mkdir(directory, { recursive: true }), mkdir(workspace, { recursive: true })]));
    const source = join(directory, "policy.safetensors");
    await writeFile(source, tinySafetensors());
    const loaded = await loadWeightFile(source);
    assert.equal(loaded.parameterCount, 10);
    assert.equal(loaded.forwardable, false);
    const edits: WeightEdit[] = [{ tensor: "blk.0.weight", op: "zero", axis: "columns", from: 0, to: 1, factor: 1 }];
    const preview = await previewWeightEdits(loaded, edits);
    assert.equal(preview.changedParameters, 2);
    assert.equal(preview.changedFraction, 0.2);
    assert.deepEqual(preview.samples.map((sample) => sample.after), [0, 0]);
    const applied = await applyWeightEdits(source, loaded, edits, { workspacePath: workspace, mode: "fix", failure: "The policy always turns left." });
    assert.equal(applied.diff.changedParameters, 2);
    assert.equal(applied.receipt.source.sha256.length, 64);
    assert.notEqual(applied.receipt.source.sha256, applied.receipt.edited?.sha256);
    const written = await loadWeightFile(applied.editedPath);
    const matrixBytes = written.refs.get("blk.0.weight")!.data;
    assert.deepEqual([...matrixBytes.subarray(0, 4)], [0, 0, 0, 0]);
    assert.deepEqual([...matrixBytes.subarray(12, 16)], [0, 0, 0, 0]);
    assert.deepEqual([...matrixBytes.subarray(4, 8)], [...float32([-1])]);
    const verification = await verifyReceipt(applied.receiptPath);
    assert.equal(verification.ok, true, verification.error);
    const receiptText = await readFile(applied.receiptPath, "utf8");
    assert.match(receiptText, /"changedFraction": 0\.2/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("npz arrays are read and written in C order", async () => {
  const data = new Uint8Array(float32([1, 2, 3, 4, 5, 6]));
  const archive = writeNpz([{ name: "w", dtype: "F32", shape: [2, 3], data }]);
  const tensors = readNpz(archive);
  assert.equal(tensors.length, 1);
  assert.equal(tensors[0]?.name, "w");
  assert.deepEqual(tensors[0]?.shape, [2, 3]);
  assert.deepEqual([...tensors[0]!.data], [...data]);
});
