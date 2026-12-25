// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activeDecisions,
  asOf,
  buildEvidenceGraph,
  evaluateReadiness,
  workspaceKey,
  type EvidenceNode,
} from "../packages/shared/src/evidence-graph.ts";

const REV = "a".repeat(40);
const OLD = "b".repeat(40);

function receipt(overrides: Partial<EvidenceNode> = {}): EvidenceNode {
  return {
    id: "r-typecheck",
    kind: "validation",
    authority: "deterministic_receipt",
    revision: REV,
    observedAt: 10,
    workspacePath: "/repo",
    check: "typecheck",
    status: "passed",
    sha: { executed: REV, trustedValidated: REV },
    logHash: "sha256:log",
    enumeration: { verified: true, complete: true },
    ...overrides,
  };
}

function ready(nodes: EvidenceNode[], checks = ["typecheck"]) {
  return evaluateReadiness(buildEvidenceGraph(nodes, []).graph, {
    currentRevision: REV,
    requiredChecks: checks,
  });
}

describe("row1551 evidence graph readiness", () => {
  it("is ready when every required check has a current deterministic receipt", () => {
    const result = ready([receipt()]);
    assert.equal(result.ready, true);
    assert.deepEqual(result.blockers, []);
    assert.equal(result.authorizesTools, false);
  });

  it("never lets a model assertion satisfy a check", () => {
    const result = ready([receipt({ id: "m1", authority: "model_assertion" })]);
    assert.equal(result.ready, false);
    assert.ok(result.blockers.some((b) => b.code === "unverified_authority" && b.nodeId === "m1"));
    assert.ok(result.blockers.some((b) => b.code === "missing_receipt"));
  });

  it("never lets a verified source object satisfy a check", () => {
    const result = ready([receipt({ id: "s1", authority: "verified_source_object" })]);
    assert.equal(result.ready, false);
    assert.ok(result.blockers.some((b) => b.code === "unverified_authority"));
  });

  it("rejects receipts bound only to an older revision as stale", () => {
    const result = ready([receipt({ revision: OLD, sha: { executed: OLD, trustedValidated: OLD } })]);
    assert.equal(result.ready, false);
    assert.deepEqual(
      result.blockers.map((b) => b.code),
      ["stale_receipt"],
    );
  });

  it("requires the executed and trusted validated SHA to both equal the current revision", () => {
    const executedOnly = ready([receipt({ sha: { executed: REV } })]);
    assert.ok(executedOnly.blockers.some((b) => b.code === "untrusted_validation_sha"));
    const trustedOther = ready([receipt({ sha: { executed: REV, trustedValidated: OLD } })]);
    assert.ok(trustedOther.blockers.some((b) => b.code === "untrusted_validation_sha"));
  });

  it("reports failed and unjudged receipts", () => {
    assert.ok(ready([receipt({ status: "failed" })]).blockers.some((b) => b.code === "failed_receipt"));
    assert.ok(ready([receipt({ status: "unjudged" })]).blockers.some((b) => b.code === "unjudged_receipt"));
  });

  it("rejects hash gaps", () => {
    const result = ready([receipt({ logHash: undefined })]);
    assert.ok(result.blockers.some((b) => b.code === "hash_gap"));
  });

  it("rejects unverified and partial enumeration", () => {
    const unverified = ready([receipt({ enumeration: { verified: false, complete: true } })]);
    assert.ok(unverified.blockers.some((b) => b.code === "unverified_enumeration"));
    const partial = ready([receipt({ enumeration: { verified: true, complete: false } })]);
    assert.ok(partial.blockers.some((b) => b.code === "partial_enumeration"));
    assert.equal(partial.ready, false);
  });

  it("rejects missing receipts for a required check", () => {
    const result = ready([], ["typecheck", "lint"]);
    assert.equal(result.ready, false);
    assert.deepEqual(
      result.blockers.map((b) => [b.code, b.check]),
      [
        ["missing_receipt", "typecheck"],
        ["missing_receipt", "lint"],
      ],
    );
  });

  it("blocks readiness on an unresolved blocker for the current revision only", () => {
    const blocker: EvidenceNode = {
      id: "b1",
      kind: "blocker",
      authority: "deterministic_receipt",
      revision: REV,
      observedAt: 5,
    };
    assert.equal(ready([receipt(), blocker]).ready, false);
    assert.equal(ready([receipt(), { ...blocker, resolved: true }]).ready, true);
    assert.equal(ready([receipt(), { ...blocker, revision: OLD }]).ready, true);
  });

  it("counts only the current receipt when older receipts also exist", () => {
    const older = receipt({ id: "r-old", revision: OLD, sha: { executed: OLD, trustedValidated: OLD } });
    assert.equal(ready([older, receipt()]).ready, true);
  });
});

describe("row1551 evidence graph structure and temporal projection", () => {
  it("reports duplicate nodes and dangling edges without dropping them", () => {
    const { graph, issues } = buildEvidenceGraph(
      [receipt(), receipt()],
      [{ from: "r-typecheck", to: "missing", relation: "validates", authority: "model_assertion", observedAt: 1 }],
    );
    assert.equal(graph.nodes.length, 2);
    assert.deepEqual(
      issues.map((i) => i.code).sort(),
      ["dangling_edge", "duplicate_node"],
    );
  });

  it("projects as of a time without deleting nodes", () => {
    const { graph } = buildEvidenceGraph([receipt({ observedAt: 10 }), receipt({ id: "later", observedAt: 20 })], []);
    assert.equal(asOf(graph, 15).nodes.length, 1);
    assert.equal(graph.nodes.length, 2);
  });

  it("keeps superseded decisions and exposes only active ones", () => {
    const first: EvidenceNode = { id: "d1", kind: "decision", authority: "model_assertion", observedAt: 1 };
    const second: EvidenceNode = {
      id: "d2",
      kind: "decision",
      authority: "model_assertion",
      observedAt: 2,
      supersedes: ["d1"],
    };
    const { graph } = buildEvidenceGraph([first, second], []);
    assert.deepEqual(
      activeDecisions(graph).map((n) => n.id),
      ["d2"],
    );
    assert.equal(graph.nodes.length, 2);
  });
});

describe("row1551 workspace identity", () => {
  it("uses the trimmed identity before the path and never merges by path alone", () => {
    assert.equal(workspaceKey({ workspaceIdentity: "  remote-1 ", workspacePath: "/repo" }), "remote-1");
    assert.equal(workspaceKey({ workspaceIdentity: "   ", workspacePath: "/repo" }), "/repo");
    assert.notEqual(
      workspaceKey({ workspaceIdentity: "remote-1", workspacePath: "/repo" }),
      workspaceKey({ workspaceIdentity: "remote-2", workspacePath: "/repo" }),
    );
    assert.equal(workspaceKey({}), null);
  });

  it("flags validation nodes without any workspace identity", () => {
    const { issues } = buildEvidenceGraph([receipt({ workspacePath: undefined })], []);
    assert.ok(issues.some((i) => i.code === "missing_workspace" && i.id === "r-typecheck"));
  });
});
