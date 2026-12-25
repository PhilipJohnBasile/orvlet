// specs/revision-readiness.md: fail-closed readiness for an exact revision (the blueprint's gate cases).
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import { readinessReport, recordIngestionReceipt } from "../packages/shared/src/revision-readiness.ts";

const CURRENT = "b".repeat(40);
const OLD = "a".repeat(40);
const sys = (sourceSha: string) => ({ writer: "system" as const, verified: true, sourceSha });

function base() {
  const graph = new GraphMemory();
  graph.upsertNode("pr:1", "PullRequest", "Gate PR", {}, sys(CURRENT));
  return graph;
}
function green(graph: GraphMemory, sha = CURRENT) {
  graph.upsertNode(`run:${sha}`, "WorkflowRun", "Build and Test", { status: "completed", conclusion: "success" }, sys(sha));
  graph.addEdge("pr:1", "VALIDATED_BY", `run:${sha}`, {}, sys(sha));
}

test("green validation without a complete ingestion receipt fails closed", () => {
  const graph = base();
  green(graph);
  const report = readinessReport(graph, "pr:1", CURRENT);
  assert.equal(report.ready, false);
  assert.equal(report.safeToClaimCurrentValidation, false);
  assert.deepEqual(report.reasons, ["no complete verified ingestion receipt for this exact revision"]);
});

test("a complete current receipt and green validation clear it", () => {
  const graph = base();
  green(graph);
  recordIngestionReceipt(graph, "pr:1", CURRENT, { complete: true, endpoints: {} });
  const report = readinessReport(graph, "pr:1", CURRENT);
  assert.equal(report.ready, true);
  assert.deepEqual(report.reasons, []);
});

test("an incomplete receipt, a stale receipt and stale validation each keep it closed", () => {
  const incomplete = base();
  green(incomplete);
  recordIngestionReceipt(incomplete, "pr:1", CURRENT, { complete: false, endpoints: { comments: { complete: false, reason: "page_limit" } } });
  assert.equal(readinessReport(incomplete, "pr:1", CURRENT).ready, false);
  const staleReceipt = base();
  green(staleReceipt);
  recordIngestionReceipt(staleReceipt, "pr:1", OLD, { complete: true });
  const staleReport = readinessReport(staleReceipt, "pr:1", CURRENT);
  assert.deepEqual(staleReport.currentIngestionReceipts, []);
  assert.equal(staleReport.ready, false);
  const staleRun = base();
  green(staleRun, OLD);
  recordIngestionReceipt(staleRun, "pr:1", CURRENT, { complete: true });
  const runReport = readinessReport(staleRun, "pr:1", CURRENT);
  assert.deepEqual(runReport.currentValidation, []);
  assert.equal(runReport.ingestionComplete, true);
  assert.equal(runReport.ready, false);
  assert.ok(runReport.reasons.some((reason) => /another revision/u.test(reason)));
});

test("a current blocker keeps it closed even with complete green evidence", () => {
  const graph = base();
  green(graph);
  recordIngestionReceipt(graph, "pr:1", CURRENT, { complete: true });
  graph.upsertNode("gate:approval", "Failure", "workflow approval required", {}, sys(CURRENT));
  graph.addEdge("pr:1", "BLOCKED_BY", "gate:approval", {}, sys(CURRENT));
  const report = readinessReport(graph, "pr:1", CURRENT);
  assert.equal(report.safeToClaimCurrentValidation, true);
  assert.equal(report.ready, false);
  assert.deepEqual(report.reasons, ["blocked by gate:approval"]);
});

test("a model can never satisfy the gate: its receipt and run are unverified", () => {
  const graph = new GraphMemory();
  graph.upsertNode("pr:1", "PullRequest", "Gate PR", {}, { sourceSha: CURRENT });
  graph.upsertNode("run:fake", "WorkflowRun", "Looks green", { status: "completed", conclusion: "success" }, { sourceSha: CURRENT, verified: true });
  graph.addEdge("pr:1", "VALIDATED_BY", "run:fake", {}, { sourceSha: CURRENT, verified: true });
  graph.upsertNode("ingestion:fake", "IngestionReceipt", "Ingestion complete", { complete: true }, { sourceSha: CURRENT, verified: true });
  graph.addEdge("pr:1", "INGESTED_WITH", "ingestion:fake", {}, { sourceSha: CURRENT, verified: true });
  const report = readinessReport(graph, "pr:1", CURRENT);
  assert.equal(graph.getNode("run:fake")?.verified, false);
  assert.equal(report.ready, false);
  assert.throws(() => readinessReport(graph, "missing", CURRENT), /subject not found/u);
});
