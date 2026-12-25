// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-diversify.test.ts
// specs/agent-memory.md, "Redundancy-aware selection": a distinct memory replaces a paraphrase of one
// already chosen, by embedding cosine and by word overlap, in MemoryRecall and automatic recall.
import assert from "node:assert/strict";
import test from "node:test";
import { selectAutoRecallMemories } from "../src/memory/auto-recall.ts";
import { diversifyRankedMemories } from "../src/memory/diversify.ts";
import { rankMemories } from "../src/memory/ranking.ts";
import type { MemoryRecord } from "../src/memory/record.ts";

const NOW = Date.UTC(2026, 9, 29);
function record(partial: Partial<MemoryRecord> & { name: string }): MemoryRecord {
  return { description: "", layer: "semantic", layerExplicit: false, salience: 0.5, body: "", updatedAtMs: NOW, author: "model", pinApprovedByUser: false, ...partial };
}

const records = [
  record({ name: "deploy-order", description: "Deploy staging before production", body: "Always deploy to staging first, then deploy to production after the smoke tests pass." }),
  record({ name: "deploy-order-copy", description: "Deploy staging before production always", body: "Always deploy to staging first, then deploy to production after smoke tests pass." }),
  record({ name: "rollback-plan", description: "Deploy rollback for production", body: "When a deploy to production fails, restore the previous build that ran on staging within minutes." }),
];
const query = "deploy staging production";

test("by word overlap a distinct memory replaces a paraphrase", () => {
  const ranked = rankMemories({ records, query, usage: {}, nowMs: NOW, limit: 10 });
  assert.deepEqual(ranked.slice(0, 2).map((entry) => entry.record.name).sort(), ["deploy-order", "deploy-order-copy"], "plain ranking takes both paraphrases");
  const picked = diversifyRankedMemories({ ranked, limit: 2 });
  assert.deepEqual(picked.map((entry) => entry.record.name), [ranked[0]!.record.name, "rollback-plan"]);
  assert.deepEqual(diversifyRankedMemories({ ranked, limit: 2 }), picked, "deterministic");
  assert.equal(diversifyRankedMemories({ ranked, limit: 3 }).length, 3, "a limit that covers everything returns everything");
  assert.deepEqual(diversifyRankedMemories({ ranked, limit: 0 }), []);
});

test("by embedding cosine a distinct memory replaces a paraphrase, even without shared words", () => {
  const items = [
    record({ name: "alpha", body: "ship deploy" }),
    record({ name: "beta", body: "ship deploy" }),
    record({ name: "gamma", body: "ship deploy" }),
  ];
  const ranked = rankMemories({ records: items, query: "ship deploy", usage: {}, nowMs: NOW, limit: 10 });
  assert.equal(ranked.length, 3);
  const vectors = new Map<string, number[]>([
    ["alpha", [1, 0]],
    ["beta", [0.99, 0.1]],
    ["gamma", [0, 1]],
  ]);
  const picked = diversifyRankedMemories({ ranked, limit: 2, vectors });
  assert.deepEqual(picked.map((entry) => entry.record.name), ["alpha", "gamma"]);
});

test("automatic recall adds the distinct memory instead of the paraphrase", () => {
  const picked = selectAutoRecallMemories({
    records,
    message: "How do we deploy to staging and production?",
    similarities: null,
    usage: {},
    nowMs: NOW,
    excludeNames: new Set(),
    limit: 2,
  });
  const names = picked.map((entry) => entry.record.name);
  assert.equal(names.length, 2);
  assert.ok(names.includes("rollback-plan"), `got ${names.join(",")}`);
});
