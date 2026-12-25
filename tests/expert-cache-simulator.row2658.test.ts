// Run with: pnpm exec tsx --test tests/expert-cache-simulator.row2658.test.ts
import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error plain ESM script
import { parseTrace, predictRate, simulate } from "../scripts/simulate-expert-cache.mjs";

const line = (layer: number, ids: number[], misses = 0) => `${layer} 1 0 0 ${misses} ${ids.join(",")} 0`;

test("parses trace lines and de-duplicates a call's ids", () => {
  const calls = parseTrace([line(3, [1, 2, 2, 5], 3), line(4, [7])].join("\n") + "\n");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].ids, [1, 2, 5]);
  assert.equal(calls[0].liveMisses, 3);
  assert.throws(() => parseTrace("bad line"), /Bad trace line/u);
});

test("per-layer LRU replays exactly: capacity 2 over a known sequence", () => {
  // Layer 0 sequence: 1,2,1,3,2,1 with capacity 2 -> miss,miss,hit,miss(evict 2),miss(evict 1),miss(evict 3)
  const calls = parseTrace([1, 2, 1, 3, 2, 1].map((id) => line(0, [id])).join("\n"));
  const result = simulate(calls, { lruPerLayer: 2 });
  assert.deepEqual([result.hits, result.misses], [1, 5]);
  // Layers do not share capacity.
  const two = parseTrace([line(0, [1]), line(1, [1]), line(0, [1]), line(1, [1])].join("\n"));
  assert.deepEqual([simulate(two, { lruPerLayer: 1 }).hits, simulate(two, { lruPerLayer: 1 }).misses], [2, 2]);
});

test("pins turn the most-used experts into hits and an empty cache misses everything", () => {
  const calls = parseTrace([1, 1, 1, 2, 3, 1].map((id) => line(0, [id])).join("\n"));
  assert.equal(simulate(calls, { lruPerLayer: 0 }).misses, 6);
  const pinned = simulate(calls, { lruPerLayer: 0, pins: 1 });
  assert.deepEqual([pinned.hits, pinned.misses, pinned.pinned], [4, 2, 1]);
});

test("one shared pool evicts across layers, as the engine's single slot pool does", () => {
  // Same trace, per-layer capacity 1 keeps each layer's one expert: the last call hits.
  const calls = parseTrace([line(0, [1]), line(1, [1]), line(0, [2]), line(0, [1]), line(1, [1])].join("\n"));
  assert.deepEqual([simulate(calls, { lruPerLayer: 1 }).hits, simulate(calls, { lruPerLayer: 1 }).misses], [1, 4]);
  // A shared pool of 2 holds only two recent (layer, expert) keys, so every call evicts and misses.
  const shared = simulate(calls, { poolSlots: 2 });
  assert.deepEqual([shared.hits, shared.misses, shared.mode, shared.capacity], [0, 5, "pool", 2]);
  assert.deepEqual([simulate(calls, { poolSlots: 0 }).misses, simulate(calls, { poolSlots: 0 }).hits], [5, 0]);
  assert.throws(() => simulate(calls, { poolSlots: -1 }), RangeError);
});

test("one LRU per pool keeps layers of another shape from evicting each other", () => {
  const calls = parseTrace([line(0, [1]), line(0, [2]), line(0, [1]), line(1, [1])].join("\n"));
  const groups = [{ layers: [0], slots: 1 }, { layers: [1], slots: 1 }];
  // Layer 0 cycles through its one slot; layer 1's separate slot keeps its expert.
  assert.deepEqual([simulate(calls, { groups }).hits, simulate(calls, { groups }).misses], [0, 4]);
  assert.equal(simulate(calls, { groups }).mode, "groups");
  // One shared pool of 2 holds both of layer 0's experts, so its repeat is a hit.
  assert.deepEqual([simulate(calls, { poolSlots: 2 }).hits, simulate(calls, { poolSlots: 2 }).misses], [1, 3]);
  assert.throws(() => simulate(calls, { groups: [{ layers: [0, 1], slots: 1 }, { layers: [1], slots: 1 }] }), /two groups/u);
  assert.throws(() => simulate(calls, { groups: [{ layers: [0], slots: 1 }, { layers: [1], slots: 1 }].slice(0, 1) }), /not in any group/u);
});

test("byte tiers: halving the expert size halves miss bytes and raises the predicted rate", () => {
  const base = { misses: 1000, tokens: 100, bandwidthGBps: 6, floorSecondsPerToken: 0.01 };
  const int4 = predictRate({ ...base, expertBytes: 18.9e6 });
  const int2 = predictRate({ ...base, expertBytes: 9.45e6 });
  assert.ok(Math.abs(int2.missBytes * 2 - int4.missBytes) < 1);
  assert.ok(int2.tokensPerSecond > int4.tokensPerSecond);
  assert.throws(() => predictRate({ ...base, expertBytes: 1, tokens: 0 }), RangeError);
});
