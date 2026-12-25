// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 1551 (specs/evidence-graph.md): the task evidence projection over schema-valid repair
// receipts, the workspace's Git observation and project memory files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { projectTaskEvidence } from "../packages/shared/src/evidence-graph-projection.ts";
import { evaluateReadiness, buildEvidenceGraph } from "../packages/shared/src/evidence-graph.ts";
import { repairReceiptId, repairReceiptSchema, type RepairReceipt, type RepairSourceObservation } from "../packages/shared/src/repair-receipts.ts";

const REV = "a".repeat(40);
const NEXT = "c".repeat(40);
const RUN = "00000000-0000-4000-8000-000000000001";
const RUN2 = "00000000-0000-4000-8000-000000000002";
const hashText = (text: string) => createHash("sha256").update(text).digest("hex");
const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };
const owner = { logEpoch: "epoch-1", branchGeneration: 0 };

function source(revision: string | null, dirty: boolean | null, at = 1000): RepairSourceObservation {
  return { observedAt: at, revision, dirty, changes: dirty ? [{ path: "src/a.ts", status: "modified", source: "unstaged" }] : [], changesTruncated: false, unavailable: ["Git observations do not fingerprint the complete source tree or dirty file bytes."], sourceDigest: null };
}

const stage = (status: "passed" | "failed" | "not-run", outputTail = status === "passed" ? "ok\n" : "boom\n") =>
  status === "not-run"
    ? { name: "test", command: "npm test", status, exitCode: null, durationMs: null, outputTail: "", stdoutTail: null, stderrTail: null, outputTruncated: false, stdoutTruncated: null, stderrTruncated: null, tool: null }
    : { name: "test", command: "npm test", status, exitCode: status === "passed" ? 0 : 1, durationMs: 12, outputTail, stdoutTail: outputTail, stderrTail: "", outputTruncated: false, stdoutTruncated: false, stderrTruncated: false, tool: null };

function started(runId = RUN, sessionId = "task-1", ws = workspace): RepairReceipt {
  return repairReceiptSchema.parse({ version: 1, kind: "started", id: repairReceiptId(sessionId, runId, "started"), runId, sessionId, workspace: ws, owner, observedAt: 100, iteration: 0, prompt: "fix it", maxIterations: 3, check: { command: "npm test", timeoutMs: 60000, stages: [{ name: "test", command: "npm test" }] } });
}

function checked(input: { iteration: number; status: "passed" | "failed" | "not-run"; before: RepairSourceObservation; after: RepairSourceObservation; at: number; runId?: string; sessionId?: string; ws?: typeof workspace & { workspaceIdentity?: string } }): RepairReceipt {
  const runId = input.runId ?? RUN;
  const sessionId = input.sessionId ?? "task-1";
  return repairReceiptSchema.parse({
    version: 1, kind: "checked", id: repairReceiptId(sessionId, runId, `checked:${input.iteration}`), runId, sessionId, workspace: input.ws ?? workspace, owner,
    observedAt: input.at, iteration: input.iteration, phase: input.iteration === 0 ? "initial" : "after-turn",
    sourceBefore: input.before, sourceAfter: input.after, stages: [stage(input.status)],
  });
}

describe("task evidence projection", () => {
  it("is ready only with a passed, clean, current-revision receipt for every declared check", () => {
    const result = projectTaskEvidence({
      taskId: "task-1", workspacePath: "/repo",
      receipts: [started(), checked({ iteration: 0, status: "failed", before: source(REV, false), after: source(REV, false), at: 200 }), checked({ iteration: 1, status: "passed", before: source(REV, false), after: source(REV, false), at: 300 })],
      source: source(REV, false), memory: [{ name: "decision-auth.md", updatedAt: 50 }], hashText,
    });
    assert.deepEqual(result.requiredChecks, ["test"]);
    assert.equal(result.readiness.ready, true, JSON.stringify(result.readiness.blockers));
    assert.equal(result.readiness.authorizesTools, false);
    const receipts = result.nodes.filter((node) => node.authority === "deterministic_receipt");
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0]!.supersededBy, receipts[1]!.id, "the failed receipt is superseded, not deleted");
    assert.equal(receipts[1]!.logHash, `sha256:${hashText("ok\n")}`);
    const memory = result.nodes.find((node) => node.id === "memory:decision-auth.md");
    assert.equal(memory?.authority, "model_assertion");
  });

  it("separates the executed revision from the trusted validated revision", () => {
    // Uncommitted changes during the check: executed is HEAD, trusted is absent.
    const dirty = projectTaskEvidence({
      taskId: "task-1", workspacePath: "/repo",
      receipts: [started(), checked({ iteration: 1, status: "passed", before: source(REV, true), after: source(REV, true), at: 300 })],
      source: source(REV, true), memory: [], hashText,
    });
    const node = dirty.nodes.find((entry) => entry.kind === "validation")!;
    assert.equal(node.executedSha, REV);
    assert.equal(node.trustedValidatedSha, null);
    assert.equal(dirty.readiness.ready, false);
    const codes = dirty.readiness.blockers.map((blocker) => blocker.code).sort();
    assert.deepEqual(codes, ["unresolved_blocker", "untrusted_validation_sha", "unverified_enumeration"]);
    // HEAD moved during the check: no executed revision either.
    const moved = projectTaskEvidence({
      taskId: "task-1", workspacePath: "/repo",
      receipts: [started(), checked({ iteration: 1, status: "passed", before: source(REV, false), after: source(NEXT, false), at: 300 })],
      source: source(NEXT, false), memory: [], hashText,
    });
    assert.equal(moved.nodes.find((entry) => entry.kind === "validation")!.executedSha, null);
    assert.ok(moved.readiness.blockers.some((blocker) => blocker.code === "untrusted_validation_sha"));
  });

  it("a receipt for an older revision is stale after a new commit", () => {
    const result = projectTaskEvidence({
      taskId: "task-1", workspacePath: "/repo",
      receipts: [started(), checked({ iteration: 1, status: "passed", before: source(REV, false), after: source(REV, false), at: 300 })],
      source: source(NEXT, false, 400), memory: [], hashText,
    });
    assert.deepEqual(result.readiness.blockers.map((blocker) => blocker.code), ["stale_receipt"]);
  });

  it("no declared check is never ready, and a not-run stage is unjudged", () => {
    const none = projectTaskEvidence({ taskId: "task-1", workspacePath: "/repo", receipts: [], source: source(REV, false), memory: [{ name: "m.md", updatedAt: 1 }], hashText });
    assert.equal(none.readiness.ready, false);
    assert.deepEqual(none.readiness.blockers.map((blocker) => blocker.code), ["no_required_checks"]);
    const unrun = projectTaskEvidence({
      taskId: "task-1", workspacePath: "/repo",
      receipts: [started(), checked({ iteration: 1, status: "not-run", before: source(REV, false), after: source(REV, false), at: 300 })],
      source: source(REV, false), memory: [], hashText,
    });
    const codes = unrun.readiness.blockers.map((blocker) => blocker.code).sort();
    assert.deepEqual(codes, ["hash_gap", "partial_enumeration", "unjudged_receipt"]);
  });

  it("receipts of another task or workspace identity are left out, never merged, even on the same path", () => {
    const remoteWs = { workspacePath: "/repo", workspaceIdentity: "ssh://host/repo", workspaceKey: "ssh://host/repo" };
    const result = projectTaskEvidence({
      taskId: "task-1", workspacePath: "/repo",
      receipts: [started(), checked({ iteration: 1, status: "passed", before: source(REV, false), after: source(REV, false), at: 300, ws: remoteWs, runId: RUN2 }), checked({ iteration: 1, status: "passed", before: source(REV, false), after: source(REV, false), at: 300, sessionId: "task-2", runId: RUN2 })],
      source: source(REV, false), memory: [], hashText,
    });
    assert.equal(result.foreignReceipts, 2);
    assert.deepEqual(result.readiness.blockers.map((blocker) => blocker.code), ["missing_receipt"]);
  });

  it("a model assertion that claims a check passed cannot satisfy it", () => {
    const { graph } = buildEvidenceGraph([
      { id: "claim", kind: "validation", authority: "model_assertion", revision: REV, observedAt: 1, workspacePath: "/repo", check: "test", status: "passed", sha: { executed: REV, trustedValidated: REV }, logHash: "sha256:x", enumeration: { verified: true, complete: true } },
    ], []);
    const readiness = evaluateReadiness(graph, { currentRevision: REV, requiredChecks: ["test"] });
    assert.deepEqual(readiness.blockers.map((blocker) => blocker.code).sort(), ["missing_receipt", "unverified_authority"]);
  });
});
