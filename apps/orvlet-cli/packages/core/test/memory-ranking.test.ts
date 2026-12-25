// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-ranking.test.ts
// Recall ranking and the consolidation plan (specs/agent-memory.md, "Ranking", "Consolidation"),
// plus the store applying a plan on a real folder (merge keeps every line; originals archived).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { mergeMemoryBodies, planMemoryConsolidation } from "../src/memory/consolidation.ts";
import { memoryDecay, rankMemories } from "../src/memory/ranking.ts";
import type { MemoryRecord } from "../src/memory/record.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import { consolidateMemoryStoreIfDue } from "../src/memory/consolidation-apply.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 8, 29);

function record(partial: Partial<MemoryRecord> & { name: string }): MemoryRecord {
  return {
    description: "",
    layer: "semantic",
    layerExplicit: false,
    salience: 0.5,
    body: "",
    updatedAtMs: NOW,
    ...partial,
  };
}

test("BM25 relevance decides first; memories without a query word are not returned", () => {
  const records = [
    record({ name: "deploy-order", description: "Deployment order", body: "Deploy to staging before production." }),
    record({ name: "lint", description: "Lint rules", body: "Run oxlint before commit." }),
    record({ name: "deploy-freeze", description: "Friday freeze", body: "No deploy on Fridays." }),
  ];
  const ranked = rankMemories({ records, query: "staging deploy", usage: {}, nowMs: NOW, limit: 5 });
  assert.deepEqual(ranked.map((entry) => entry.record.name), ["deploy-order", "deploy-freeze"]);
  assert.equal(rankMemories({ records, query: "kubernetes", usage: {}, nowMs: NOW, limit: 5 }).length, 0);
  assert.equal(rankMemories({ records, query: "", usage: {}, nowMs: NOW, limit: 2 }).length, 2, "empty query lists by strength");
});

test("salience and layer boost order equally relevant memories; pinned beats semantic", () => {
  const body = "Use the design tokens for colors.";
  const records = [
    record({ name: "low", body, salience: 0.2 }),
    record({ name: "high", body, salience: 0.9 }),
    record({ name: "pinned", body, salience: 0.5, layer: "pinned" }),
    record({ name: "plain", body, salience: 0.5 }),
  ];
  const names = rankMemories({ records, query: "design tokens", usage: {}, nowMs: NOW, limit: 4 }).map((entry) => entry.record.name);
  assert.deepEqual(names, ["high", "pinned", "plain", "low"]);
});

test("episodic memories decay with a 30-day half-life and recall resets the clock", () => {
  const old = record({ name: "incident", layer: "episodic", updatedAtMs: NOW - 60 * DAY });
  assert.ok(Math.abs(memoryDecay(old, undefined, NOW) - 0.25) < 1e-9);
  assert.equal(memoryDecay(old, { recallCount: 1, lastRecalledAt: NOW }, NOW), 1);
  assert.equal(memoryDecay(record({ name: "fact", updatedAtMs: NOW - 400 * DAY }), undefined, NOW), 1, "semantic never decays");
  const fresh = record({ name: "fresh-incident", layer: "episodic", body: "The build broke on Node upgrade." });
  const stale = record({ name: "stale-incident", layer: "episodic", body: "The build broke on Node upgrade.", updatedAtMs: NOW - 120 * DAY });
  const ranked = rankMemories({ records: [stale, fresh], query: "build broke", usage: {}, nowMs: NOW, limit: 2 });
  assert.deepEqual(ranked.map((entry) => entry.record.name), ["fresh-incident", "stale-incident"]);
});

test("the plan merges near-duplicates of the same type and layer, archives faded episodes, reports conflicts", () => {
  const records = [
    record({ name: "tabs", type: "feedback", body: "Use tabs for indentation in Go files.", salience: 0.4 }),
    record({ name: "tabs-again", type: "feedback", body: "Use tabs for indentation in Go files!", salience: 0.8 }),
    record({ name: "tabs-pinned", type: "feedback", layer: "pinned", body: "Use tabs for indentation in Go files." }),
    record({ name: "tabs-project", type: "project", body: "Use tabs for indentation in Go files." }),
    record({ name: "old-outage", layer: "episodic", salience: 0.3, body: "Outage on the 3rd.", updatedAtMs: NOW - 200 * DAY }),
    record({ name: "recalled-outage", layer: "episodic", salience: 0.3, body: "Outage on the 9th.", updatedAtMs: NOW - 200 * DAY }),
    record({ name: "db-a", type: "decision", description: "Database choice for sessions", body: "SQLite." }),
    record({ name: "db-b", type: "decision", description: "Database choice for sessions store", body: "Postgres." }),
  ];
  const plan = planMemoryConsolidation({
    records,
    usage: { "recalled-outage": { recallCount: 3, lastRecalledAt: NOW - 2 * DAY } },
    nowMs: NOW,
  });
  assert.deepEqual(plan.merges, [{ keep: "tabs-again", merge: ["tabs"] }], "pinned and other types are not merged");
  assert.deepEqual(plan.decayed, ["old-outage"], "a recently recalled episode stays");
  assert.deepEqual(plan.conflicts.map((conflict) => conflict.names), [["db-a", "db-b"]]);
});

test("merged bodies keep every distinct line of every memory", () => {
  const keep = record({ name: "keep", body: "Line one.\nLine two." });
  const other = record({ name: "other", body: "Line two.\nLine three.", updatedAtMs: Date.UTC(2026, 0, 2) });
  assert.equal(mergeMemoryBodies(keep, [other]), "Line one.\nLine two.\n\nMerged from other (2026-01-02):\nLine three.");
});

test("the store applies a plan: merge into the kept file, archive the rest, and record the pass", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-memory-consolidate-"));
  const root = join(base, "memory");
  await mkdir(root, { recursive: true });
  let now = NOW;
  const store = new FileMemoryStore({ fileSystem: new NodeFileSystemAdapter(), rootDir: root, now: () => now });
  try {
    await store.retain({ name: "go-tabs", description: "Go indentation", content: "Use tabs for indentation in Go files.\nRun gofmt.", type: "feedback", salience: 0.8 });
    await store.retain({ name: "go-tabs-2", description: "Go indent", content: "Use tabs for indentation in Go files.\nRun gofmt.\nAlways.", type: "feedback" });
    const result = await consolidateMemoryStoreIfDue(store);
    assert.deepEqual(result?.merged, [{ keep: "go-tabs", archived: ["go-tabs-2"] }]);
    const kept = await readFile(join(root, "go-tabs.md"), "utf8");
    assert.match(kept, /Merged from go-tabs-2 \(\d{4}-\d{2}-\d{2}\):\nAlways\./u);
    assert.deepEqual(await readdir(join(root, "archive")), ["go-tabs-2.md"]);
    assert.doesNotMatch(await readFile(join(root, "MEMORY.md"), "utf8"), /go-tabs-2/u);
    assert.equal(await consolidateMemoryStoreIfDue(store), undefined, "at most once a day");
    now += 25 * 60 * 60 * 1000;
    assert.deepEqual((await consolidateMemoryStoreIfDue(store))?.merged, [], "due again, nothing left to merge");
    const state = await store.readState();
    assert.deepEqual(state.consolidationLog.map((entry) => entry.action), ["merge"]);
    await store.restore("go-tabs-2");
    assert.ok((await readdir(root)).includes("go-tabs-2.md"), "reversible");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
