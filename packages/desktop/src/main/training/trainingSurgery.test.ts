// Run with: pnpm exec tsx --test packages/desktop/src/main/training/trainingSurgery.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { modelSurgeryRequestSchema } from "@orvlet/shared/train-and-export";
import { buildSurgeryConfig, surgeryModels } from "./trainingSurgery.js";

const model = (id: string, extra: Partial<OrvletEngineModel> = {}): OrvletEngineModel => ({ id, name: id, source: "library", format: "safetensors", path: `/models/${id}`, sizeBytes: 1, kind: "chat", readiness: "ready", ...extra }) as OrvletEngineModel;
const library = [model("a"), model("b"), model("c"), model("gguf", { format: "gguf" }), model("embed", { kind: "embedding" })];
const request = (surgery: unknown, mode: "preview" | "build" = "preview") => modelSurgeryRequestSchema.parse({ op: "modelSurgery", mode, name: "out", surgery });

test("merge resolves Library ids to paths and builds the driver config", () => {
  const asked = request({ kind: "merge", models: ["a", "b"], base: "c", method: "ties" });
  const resolved = surgeryModels(asked, library);
  assert.deepEqual(buildSurgeryConfig(asked, resolved, "/models/out"), { kind: "merge", preview: true, out: "/models/out", models: ["/models/a", "/models/b"], base: "/models/c", method: "ties" });
  assert.equal(buildSurgeryConfig(asked, resolved).out, undefined);
});

test("merge refusals before any process starts", () => {
  assert.throws(() => surgeryModels(request({ kind: "merge", models: ["a", "a"], method: "linear" }), library), /itself/u);
  assert.throws(() => surgeryModels(request({ kind: "merge", models: ["a", "b"], method: "ties" }), library), /needs a base/u);
  assert.throws(() => surgeryModels(request({ kind: "merge", models: ["a", "b"], base: "c", method: "linear" }), library), /no base/u);
  assert.throws(() => surgeryModels(request({ kind: "merge", models: ["a", "b"], method: "slerp", weights: [1, 1] }), library), /no per-model weights/u);
  assert.throws(() => surgeryModels(request({ kind: "merge", models: ["a", "zzz"], method: "linear" }), library), /not in the Library/u);
  assert.throws(() => surgeryModels(request({ kind: "merge", models: ["a", "gguf"], method: "linear" }), library), /safetensors or MLX chat/u);
  assert.throws(() => surgeryModels(request({ kind: "stack", model: "embed", ranges: [[0, 1]] }), library), /safetensors or MLX chat/u);
});

test("stack and prune configs carry their engine arguments", () => {
  const stack = request({ kind: "stack", model: "a", ranges: [[0, 20], [8, 28]] }, "build");
  assert.deepEqual(buildSurgeryConfig(stack, surgeryModels(stack, library), "/o"), { kind: "stack", preview: false, out: "/o", model: "/models/a", ranges: [[0, 20], [8, 28]] });
  const prune = request({ kind: "prune", model: "b", datasetPath: "/d.jsonl", targetLayers: 20 });
  assert.deepEqual(buildSurgeryConfig(prune, surgeryModels(prune, library)), { kind: "prune", preview: true, model: "/models/b", dataset: "/d.jsonl", targetLayers: 20, mode: "contiguous", keepFirst: 0, keepLast: 0, maxLength: 256, healIters: 0 });
});

test("context extension and vocabulary edits are build-only and carry their engine arguments", () => {
  const context = request({ kind: "context", model: "a", method: "yarn", factor: 2, length: 3000, textPath: "/t.txt", minNeedleAccuracy: 0.5, maxPerplexityRatio: 2 }, "build");
  assert.deepEqual(buildSurgeryConfig(context, surgeryModels(context, library), "/o"), { kind: "context", preview: false, out: "/o", model: "/models/a", method: "yarn", factor: 2, length: 3000, text: "/t.txt", minNeedleAccuracy: 0.5, maxPerplexityRatio: 2 });
  const previewContext = request({ kind: "context", model: "a", method: "yarn", factor: 2, length: 3000, textPath: "/t.txt", minNeedleAccuracy: 0.5, maxPerplexityRatio: 2 });
  assert.throws(() => surgeryModels(previewContext, library), /no separate preview/u);
  const extend = request({ kind: "vocab", operation: "extend", model: "a", tokens: ["<x>", "<y>"] }, "build");
  assert.deepEqual(buildSurgeryConfig(extend, surgeryModels(extend, library), "/o"), { kind: "vocab", preview: false, out: "/o", operation: "extend", model: "/models/a", tokens: ["<x>", "<y>"] });
  const transplant = request({ kind: "vocab", operation: "transplant", model: "a", donor: "b" }, "build");
  assert.deepEqual(buildSurgeryConfig(transplant, surgeryModels(transplant, library), "/o"), { kind: "vocab", preview: false, out: "/o", operation: "transplant", model: "/models/a", donor: "/models/b" });
  assert.throws(() => surgeryModels(request({ kind: "vocab", operation: "transplant", model: "a", donor: "a" }, "build"), library), /different model/u);
  assert.throws(() => surgeryModels(request({ kind: "vocab", operation: "extend", model: "a", tokens: ["x"] }), library), /no preview/u);
});

test("merge search (row 2788) resolves models, refuses a preview and impossible method choices, and builds the driver config", () => {
  const search = { kind: "search", models: ["a", "b", "c"], methods: ["linear", "ties"], datasetPath: "/held.jsonl", maxCandidates: 12, maxSeconds: 120, maxMemoryMb: 4096 };
  const asked = request(search, "build");
  const config = buildSurgeryConfig(asked, surgeryModels(asked, library), "/models/out");
  assert.deepEqual(config, { kind: "search", preview: false, out: "/models/out", models: ["/models/a", "/models/b", "/models/c"], dataset: "/held.jsonl", methods: ["linear", "ties"], seed: 0, maxCandidates: 12, maxSeconds: 120, maxLength: 256, maxMemoryMb: 4096 });
  assert.throws(() => surgeryModels(request(search), library), /no separate preview/u);
  assert.throws(() => surgeryModels(request({ ...search, models: ["a", "b"] }, "build"), library), /at least three/u);
  assert.throws(() => surgeryModels(request({ ...search, methods: ["slerp"] }, "build"), library), /exactly two/u);
  assert.throws(() => surgeryModels(request({ ...search, models: ["a", "a", "b"] }, "build"), library), /itself/u);
});

test("row 2804: quantize has no preview and passes its settings to the driver", () => {
  const quantize = { kind: "quantize", model: "a", method: "awq", bits: 4, groupSize: 64, calibrationPath: "/rows.jsonl", calibrationRows: 32, maxLength: 128 };
  assert.throws(() => surgeryModels(request(quantize), library), /no separate preview/u);
  const asked = request(quantize, "build");
  assert.deepEqual(buildSurgeryConfig(asked, surgeryModels(asked, library), "/models/q"), { kind: "quantize", preview: false, out: "/models/q", model: "/models/a", method: "awq", bits: 4, groupSize: 64, calibration: "/rows.jsonl", calibrationRows: 32, maxLength: 128 });
});

test("row 2790: upcycle has no preview, refuses top-K above the experts and passes its settings to the driver", () => {
  const upcycle = { kind: "upcycle", model: "a", experts: 4, topK: 1, routerInit: "dense", dataPath: "/rows.jsonl", steps: 100, maxLength: 128 };
  assert.throws(() => surgeryModels(request(upcycle), library), /no separate preview/u);
  assert.throws(() => surgeryModels(request({ ...upcycle, topK: 8 }, "build"), library), /Top-K/u);
  const asked = request(upcycle, "build");
  assert.deepEqual(buildSurgeryConfig(asked, surgeryModels(asked, library), "/models/u"), { kind: "upcycle", preview: false, out: "/models/u", model: "/models/a", experts: 4, topK: 1, routerInit: "dense", data: "/rows.jsonl", steps: 100, maxLength: 128 });
});
