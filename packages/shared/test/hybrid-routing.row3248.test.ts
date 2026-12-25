import assert from "node:assert/strict";
import test from "node:test";
import { classifyHybridRoute, hybridMachineLoaded } from "../src/hybrid-routing.ts";

for (const classification of ["simple", "complex"] as const) {
  test(`${classification} uses exactly one local classification`, async () => {
    let calls = 0;
    const result = await classifyHybridRoute({ cpuLoadPerCore: 0.1 }, async () => { calls++; return classification; });
    assert.equal(calls, 1);
    assert.equal(result.backend, classification === "simple" ? "local" : "hosted");
    assert.equal(result.classification, classification);
  });
}
for (const load of [{ cpuLoadPerCore: 0.8 }, { cpuLoadPerCore: 0, memoryPressure: 1 }, { cpuLoadPerCore: 0, thermalState: 2 }]) {
  test(`loaded machine bypasses classification: ${JSON.stringify(load)}`, async () => {
    const result = await classifyHybridRoute(load, async () => { assert.fail("Classifier must never run"); });
    assert.equal(result.reason, "machine-loaded->remote-without-local-classification");
    assert.equal(result.classification, "skipped");
    assert.equal(result.backend, "hosted");
  });
}
test("threshold, malformed classification, invalid load and cancellation fail explicitly", async () => {
  assert.equal(hybridMachineLoaded({ cpuLoadPerCore: 0.799 }), false);
  await assert.rejects(classifyHybridRoute({ cpuLoadPerCore: 0 }, async () => "Simple"), /simple or complex/);
  await assert.rejects(classifyHybridRoute({ cpuLoadPerCore: NaN }, async () => "simple"));
  const controller = new AbortController();
  await assert.rejects(classifyHybridRoute({ cpuLoadPerCore: 0 }, async () => { controller.abort(); return "simple"; }, controller.signal), /abort/i);
});
