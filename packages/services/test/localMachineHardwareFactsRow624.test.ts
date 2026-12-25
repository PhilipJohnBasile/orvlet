// Run with: pnpm exec tsx --test packages/services/test/localMachineHardwareFactsRow624.test.ts
// Ledger row 624: the compatibility ranking's hardware evidence is the local Host's own reading of
// this Mac's platform and processor, read without any request (specs/model-library-multi-hub.md).
import assert from "node:assert/strict";
import test from "node:test";
import { arch, cpus, platform, totalmem } from "node:os";
import { createLocalRuntimeOperations } from "../src/model-provider/providerLocalRuntimeOperations.js";
import { createLocalRuntimeFacadeOperations } from "../src/model-provider/providerLocalRuntimeFacade.js";

test("the machine-facts operation reports this computer's platform and processor locally", async () => {
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  try {
    const operations = createLocalRuntimeOperations({ candidates: [] });
    const facts = await operations.getLocalMachineMemory();
    const { freeDiskBytes, ...memory } = facts;
    assert.deepEqual(memory, {
      totalBytes: totalmem(),
      logicalCoreCount: cpus().length || undefined,
      platform: platform(),
      architecture: arch(),
      ...(cpus()[0]?.model ? { chipName: cpus()[0]!.model } : {}),
    });
    assert.ok(
      freeDiskBytes === undefined || (Number.isSafeInteger(freeDiskBytes) && freeDiskBytes > 0),
      "free disk is a positive byte count when the volume could be read",
    );
    const facade = await createLocalRuntimeFacadeOperations(operations).getLocalMachineMemory();
    const { freeDiskBytes: facadeFreeDiskBytes, ...facadeMemory } = facade;
    assert.deepEqual(facadeMemory, memory);
    assert.ok(
      facadeFreeDiskBytes === undefined || (Number.isSafeInteger(facadeFreeDiskBytes) && facadeFreeDiskBytes > 0),
    );
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("without local runtime operations the facade reports no machine facts instead of guessing", async () => {
  await assert.rejects(createLocalRuntimeFacadeOperations().getLocalMachineMemory(), /not available in this environment/u);
});
