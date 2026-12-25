// specs/judgment-packs.md: the packs load on demand, idempotently, and are usable as souls.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import { JUDGMENT_PACKS, listJudgmentPacks, loadJudgmentPack } from "../packages/shared/src/judgment-packs.ts";
import { createProject } from "../packages/shared/src/project-brain.ts";
import { evaluateAgainstSoul, mountedCriteria } from "../packages/shared/src/soul-canons.ts";

test("the packs ship, each validated by the soul canon rules, and none is loaded until asked", () => {
  const slugs = JUDGMENT_PACKS.map((pack) => pack.slug);
  assert.deepEqual(slugs.slice(0, 3), ["core", "fullstack", "security"]);
  const graph = new GraphMemory();
  const listing = listJudgmentPacks(graph);
  assert.ok(listing.every((entry) => !entry.loaded && entry.criteria >= 6 && entry.evidenceRequired >= 1));
  assert.equal(graph.size.nodes, 0, "listing loads nothing");
  for (const pack of JUDGMENT_PACKS) loadJudgmentPack(graph, pack.slug);
  assert.ok(listJudgmentPacks(graph).every((entry) => entry.loaded));
});

test("loading is idempotent and mounting is explicit; an unknown pack names the available ones", () => {
  const graph = new GraphMemory();
  createProject(graph, "Orvlet", { projectId: "p1" });
  const first = loadJudgmentPack(graph, "core", { mountOn: "p1" });
  assert.deepEqual([first.created, first.mounted], [true, true]);
  const again = loadJudgmentPack(graph, "core");
  assert.deepEqual([again.created, again.mounted], [false, false]);
  assert.equal(mountedCriteria(graph, "p1").versions[0]?.ref, "core@1.0.0");
  assert.throws(() => loadJudgmentPack(graph, "poetry"), /unknown judgment pack: poetry \(available: core, fullstack, security[^)]*\)/u);
  assert.throws(() => loadJudgmentPack(graph, "security", { mountOn: "nope" }), /mount target not found/u);
});

test("a loaded pack judges work: its grounded-claims criterion needs verified evidence, so a bare pass is not enough", () => {
  const graph = new GraphMemory();
  createProject(graph, "Orvlet", { projectId: "p1" });
  loadJudgmentPack(graph, "core", { mountOn: "p1" });
  graph.upsertNode("pr1", "PullRequest", "Change", {}, { writer: "system", verified: true });
  const unproved = evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "claims-grounded", status: "pass" }], { persist: false });
  assert.equal(unproved.criteria.find((item) => item.key.endsWith("/claims-grounded"))?.effectiveStatus, "unknown");
  assert.notEqual(unproved.overallStatus, "passed");
  graph.upsertNode("run1", "WorkflowRun", "CI", { conclusion: "success" }, { writer: "system", verified: true });
  const proved = evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "claims-grounded", status: "pass", evidenceIds: ["run1"] }], { persist: false });
  assert.equal(proved.criteria.find((item) => item.key.endsWith("/claims-grounded"))?.effectiveStatus, "pass");
});

