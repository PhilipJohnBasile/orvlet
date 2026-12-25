// specs/memory-lifecycle.md: hash-chained audit, verified restore points, time travel and audited forgetting.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import {
  appendAudit, createRestorePoint, forgetMemory, pointAsOf, recoverRestorePoint, verifyAudit, verifyRestorePoint, RESTORE_POINT_LIMIT,
  type AuditEvent, type RestorePoint,
} from "../packages/shared/src/memory-lifecycle.ts";

const log3 = () => {
  const log: AuditEvent[] = [];
  appendAudit(log, { actor: "model", action: "upsert", subject: "a", at: "2026-11-01T10:00:00.000Z" });
  appendAudit(log, { actor: "user", action: "forget", subject: "b", data: { why: "private" }, at: "2026-11-01T10:01:00.000Z" });
  appendAudit(log, { actor: "system", action: "ingest", at: "2026-11-01T10:02:00.000Z" });
  return log;
};

test("an intact audit chain verifies; an edited, dropped, reordered or re-linked entry is found", () => {
  const log = log3();
  assert.deepEqual(verifyAudit(log), { ok: true, length: 3 });
  const edited = structuredClone(log);
  edited[1]!.data = { why: "nothing" };
  assert.deepEqual(verifyAudit(edited), { ok: false, brokenAt: 2, reason: "entry content does not match its hash" });
  const dropped = structuredClone(log);
  dropped.splice(1, 1);
  assert.equal(verifyAudit(dropped).ok, false);
  const reordered = [log[0]!, log[2]!, log[1]!];
  assert.equal(verifyAudit(reordered).ok, false);
  const relinked = structuredClone(log);
  relinked[2]!.prev = "f".repeat(64);
  assert.match((verifyAudit(relinked) as { reason: string }).reason, /link/u);
  assert.throws(() => appendAudit([], { actor: "model", action: " " }), /action/u);
});

test("a restore point is checksummed, recovers a separate graph and refuses tampering", () => {
  const graph = new GraphMemory();
  graph.upsertNode("c1", "Claim", "tests pass", {}, { writer: "user" });
  const points: RestorePoint[] = [];
  const point = createRestorePoint(graph, points, "before cleanup", "2026-11-01T10:00:00.000Z");
  graph.forget("c1");
  assert.equal(graph.size.nodes, 0);
  assert.equal(verifyRestorePoint(point), true);
  const recovered = recoverRestorePoint(point);
  assert.equal(recovered.getNode("c1")?.label, "tests pass");
  assert.equal(graph.size.nodes, 0, "recovery does not touch the live graph");
  const tampered = structuredClone(point);
  tampered.snapshot.nodes[0]!.label = "tests fail";
  assert.equal(verifyRestorePoint(tampered), false);
  assert.throws(() => recoverRestorePoint(tampered), /checksum/u);
});

test("time travel opens the latest restore point at or before the time; older history rolls off after the limit", () => {
  const graph = new GraphMemory();
  const points: RestorePoint[] = [];
  graph.upsertNode("n1", "Claim", "first", {}, { writer: "user" });
  createRestorePoint(graph, points, "t1", "2026-11-01T10:00:00.000Z");
  graph.upsertNode("n2", "Claim", "second", {}, { writer: "user" });
  createRestorePoint(graph, points, "t2", "2026-11-01T12:00:00.000Z");
  assert.equal(pointAsOf(points, "2026-11-01T09:00:00.000Z"), null);
  assert.equal(pointAsOf(points, "2026-11-01T11:00:00.000Z")?.label, "t1");
  assert.equal(recoverRestorePoint(pointAsOf(points, "2026-11-01T11:00:00.000Z")!).getNode("n2"), null);
  assert.equal(recoverRestorePoint(pointAsOf(points, "2026-11-01T13:00:00.000Z")!).getNode("n2")?.label, "second");
  assert.throws(() => pointAsOf(points, "yesterday"), /not a time/u);
  for (let index = 0; index < RESTORE_POINT_LIMIT + 3; index += 1) createRestorePoint(graph, points, `p${index}`, `2026-11-02T00:${String(index).padStart(2, "0")}:00.000Z`);
  assert.equal(points.length, RESTORE_POINT_LIMIT);
});

test("forgetting is audited; verified evidence needs an override and a refusal is logged too", () => {
  const graph = new GraphMemory();
  const log: AuditEvent[] = [];
  graph.upsertNode("m1", "Memory", "a private note", {}, { writer: "model" });
  graph.upsertNode("run1", "WorkflowRun", "CI", {}, { writer: "system", verified: true });
  const done = forgetMemory(graph, log, "m1", { actor: "user", reason: "privacy", at: "2026-11-01T10:00:00.000Z" });
  assert.equal(done.deleted, true);
  assert.equal(graph.getNode("m1"), null);
  assert.equal(done.event?.data.reason, "privacy");
  assert.throws(() => forgetMemory(graph, log, "run1", { actor: "model" }), /explicit override/u);
  assert.equal(graph.getNode("run1")?.verified, true);
  assert.equal(log.at(-1)?.action, "forget_refused");
  assert.equal(forgetMemory(graph, log, "run1", { actor: "user", allowVerified: true }).deleted, true);
  assert.deepEqual(forgetMemory(graph, log, "nope", { actor: "user" }), { deleted: false, reason: "not_found" });
  assert.deepEqual(verifyAudit(log), { ok: true, length: 3 });
});
