// Run with: pnpm exec tsx --test packages/shared/test/model-surgery.row2786.test.ts
// Model surgery request and result schemas (rows 2786, 2789, 2793, specs/model-surgery-surface.md).
import assert from "node:assert/strict";
import test from "node:test";
import { trainingRequestSchema } from "../src/train-and-export/protocol.js";
import { modelSurgeryRequestSchema, modelSurgeryResultSchema, parseSurgeryDriverLines } from "../src/train-and-export/modelSurgeryRow2786.js";

const merge = { kind: "merge", models: ["a", "b"], method: "linear" };

test("the surgery op is part of the Train protocol and validates each kind", () => {
  assert.equal(trainingRequestSchema.safeParse({ op: "modelSurgery", mode: "preview", surgery: merge }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "modelSurgery", mode: "build", name: "m", surgery: { kind: "stack", model: "a", ranges: [[0, 20], [8, 28]] } }).success, true);
  const prune = trainingRequestSchema.parse({ op: "modelSurgery", mode: "preview", surgery: { kind: "prune", model: "a", datasetPath: "/d.jsonl", targetLayers: 20 } });
  assert.equal(prune.op === "modelSurgery" && prune.surgery.kind === "prune" && prune.surgery.mode, "contiguous");
});

test("bounds and strictness", () => {
  const bad = (surgery: unknown) => trainingRequestSchema.safeParse({ op: "modelSurgery", mode: "preview", surgery }).success;
  assert.equal(bad({ ...merge, models: ["a"] }), false);
  assert.equal(bad({ ...merge, models: ["a", "b", "c", "d", "e"] }), false);
  assert.equal(bad({ ...merge, method: "average" }), false);
  assert.equal(bad({ ...merge, extra: 1 }), false);
  assert.equal(bad({ kind: "stack", model: "a", ranges: [] }), false);
  assert.equal(bad({ kind: "stack", model: "a", ranges: [[-1, 4]] }), false);
  assert.equal(bad({ kind: "prune", model: "a", datasetPath: "relative.jsonl", targetLayers: 4 }), false);
  assert.equal(bad({ kind: "prune", model: "a", datasetPath: "/d.jsonl", targetLayers: 0 }), false);
  assert.equal(trainingRequestSchema.safeParse({ op: "modelSurgery", mode: "go", surgery: merge }).success, false);
});

test("driver lines fold to the validated result or the engine's own refusal", () => {
  const result = { kind: "stack", lines: ["28 -> 40 layers."], stack: { layersBefore: 28, layersAfter: 40, parametersBefore: 1, parametersAfter: 2, weightBytesBefore: 2, weightBytesAfter: 4, kvCacheBytesPerTokenBefore: null, kvCacheBytesPerTokenAfter: null } };
  assert.deepEqual(parseSurgeryDriverLines(["not json", JSON.stringify({ event: "progress", message: "x" }), JSON.stringify({ event: "surgery-result", result })]).result, modelSurgeryResultSchema.parse(result));
  assert.equal(parseSurgeryDriverLines([JSON.stringify({ event: "error", message: "model.embed differs in shape" })]).error, "model.embed differs in shape");
  assert.match(parseSurgeryDriverLines([JSON.stringify({ event: "surgery-result", result: { kind: "merge", extra: 1 } })]).error ?? "", /could not read/u);
});

test("context extension and vocabulary kinds validate (rows 2792, 2791)", () => {
  const ok = (surgery: unknown) => trainingRequestSchema.safeParse({ op: "modelSurgery", mode: "build", name: "m", surgery }).success;
  const context = { kind: "context", model: "a", method: "yarn", factor: 2, length: 3000, textPath: "/t.txt", minNeedleAccuracy: 0.5, maxPerplexityRatio: 2 };
  assert.equal(ok(context), true);
  assert.equal(ok({ ...context, factor: 1 }), false);
  assert.equal(ok({ ...context, minNeedleAccuracy: 0 }), false);
  assert.equal(ok({ ...context, textPath: "t.txt" }), false);
  assert.equal(ok({ kind: "vocab", operation: "extend", model: "a", tokens: ["<x>"] }), true);
  assert.equal(ok({ kind: "vocab", operation: "extend", model: "a", tokens: [] }), false);
  assert.equal(ok({ kind: "vocab", operation: "transplant", model: "a", donor: "b" }), true);
  assert.equal(ok({ kind: "vocab", operation: "transplant", model: "a" }), false);
  const verdict = { accepted: false, reasons: ["needle accuracy 0.000 is below 0.100"], cardPath: "/c.json", needleAccuracy: 0, baselineNeedleAccuracy: 0.4, perplexity: 79, baselinePerplexity: 35, perplexityRatio: 2.2 };
  assert.equal(modelSurgeryResultSchema.safeParse({ kind: "context", lines: ["REFUSED"], context: verdict }).success, true);
  assert.equal(modelSurgeryResultSchema.safeParse({ kind: "vocab", lines: ["ok"], vocab: { oldRows: 1, newRows: 3, roundTripTexts: 14, roundTripFailures: 0 } }).success, true);
});

test("merge search kind validates its budgets and the result carries every candidate (row 2788)", () => {
  const search = { kind: "search", models: ["a", "b"], methods: ["linear", "slerp"], datasetPath: "/held.jsonl", maxCandidates: 24, maxSeconds: 600 };
  const ok = (surgery: unknown) => trainingRequestSchema.safeParse({ op: "modelSurgery", mode: "build", name: "m", surgery }).success;
  assert.equal(ok(search), true);
  assert.equal(ok({ ...search, maxCandidates: 1 }), false);
  assert.equal(ok({ ...search, maxCandidates: 151 }), false);
  assert.equal(ok({ ...search, maxSeconds: 1 }), false);
  assert.equal(ok({ ...search, methods: [] }), false);
  assert.equal(ok({ ...search, methods: ["dare"] }), false);
  assert.equal(ok({ ...search, datasetPath: "held.jsonl" }), false);
  assert.equal(ok({ ...search, models: ["a"] }), false);
  const result = {
    kind: "search", lines: ["Tried 2 candidates."],
    search: { baselineScore: 3.2, bestScore: 3.1, bestIndex: 1, stopReason: "max-candidates", outputSha256: "a".repeat(64), replayCommand: "python3 x replay",
      candidates: [{ index: 0, method: "linear", weights: [0.5, 0.5], score: 3.2 }, { index: 1, method: "slerp", weights: [], score: null }] },
  };
  assert.equal(modelSurgeryResultSchema.safeParse(result).success, true);
  assert.equal(modelSurgeryResultSchema.safeParse({ ...result, search: { ...result.search, outputSha256: "short" } }).success, false);
});

test("row 2804: a quantize request validates and its result carries the measured gate", () => {
  const spec = { kind: "quantize", model: "library/a", method: "gptq", bits: 8, groupSize: 64, calibrationPath: "/rows.jsonl" };
  assert.equal(modelSurgeryRequestSchema.safeParse({ op: "modelSurgery", mode: "build", name: "q", surgery: spec }).success, true);
  assert.equal(modelSurgeryRequestSchema.safeParse({ op: "modelSurgery", mode: "build", name: "q", surgery: { ...spec, bits: 3 } }).success, false);
  const result = { kind: "quantize", lines: ["ACCEPTED"], quantize: { accepted: true, reasons: [], method: "gptq", bits: 8, groupSize: 64, layerCount: 196, heldOutRows: 16, sourceLoss: 6.77, exportLoss: 6.78, lossRatio: 1.002, meanKL: 0.012, rtnMeanKL: 0.011, allowedKL: 0.05 } };
  assert.equal(modelSurgeryResultSchema.safeParse(result).success, true);
});

test("row 2790: an upcycle request validates and its result carries the held-out comparison", () => {
  const spec = { kind: "upcycle", model: "library/a", experts: 4, topK: 1, routerInit: "normal", dataPath: "/rows.jsonl" };
  assert.equal(modelSurgeryRequestSchema.safeParse({ op: "modelSurgery", mode: "build", name: "u", surgery: spec }).success, true);
  assert.equal(modelSurgeryRequestSchema.safeParse({ op: "modelSurgery", mode: "build", name: "u", surgery: { ...spec, routerInit: "random" } }).success, false);
  const result = { kind: "upcycle", lines: ["x"], upcycle: { experts: 4, topK: 1, routerInit: "normal", routerLayers: 28, trainRows: 39, heldOutRows: 9, steps: 100, denseLoss: 2.1, upcycledLoss: 2.11, trainedLoss: 2.1, trainLossFirst: 2.2, trainLossLast: 2.0 } };
  assert.equal(modelSurgeryResultSchema.safeParse(result).success, true);
});
