// Row 2966: the graph memory core. The first group ports the blueprint's regression suite (exact-head validation,
// stale evidence after the head moves, blocker beats a stale receipt, supersession); the rest cover the trust rule,
// authority, forgetting, bounded bundles and snapshots.
import assert from "node:assert/strict";
import test from "node:test";
import { authorityClass, GraphMemory } from "../packages/shared/src/graph-memory.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const sys = { writer: "system" as const, verified: true };

test("exact-head validation: a verified successful run at the current revision validates the pull request", () => {
  const g = new GraphMemory();
  g.upsertNode("pr:1", "PullRequest", "Exact head", {}, { ...sys, sourceSha: NEW });
  g.upsertNode("run:current", "WorkflowRun", "Build and Test", { status: "completed", conclusion: "success" }, { ...sys, sourceSha: NEW });
  g.addEdge("pr:1", "VALIDATED_BY", "run:current", {}, { ...sys, sourceSha: NEW });
  assert.equal(g.currentValidation("pr:1", NEW).length, 1);
});

test("stale validation after the head moves is stale and no longer validates", () => {
  const g = new GraphMemory();
  g.upsertNode("pr:2", "PullRequest", "Head moved", {}, { ...sys, sourceSha: NEW });
  g.upsertNode("run:old", "WorkflowRun", "Old success", { conclusion: "success" }, { ...sys, sourceSha: OLD });
  g.addEdge("pr:2", "VALIDATED_BY", "run:old", {}, { ...sys, sourceSha: OLD });
  assert.deepEqual(g.staleEvidence("pr:2", NEW).map((n) => n.id), ["run:old"]);
  assert.deepEqual(g.currentValidation("pr:2", NEW), []);
});

test("a current blocker ranks before a stale receipt in the bundle", () => {
  const g = new GraphMemory();
  g.upsertNode("pr:3", "PullRequest", "Merge question", {}, { ...sys, sourceSha: NEW });
  g.upsertNode("gate:approval", "Failure", "Build and Test action required", { conclusion: "action_required" }, { ...sys, sourceSha: NEW });
  g.addEdge("pr:3", "BLOCKED_BY", "gate:approval", {}, { ...sys, sourceSha: NEW });
  g.upsertNode("run:old", "WorkflowRun", "Old successful validation", { conclusion: "success" }, { ...sys, sourceSha: OLD });
  g.addEdge("pr:3", "VALIDATED_BY", "run:old", {}, { ...sys, sourceSha: OLD });
  const bundle = g.evidenceBundle("pr:3", { currentSha: NEW });
  assert.deepEqual(bundle.nodes.map((n) => n.id).slice(0, 3), ["pr:3", "gate:approval", "run:old"]);
  assert.equal(bundle.nodes.find((n) => n.id === "run:old")?.freshness, "stale");
});

test("supersession keeps both versions, drops the old claim from the default context and refuses cycles", () => {
  const g = new GraphMemory();
  g.upsertNode("pr:4", "PullRequest", "Policy", {}, { ...sys, sourceSha: NEW });
  g.upsertNode("decision:old", "Decision", "Use legacy cache policy", {}, { writer: "user", verified: true });
  g.upsertNode("decision:new", "Decision", "Use the revision-bound cache policy", {}, { writer: "user", verified: true });
  g.addEdge("pr:4", "DECIDED", "decision:old", {}, sys);
  g.addEdge("pr:4", "DECIDED", "decision:new", {}, sys);
  const result = g.supersede("decision:old", "decision:new", "newer policy", sys);
  assert.equal(result.active.activeId, "decision:new");
  const bundle = g.evidenceBundle("pr:4", { currentSha: NEW });
  assert.ok(!bundle.nodes.some((n) => n.id === "decision:old"), "the superseded decision leaves the default context");
  assert.deepEqual(bundle.suppressedSuperseded.map((s) => s.id), ["decision:old"]);
  assert.ok(g.getNode("decision:old"), "the history is kept");
  assert.throws(() => g.supersede("decision:new", "decision:old"), /cycle/u);
  assert.throws(() => g.supersede("pr:4", "decision:new"), /limited to temporal/u);
});

test("a model never verifies its own writes; a system or user writer can", () => {
  const g = new GraphMemory();
  const claimed = g.upsertNode("claim:1", "Claim", "Tests pass", {}, { writer: "model", verified: true });
  assert.equal(claimed.verified, false);
  assert.equal(claimed.downgraded, true);
  assert.equal(authorityClass(claimed), "asserted");
  const unasked = g.upsertNode("claim:2", "Claim", "Maybe", {});
  assert.equal(unasked.writer, "model", "the default writer is the model");
  assert.equal(unasked.downgraded, false);
  const receipt = g.upsertNode("run:1", "WorkflowRun", "CI", {}, { writer: "system", verified: true });
  assert.equal(authorityClass(receipt), "deterministic_receipt");
  g.upsertNode("pr:5", "PullRequest", "PR", {});
  const edge = g.addEdge("pr:5", "VALIDATED_BY", "run:1", {}, { writer: "model", verified: true });
  assert.equal(edge.verified, false, "a model cannot verify an edge either");
});

test("explain says where a memory came from; forget refuses verified evidence without an override", () => {
  const g = new GraphMemory();
  g.upsertNode("claim:9", "Claim", "Cache TTL is 300", {}, { writer: "user", verified: true, source: "config/cache.json", sourceSha: NEW });
  g.upsertNode("note:1", "Memory", "scratch", {});
  g.addEdge("note:1", "ABOUT", "claim:9", {}, {});
  const e = g.explain("claim:9");
  assert.equal(e.node.source, "config/cache.json");
  assert.equal(e.authority, "verified_source_object");
  assert.equal(e.incoming.length, 1);
  assert.throws(() => g.forget("claim:9"), /verified/u);
  assert.deepEqual(g.forget("claim:9", { allowVerified: true }), { deleted: true, removed: { edges: 1, embedding: false } });
  assert.equal(g.getNode("claim:9"), null);
  assert.deepEqual(g.forget("missing"), { deleted: false, reason: "not_found" });
});

test("bundles are bounded, search and semantic search find nodes, and a snapshot restores the same graph", () => {
  const g = new GraphMemory({ now: () => "2026-11-01T00:00:00.000Z" });
  g.upsertNode("pr:6", "PullRequest", "Large history", {}, { ...sys, sourceSha: NEW });
  for (let i = 0; i < 60; i += 1) {
    g.upsertNode(`n:${i}`, "Memory", `topic${i % 3} note number ${i}`, { text: "x".repeat(80) });
    g.addEdge("pr:6", "MENTIONS", `n:${i}`);
    g.upsertEmbedding(`n:${i}`, [i % 3 === 0 ? 1 : 0, i % 3 === 1 ? 1 : 0, 1]);
  }
  const bundle = g.evidenceBundle("pr:6", { currentSha: NEW, maxChars: 1500, query: "topic2" });
  assert.ok(bundle.usedChars <= 1500 + 400 && bundle.truncated);
  assert.equal(bundle.nodes[0]?.id, "pr:6");
  assert.ok(g.search("topic1 note", 5).every((n) => n.label.includes("topic1")));
  assert.equal(g.semanticSearch([1, 0, 0], 3).every((r) => r.node.label.startsWith("topic0")), true);
  const restored = GraphMemory.restore(JSON.parse(JSON.stringify(g.snapshot())));
  assert.deepEqual(restored.size, g.size);
  assert.deepEqual(restored.evidenceBundle("pr:6", { currentSha: NEW, maxChars: 1500, query: "topic2" }), bundle);
});
