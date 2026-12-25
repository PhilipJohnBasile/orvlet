// Run: pnpm exec tsx --test packages/shared/test/memoryPressure.row2773.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  createMemoryPressureTracker,
  describeMemoryWarning,
  isMemoryCritical,
  MEMORY_WARNING_COOLDOWN_MS,
} from "../src/memoryPressure.ts";

const GB = 1024 * 1024; // kilobytes in a gigabyte
const consumers = [
  { name: "Orvlet host or agent", bytes: 6 * 1024 ** 3 },
  { name: "Graphics", bytes: 800 * 1024 ** 2 },
  { name: "Orvlet window", bytes: 300 * 1024 ** 2 },
  { name: "Orvlet main", bytes: 100 * 1024 ** 2 },
];

test("critical means under 8% free or under 1 GiB free; plenty of memory is not critical", () => {
  assert.equal(isMemoryCritical({ totalKb: 32 * GB, freeKb: 2 * GB }), true, "6% free");
  assert.equal(isMemoryCritical({ totalKb: 8 * GB, freeKb: 0.9 * GB }), true, "under 1 GiB");
  assert.equal(isMemoryCritical({ totalKb: 32 * GB, freeKb: 8 * GB }), false);
  assert.equal(isMemoryCritical({ totalKb: 0, freeKb: 0 }), false, "no reading is not a warning");
});

test("the warning names the three biggest consumers and what to do", () => {
  const warning = describeMemoryWarning({ totalKb: 32 * GB, freeKb: 1.5 * GB, consumers });
  assert.equal(warning.title, "Memory is running low");
  assert.match(warning.body, /Only 1\.5 GB of memory is free\./);
  assert.match(warning.body, /Biggest: Orvlet host or agent 6\.0 GB, Graphics 800 MB, Orvlet window 300 MB\./);
  assert.ok(!warning.body.includes("Orvlet main"), "only the top three are named");
  assert.match(warning.body, /unload a model on the Local models page/);
});

test("one warning per episode: repeats wait for the cooldown, recovery ends the episode", () => {
  const tracker = createMemoryPressureTracker();
  const low = { totalKb: 32 * GB, freeKb: 1.5 * GB, consumers };
  const fine = { totalKb: 32 * GB, freeKb: 20 * GB, consumers };
  const slightlyBetter = { totalKb: 32 * GB, freeKb: 3 * GB, consumers };
  const t0 = 1_000_000;
  assert.ok(tracker.observe(low, t0), "first critical reading warns");
  assert.equal(tracker.observe(low, t0 + 60_000), null, "still critical, inside the cooldown");
  assert.equal(tracker.observe(slightlyBetter, t0 + 120_000), null, "not yet recovered and not critical");
  assert.ok(tracker.observe(low, t0 + MEMORY_WARNING_COOLDOWN_MS + 1), "a long squeeze warns again after the cooldown");
  assert.equal(tracker.observe(fine, t0 + MEMORY_WARNING_COOLDOWN_MS + 60_000), null, "recovery");
  assert.ok(tracker.observe(low, t0 + MEMORY_WARNING_COOLDOWN_MS + 120_000), "a new squeeze after recovery warns at once");
});

// Row 2780: the engine's own ledger drives the offers and the follow-up shows measured before/after.
import { describeMemoryAction, shrunkContextTokens } from "../src/memoryPressure.ts";

const engine = { modelId: "m/flint", modelName: "Flint", weightsBytes: 5 * 1024 ** 3, kvCacheBytes: 2 * 1024 ** 3, contextTokens: 32768 };

test("row 2780: a loaded engine model adds unload and shrink offers and names its memory", () => {
  const warning = describeMemoryWarning({ totalKb: 32 * GB, freeKb: 1 * GB, consumers, engine });
  assert.deepEqual(warning.actions, ["unload", "shrink-context"]);
  assert.match(warning.body, /Flint \(5\.0 GB weights, 2\.0 GB context cache\)/u);
  assert.deepEqual(describeMemoryWarning({ totalKb: 32 * GB, freeKb: 1 * GB, consumers }).actions, []);
  assert.deepEqual(describeMemoryWarning({ totalKb: 32 * GB, freeKb: 1 * GB, consumers, engine: { ...engine, contextTokens: 3000 } }).actions, ["unload"]);
});

test("row 2780: shrink halves to 1024 steps and refuses below 2048; the follow-up shows both figures", () => {
  assert.equal(shrunkContextTokens(32768), 16384);
  assert.equal(shrunkContextTokens(4096), 2048);
  assert.equal(shrunkContextTokens(3000), null);
  const done = describeMemoryAction("unload", engine, 1 * GB, 8 * GB);
  assert.match(done.body, /Unloaded Flint\..*1\.0 GB before, 8\.0 GB after/u);
  assert.match(describeMemoryAction("shrink-context", engine, GB, 3 * GB, 16384).body, /16384-token context \(was 32768\)/u);
});
