// Run with: pnpm exec tsx --test packages/shared/test/gguf-calibration.row2803.test.ts
// GGUF calibration schemas and display rules (rows 2803/2805, specs/orvlet-engine-imatrix-quantization-row-2805.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  GGUF_PRESET_BLOCK_TYPE,
  bestCalibrationRow,
  describeGgufCalibrationRow,
  gatherCalibrationTracesRequestSchema,
  measureGgufCalibrationRequestSchema,
  rankingOverrides,
  type GgufCalibrationRow,
} from "../src/train-and-export/ggufCalibrationRow2803.js";

const row = (overrides: Partial<GgufCalibrationRow>): GgufCalibrationRow => ({
  preset: "Q4_K_M",
  calibration: "none",
  bytes: 1_000_000,
  ratio: 0.9,
  kl: 0.1,
  taskScore: 0.5,
  referenceTaskScore: 0.6,
  perplexity: 33,
  referencePerplexity: 32,
  top1Agreement: 0.8,
  tensorTypes: [],
  milliseconds: 10,
  ...overrides,
});

test("a trace gathering request needs the open project and an optional absolute folder", () => {
  assert.deepEqual(gatherCalibrationTracesRequestSchema.parse({ op: "gatherCalibrationTraces", workspacePath: "/work/project" }), {
    op: "gatherCalibrationTraces",
    workspacePath: "/work/project",
  });
  assert.equal(gatherCalibrationTracesRequestSchema.parse({ op: "gatherCalibrationTraces", workspacePath: "/work/project", sourceDirectory: "/traces" }).sourceDirectory, "/traces");
  assert.throws(() => gatherCalibrationTracesRequestSchema.parse({ op: "gatherCalibrationTraces", workspacePath: "relative" }));
  assert.throws(() => gatherCalibrationTracesRequestSchema.parse({ op: "gatherCalibrationTraces", workspacePath: "/work/project", unexpected: true }));
});

test("a measurement request carries one calibration set and one to five presets", () => {
  const parsed = measureGgufCalibrationRequestSchema.parse({
    op: "measureGgufCalibration",
    model: "Qwen3-1.7B-Q8_0",
    calibration: { kind: "traces", path: "/data/traces.jsonl" },
    presets: ["Q4_K_M", "Q5_K_M"],
    rank: true,
    budgetPercent: 5,
  });
  assert.deepEqual(parsed.presets, ["Q4_K_M", "Q5_K_M"]);
  assert.equal(parsed.rank, true);
  assert.throws(() => measureGgufCalibrationRequestSchema.parse({ op: "measureGgufCalibration", model: "m", calibration: { kind: "none" }, presets: [] }), "at least one preset");
  assert.throws(() => measureGgufCalibrationRequestSchema.parse({ op: "measureGgufCalibration", model: "m", calibration: { kind: "none" }, presets: ["F16"] }), "F16 is not a calibration target");
  assert.throws(() => measureGgufCalibrationRequestSchema.parse({ op: "measureGgufCalibration", model: "m", calibration: { kind: "traces", path: "relative.jsonl" }, presets: ["Q4_K_M"] }));
  assert.throws(() => measureGgufCalibrationRequestSchema.parse({ op: "measureGgufCalibration", model: "m", calibration: { kind: "none" }, presets: ["Q4_K_M"], budgetPercent: 51 }));
});

test("every preset ranks against the block type it uses", () => {
  assert.deepEqual(GGUF_PRESET_BLOCK_TYPE, { Q2_K: "q2_k", Q3_K_M: "q3_k", Q4_K_M: "q4_k", Q5_K_M: "q5_k", Q6_K: "q6_k" });
});

test("the best row of a preset is the highest task score, then the lowest KL", () => {
  const rows = [row({ calibration: "none", taskScore: 0.5, kl: 0.1 }), row({ calibration: "traces", taskScore: 0.6, kl: 0.2 }), row({ calibration: "ranked", taskScore: 0.6, kl: 0.15 })];
  assert.equal(bestCalibrationRow(rows, "Q4_K_M")?.calibration, "ranked");
  assert.equal(bestCalibrationRow(rows, "Q5_K_M"), undefined);
});

test("a row sentence carries the size, KL divergence and both task scores", () => {
  const sentence = describeGgufCalibrationRow(row({ calibration: "traces", bytes: 1_048_576, ratio: 1.05, kl: 0.03125, taskScore: 0.612, referenceTaskScore: 0.65 }));
  assert.match(sentence, /Q4_K_M from traces: 1 MB \(\+5\.0%\), KL 0\.0313, task score 61\.2% \(reference 65\.0%\)\./u);
});

test("ranking overrides carry only the promoted tensors and their exact patterns", () => {
  const overrides = rankingOverrides({
    baseType: "q4_k",
    upgradeType: "q6_k",
    baseBytes: 100,
    sourceBytes: 200,
    selectedBytes: 105,
    selectedCount: 1,
    budgetPercent: 5,
    tensors: [
      { name: "blk.0.attn_q.weight", rank: 1, bytesBase: 10, bytesUpgrade: 12, errorBase: 0.01, errorUpgrade: 0.001, gainPerByte: 0.0045, importance: 2, type: "q6_k", pattern: "^blk\\.0\\.attn_q\\.weight$", selected: true },
      { name: "blk.1.ffn_down.weight", rank: 2, bytesBase: 10, bytesUpgrade: 12, errorBase: 0.01, errorUpgrade: 0.009, gainPerByte: 0.0005, importance: 1, type: "q4_k", pattern: "^blk\\.1\\.ffn_down\\.weight$", selected: false },
    ],
  });
  assert.deepEqual(overrides, [{ pattern: "^blk\\.0\\.attn_q\\.weight$", type: "q6_k" }]);
});
