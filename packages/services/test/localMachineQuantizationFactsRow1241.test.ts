import assert from "node:assert/strict";
import test from "node:test";
import { cpus, totalmem } from "node:os";
import { createLocalRuntimeOperations } from "../src/model-provider/providerLocalRuntimeOperations.js";

test("the existing local memory operation reports real local CPU facts without requesting a runtime", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  try {
    const operations = createLocalRuntimeOperations({ candidates: [] });
    const facts = await operations.getLocalMachineMemory();
    assert.equal(facts.totalBytes, totalmem());
    assert.equal(facts.logicalCoreCount, cpus().length || undefined);
    assert.ok(facts.logicalCoreCount === undefined || Number.isSafeInteger(facts.logicalCoreCount));
  } finally {
    globalThis.fetch = original;
  }
});
