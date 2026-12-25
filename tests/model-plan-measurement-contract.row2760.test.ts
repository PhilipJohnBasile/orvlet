import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineModelDetailsSchema } from "../packages/shared/src/orvlet-engine.ts";
const point = { source: "huggingface", repository: "owner/model", revision: "a".repeat(40), variant: "model.gguf",
  contextTokens: 512, kvBits: 16, budgetBytes: 8 * 1024 ** 3, residency: "resident", tokensPerSecond: 25,
  promptTokens: 24, outputTokens: 32, visibleOutputCharacters: 20, cachePolicy: "fresh_kv", requestResidency: "resident", measuredAt: "2026-11-18T00:00:00Z", machine: "Apple M5 Max" };
const details = { source: "huggingface", id: "owner/model", revision: "a".repeat(40), format: "gguf", gated: "false",
  license: { id: "apache-2.0", category: "permissive", requiresAcceptance: false, summary: "Permissive" },
  files: [], totalBytes: 10, variants: [], capabilities: [] };
const valid = (points: unknown) => orvletEngineModelDetailsSchema.safeParse({ ...details, measuredPlanSpeeds: points }).success;
test("details measurement boundary rejects malformed provenance and conditions", () => {
  assert.equal(valid([point]), true);
  for (const bad of [{ tokensPerSecond: Infinity }, { tokensPerSecond: 0 }, { budgetBytes: -1 }, { revision: "main" },
    { cachePolicy: "unknown" }, { residency: "unknown" }, { contextTokens: 0 }, { kvBits: 3 }, { arbitraryPath: "/tmp/x" }]) {
    assert.equal(valid([{ ...point, ...bad }]), false, JSON.stringify(bad));
  }
  assert.equal(valid(Array.from({ length: 33 }, () => point)), false);
  assert.equal(valid(undefined), true);
});
