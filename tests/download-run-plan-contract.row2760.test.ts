import assert from "node:assert/strict";
import test from "node:test";
import { hostOrvletEngineRequestSchema } from "../packages/shared/src/orvlet-engine.ts";
test("download intent crosses the strict request boundary without paths or invalid execution fields", () => {
  const runPlan = { revision: "a".repeat(40), variant: "model.gguf", contextTokens: 4096, budgetBytes: 32 * 1024 ** 3, expectedResidency: "resident" };
  const request = { type: "orvlet-engine-request", requestId: "00000000-0000-0000-0000-000000000000", operation: "startDownload", source: "huggingface", repository: "owner/model", format: "gguf", variant: "model.gguf", runPlan };
  assert.deepEqual(hostOrvletEngineRequestSchema.parse(request).runPlan, runPlan);
  for (const bad of [{ contextTokens: 0 }, { contextTokens: 1.5 }, { budgetBytes: 0 }, { revision: "main" },
    { expectedResidency: "unknown" }, { outputPath: "/tmp/injected" }]) {
    assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, runPlan: { ...runPlan, ...bad } }).success, false);
  }
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, runPlan: undefined }).success, true);
});
