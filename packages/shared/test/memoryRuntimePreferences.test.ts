// Run with: pnpm exec tsx --test packages/shared/test/memoryRuntimePreferences.test.ts
// specs/memory-auto-recall.md, "Settings and protocol": the local Host and the remote-workspace Host
// derive the memory runtime preferences they send to new tasks with this one function. Workspace
// Memory is off unless the user turned it on; automatic recall is on unless the user turned it off.
import assert from "node:assert/strict";
import test from "node:test";
import { memoryRuntimePreferencesFromSettings, orvletSessionRuntimePreferencesResultSchema } from "../src/index.js";

test("memory is on only when chosen; automatic recall is on unless turned off", () => {
  assert.deepEqual(memoryRuntimePreferencesFromSettings({}), { memoryEnabled: false, memoryAutoRecallEnabled: true });
  assert.deepEqual(memoryRuntimePreferencesFromSettings({ memoryEnabled: true }), { memoryEnabled: true, memoryAutoRecallEnabled: true });
  assert.deepEqual(
    memoryRuntimePreferencesFromSettings({ memoryEnabled: true, memoryAutoRecallEnabled: false }),
    { memoryEnabled: true, memoryAutoRecallEnabled: false },
  );
  assert.deepEqual(
    memoryRuntimePreferencesFromSettings({ memoryEnabled: false, memoryAutoRecallEnabled: true }),
    { memoryEnabled: false, memoryAutoRecallEnabled: true },
    "the agent only enables recall while memory itself is on",
  );
  // Only an explicit boolean counts: a malformed stored value never turns memory on or recall off.
  assert.deepEqual(
    memoryRuntimePreferencesFromSettings({ memoryEnabled: "yes" as never, memoryAutoRecallEnabled: "off" as never }),
    { memoryEnabled: false, memoryAutoRecallEnabled: true },
  );
});

test("the derived preferences are valid runtime preferences", () => {
  for (const settings of [{}, { memoryEnabled: true, memoryAutoRecallEnabled: false }]) {
    const parsed = orvletSessionRuntimePreferencesResultSchema.safeParse({
      nativeSearchEnhancementsEnabled: true,
      ...memoryRuntimePreferencesFromSettings(settings),
    });
    assert.equal(parsed.success, true);
  }
});
