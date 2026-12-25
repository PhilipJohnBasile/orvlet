// Fast / deep / comparison model trio plan (specs/model-trio.md, row 2616). No network or disk.
// Run with: pnpm exec tsx --test packages/shared/test/model-trio.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_TRIO_ROLES, modelTrioDownloadRequest, modelTrioEngineModelId, modelTrioProfileConfig, planModelTrio } from "../src/model-trio.js";

const GIB = 1024 ** 3;
const states = (plan: ReturnType<typeof planModelTrio>) => plan.map((entry) => `${entry.role.role}:${entry.state}`);

test("the trio is fast Flint, deep Qwen3.8-Flash-Next and comparison Nanbeige4.3-33B on the Orvlet Engine", () => {
  assert.deepEqual(MODEL_TRIO_ROLES.map((role) => role.role), ["fast", "deep", "comparison"]);
  assert.deepEqual(MODEL_TRIO_ROLES.map((role) => role.repository), [
    "RecursiveSI/flint-int4",
    "mlx-community/Qwen3.8-Flash-Next-4bit",
    "Nanbeige/Nanbeige4.3-33B-4bit",
  ]);
  assert.ok(MODEL_TRIO_ROLES.every((role) => role.runtime === "orvlet-engine" && role.quant.length > 0));
  assert.equal(new Set(MODEL_TRIO_ROLES.map((role) => role.profileName)).size, 3);
});

test("on a 128 GB Mac with nothing downloaded every role is missing; builds on the Mac are ready, never fetched again", () => {
  const empty = { modelIds: [], downloadingRepositories: [], memoryTotalBytes: 128 * GIB };
  assert.deepEqual(states(planModelTrio(empty)), ["fast:missing", "deep:missing", "comparison:missing"]);
  const some = planModelTrio({
    modelIds: ["orvlet/RecursiveSI--flint-int4", "orvlet/Nanbeige--Nanbeige4.3-33B-4bit"],
    downloadingRepositories: ["mlx-community/Qwen3.8-Flash-Next-4bit"],
    memoryTotalBytes: 128 * GIB,
  });
  assert.deepEqual(states(some), ["fast:ready", "deep:downloading", "comparison:ready"]);
});

test("a build in a library root is found by its folder name and its id is used for the profile", () => {
  const plan = planModelTrio({ modelIds: ["library/drive/RecursiveSI--flint-int4"], downloadingRepositories: [], memoryTotalBytes: 128 * GIB });
  assert.equal(plan[0]!.state, "ready");
  assert.equal(plan[0]!.modelId, "library/drive/RecursiveSI--flint-int4");
  assert.equal(modelTrioProfileConfig(plan[0]!.role, "engine", plan[0]!.modelId).modelSelection.modelId, "library/drive/RecursiveSI--flint-int4");
});

test("a Mac without enough memory, or with unreadable memory, fails closed per role", () => {
  const small = planModelTrio({ modelIds: [], downloadingRepositories: [], memoryTotalBytes: 64 * GIB });
  assert.deepEqual(states(small), ["fast:missing", "deep:unavailable", "comparison:missing"]);
  assert.match(small[1]!.reason ?? "", /at least 128 GB .* this Mac has 64 GB/u);
  const unknown = planModelTrio({ modelIds: [], downloadingRepositories: [], memoryTotalBytes: undefined });
  assert.ok(unknown.every((entry) => entry.state === "unavailable"));
});

test("each role's profile binds its engine model, and its download request is a plain Hugging Face MLX fetch", () => {
  const fast = MODEL_TRIO_ROLES[0]!;
  assert.equal(modelTrioEngineModelId(fast.repository), "orvlet/RecursiveSI--flint-int4");
  const config = modelTrioProfileConfig(fast, "engine");
  assert.deepEqual(config.modelSelection, { providerId: "engine", modelId: "orvlet/RecursiveSI--flint-int4" });
  assert.equal(config.name, "Fast");
  assert.deepEqual(modelTrioDownloadRequest(fast), { source: "huggingface", repository: "RecursiveSI/flint-int4", format: "mlx" });
});
