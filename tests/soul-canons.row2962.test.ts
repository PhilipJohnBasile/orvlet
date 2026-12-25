// specs/soul-canons.md: versioned immutable souls and evidence-required criteria that fail closed.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import { createProject } from "../packages/shared/src/project-brain.ts";
import { startSession } from "../packages/shared/src/agent-sessions.ts";
import {
  buildSoulRetentionReport,
  compareSoulVersions,
  createSoul,
  evaluateAgainstSoul,
  latestVersion,
  mountSoul,
  mountedCriteria,
  normalizeCanon,
  publishSoulVersion,
  resolveSoulContext,
} from "../packages/shared/src/soul-canons.ts";

const CANON = {
  passThreshold: 0.8,
  modules: [{
    id: "review", principles: ["Prove it with a run"], failurePatterns: ["Claiming green without a run"],
    criteria: [
      { id: "tests-pass", weight: 3, required: true, evidenceRequired: true, evidenceKinds: ["WorkflowRun", "Test"] },
      { id: "small-diff", weight: 1, severity: "warning" as const },
      { id: "no-secrets", weight: 2, required: true, severity: "critical" as const, allowNotApplicable: true },
    ],
  }],
};

function setup() {
  const graph = new GraphMemory();
  createProject(graph, "Orvlet", { projectId: "p1" });
  graph.upsertNode("pr1", "PullRequest", "Add nesting", {}, { writer: "system", verified: true });
  createSoul(graph, "code-review", "Code review");
  publishSoulVersion(graph, "code-review", "1.0.0", CANON);
  mountSoul(graph, "p1", "code-review");
  return graph;
}
const verifiedRun = (graph: GraphMemory, id = "run1") => graph.upsertNode(id, "WorkflowRun", "CI", { conclusion: "success" }, { writer: "system", verified: true });

test("a published version is immutable and content-addressed; republishing the same content is a no-op", () => {
  const graph = setup();
  const again = publishSoulVersion(graph, "code-review", "1.0.0", CANON);
  assert.equal(again.created, false);
  assert.throws(() => publishSoulVersion(graph, "code-review", "1.0.0", { ...CANON, passThreshold: 0.5 }), /already published with different content/u);
  publishSoulVersion(graph, "code-review", "1.1.0", { ...CANON, passThreshold: 0.5 });
  assert.equal(latestVersion(graph, "code-review")?.data.version, "1.1.0");
  assert.equal(mountedCriteria(graph, "p1").versions[0]?.ref, "code-review@1.1.0", "an unpinned mount follows the latest version");
  mountSoul(graph, "p1", "code-review", { version: "1.0.0" });
  assert.equal(mountedCriteria(graph, "p1").versions[0]?.ref, "code-review@1.0.0", "a pinned mount stays");
});

test("a canon is validated: slugs, duplicates, weights, threshold and versions", () => {
  assert.throws(() => normalizeCanon("s", "1.0.0", { modules: [] }), /at least one module/u);
  assert.throws(() => normalizeCanon("s", "1.0.0", { passThreshold: 2, modules: [{ id: "m" }] }), /between 0 and 1/u);
  assert.throws(() => normalizeCanon("s", "1.0.0", { modules: [{ id: "Bad Id" }] }), /invalid module id/u);
  assert.throws(() => normalizeCanon("s", "1.0.0", { modules: [{ id: "m", criteria: [{ id: "a" }, { id: "a" }] }] }), /duplicate criterion id/u);
  assert.throws(() => normalizeCanon("s", "1.0.0", { modules: [{ id: "m", criteria: [{ id: "a", weight: 0 }] }] }), /invalid criterion weight/u);
  const graph = setup();
  assert.throws(() => publishSoulVersion(graph, "code-review", "v2", CANON), /invalid semantic version/u);
  assert.throws(() => publishSoulVersion(graph, "nope", "1.0.0", CANON), /soul not found/u);
});

test("a pass that needs evidence is unknown without verified evidence of an allowed kind, and the evaluation is incomplete", () => {
  const graph = setup();
  graph.upsertNode("claim1", "Claim", "tests are green", {}, { writer: "model" });
  verifiedRun(graph);
  const unproved = evaluateAgainstSoul(graph, "pr1", "p1", [
    { criterion: "tests-pass", status: "pass", evidenceIds: ["claim1"] }, { criterion: "small-diff", status: "pass" }, { criterion: "no-secrets", status: "pass" },
  ], { persist: false });
  assert.equal(unproved.criteria[0]?.effectiveStatus, "unknown");
  assert.deepEqual(unproved.criteria[0]?.downgradeReasons, ["verified_evidence_missing"]);
  assert.equal(unproved.overallStatus, "incomplete");
  assert.deepEqual(unproved.requiredUnknown, ["code-review@1.0.0/tests-pass"]);
  const proved = evaluateAgainstSoul(graph, "pr1", "p1", [
    { criterion: "tests-pass", status: "pass", evidenceIds: ["run1"] }, { criterion: "small-diff", status: "pass" }, { criterion: "no-secrets", status: "pass" },
  ], { persist: false });
  assert.equal(proved.passed, true);
  assert.equal(proved.score, 1);
});

test("a required failure or a critical failure fails the evaluation; warnings and not-applicable are scored", () => {
  const graph = setup();
  verifiedRun(graph);
  const failed = evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "tests-pass", status: "pass", evidenceIds: ["run1"] }, { criterion: "no-secrets", status: "fail", notes: "key in diff" }], { persist: false });
  assert.equal(failed.overallStatus, "failed");
  assert.deepEqual(failed.hardFailures, ["code-review@1.0.0/no-secrets"]);
  const warned = evaluateAgainstSoul(graph, "pr1", "p1", [
    { criterion: "tests-pass", status: "pass", evidenceIds: ["run1"] }, { criterion: "small-diff", status: "warn" }, { criterion: "no-secrets", status: "not_applicable" },
  ], { persist: false });
  assert.equal(warned.overallStatus, "warning");
  assert.deepEqual(warned.warnings, ["code-review@1.0.0/small-diff"]);
  const naNotAllowed = evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "tests-pass", status: "not_applicable" }], { persist: false });
  assert.deepEqual(naNotAllowed.criteria[0]?.downgradeReasons, ["not_applicable_not_allowed"]);
});

test("missing evidence ids are reported, results are validated and evaluations are persisted with their sources", () => {
  const graph = setup();
  verifiedRun(graph);
  const evaluation = evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "tests-pass", status: "pass", evidenceIds: ["run1", "ghost"] }]);
  assert.deepEqual(evaluation.criteria[0]?.missingEvidenceIds, ["ghost"]);
  assert.ok(evaluation.id && graph.getNode(evaluation.id)?.kind === "SoulEvaluation");
  assert.equal(graph.getNode(evaluation.id!)?.verified, false, "an evaluation written by a model is unverified");
  const rels = graph.explain(evaluation.id!).outgoing.map((edge) => edge.rel).sort();
  assert.deepEqual(rels, ["CITES_EVIDENCE", "USES_SOUL_VERSION"]);
  assert.throws(() => evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "nope", status: "pass" }]), /unknown or ambiguous/u);
  assert.throws(() => evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "small-diff", status: "pass" }, { criterion: "small-diff", status: "warn" }]), /duplicate/u);
  assert.throws(() => evaluateAgainstSoul(graph, "pr1", "pr1", []), /no soul is mounted/u);
  assert.throws(() => evaluateAgainstSoul(graph, "missing", "p1", []), /subject not found/u);
});

test("compareSoulVersions diffs modules, principles, failure patterns, criteria, threshold, and digest", () => {
  const graph = setup();
  const v2 = {
    passThreshold: 0.9,
    modules: [
      {
        id: "review",
        principles: ["Prove it with a run", "Verify negative controls"],
        failurePatterns: ["Claiming green without a run"],
        criteria: [
          { id: "tests-pass", weight: 4, required: true, evidenceRequired: true, evidenceKinds: ["WorkflowRun", "Test"] },
          { id: "no-secrets", weight: 2, required: true, severity: "critical" as const, allowNotApplicable: true },
          { id: "mutation-check", weight: 2, required: false, severity: "warning" as const },
        ],
      },
      { id: "ops", principles: ["Check rollback"], criteria: [{ id: "runbook", weight: 1 }] },
    ],
  };
  publishSoulVersion(graph, "code-review", "2.0.0", v2);
  const same = compareSoulVersions(graph, "code-review@1.0.0", "code-review@1.0.0");
  assert.equal(same.identicalDigest, true);
  const diff = compareSoulVersions(graph, "code-review@1.0.0", "code-review@2.0.0");
  assert.equal(diff.identicalDigest, false);
  assert.deepEqual(diff.passThresholdChanged, { from: 0.8, to: 0.9 });
  assert.deepEqual(diff.modules.added, ["ops"]);
  assert.deepEqual(diff.modules.modified[0]?.principlesAdded, ["Verify negative controls"]);
  assert.deepEqual(diff.criteria.removed, [{ id: "small-diff", moduleId: "review" }]);
  assert.deepEqual(diff.criteria.added.map((c) => c.id), ["mutation-check", "runbook"]);
  assert.equal(diff.criteria.changed[0]?.id, "tests-pass");
  assert.deepEqual(diff.criteria.changed[0]?.changes.weight, { from: 3, to: 4 });
});

test("session-level soul mounts and inline overrides take precedence over project mounts", () => {
  const graph = setup();
  const v2 = {
    passThreshold: 0.9,
    modules: [{ id: "review", criteria: [{ id: "tests-pass", weight: 3, required: true, evidenceRequired: true, evidenceKinds: ["WorkflowRun", "Test"] }, { id: "no-secrets", weight: 2, required: true, severity: "critical" as const, allowNotApplicable: true }] }],
  };
  publishSoulVersion(graph, "code-review", "2.0.0", v2);
  mountSoul(graph, "p1", "code-review", { version: "1.0.0" });
  const session = startSession(graph, "p1", "Strict review");
  mountSoul(graph, session.id, "code-review", { version: "2.0.0", priority: 10 });
  const resolved = resolveSoulContext(graph, "p1", { sessionId: session.id, maxChars: 100 });
  assert.equal(resolved.versions[0]?.ref, "code-review@2.0.0");
  assert.equal(resolved.versions[0]?.source, "session");
  assert.equal(resolved.truncated, true);
  assert.ok(resolved.omittedItems > 0);
  const inline = mountedCriteria(graph, "p1", { sessionId: session.id, sessionOverrides: [{ soul: "code-review", version: "1.0.0" }] });
  assert.equal(inline.versions[0]?.ref, "code-review@1.0.0");
  assert.equal(inline.versions[0]?.source, "override");
});

test("buildSoulRetentionReport detects critical regressions and fails closed on digest mismatch", () => {
  const graph = setup();
  verifiedRun(graph);
  const baseEval = evaluateAgainstSoul(graph, "pr1", "p1", [
    { criterion: "tests-pass", status: "pass", evidenceIds: ["run1"] },
    { criterion: "small-diff", status: "pass" },
    { criterion: "no-secrets", status: "pass" },
  ], { evaluationId: "soul-evaluation:base" });
  const goodCand = evaluateAgainstSoul(graph, "pr1", "p1", [
    { criterion: "tests-pass", status: "pass", evidenceIds: ["run1"] },
    { criterion: "small-diff", status: "pass" },
    { criterion: "no-secrets", status: "pass" },
  ], { evaluationId: "soul-evaluation:good" });
  const badCand = evaluateAgainstSoul(graph, "pr1", "p1", [
    { criterion: "tests-pass", status: "pass", evidenceIds: ["run1"] },
    { criterion: "small-diff", status: "pass" },
    { criterion: "no-secrets", status: "fail" },
  ], { evaluationId: "soul-evaluation:bad" });
  const passReport = buildSoulRetentionReport(graph, [baseEval.id!], [goodCand.id!], { minimumRetention: 0.95 });
  assert.equal(passReport.comparable, true);
  assert.equal(passReport.passed, true);
  assert.equal(passReport.retentionRatio, 1);

  const failReport = buildSoulRetentionReport(graph, baseEval.id!, badCand.id!, { minimumRetention: 0.95 });
  assert.equal(failReport.comparable, true);
  assert.equal(failReport.passed, false);
  assert.equal(failReport.criticalRegressions.length, 1);

  publishSoulVersion(graph, "code-review", "2.0.0", {
    passThreshold: 0.8,
    modules: [{ id: "review", criteria: [{ id: "tests-pass", weight: 3, required: true, evidenceRequired: true, evidenceKinds: ["WorkflowRun", "Test"] }] }],
  });
  const mismatch = evaluateAgainstSoul(graph, "pr1", "p1", [{ criterion: "tests-pass", status: "pass", evidenceIds: ["run1"] }], {
    evaluationId: "soul-evaluation:v2",
    sessionOverrides: [{ soul: "code-review", version: "2.0.0" }],
  });
  const incomparable = buildSoulRetentionReport(graph, baseEval.id!, mismatch.id!);
  assert.equal(incomparable.comparable, false);
  assert.equal(incomparable.passed, false);
});

test("candidate-revision binding invalidates prior passes on candidate change across direct and checkpoint-resumed evals", () => {
  const graph = new GraphMemory();
  createProject(graph, "Orvlet", { projectId: "p-rev" });
  graph.upsertNode("cand-1", "Artifact", "Release build", {}, { writer: "system", verified: true });
  createSoul(graph, "release-gate", "Release gate");
  publishSoulVersion(graph, "release-gate", "1.0.0", {
    passThreshold: 0.85,
    modules: [{
      id: "release",
      criteria: [
        { id: "snap-tests", weight: 3, required: true, evidenceRequired: true, evidenceKinds: ["Test", "RepositorySnapshot"], revisionBindingRequired: true, revisionBindingKinds: ["snapshot_fingerprint"] },
        { id: "doc-signed", weight: 2, required: true, evidenceRequired: true, evidenceKinds: ["Artifact"], revisionBindingRequired: true, revisionBindingKinds: ["document_version", "artifact_digest"] },
        { id: "notes", weight: 1, required: false },
      ],
    }],
  });
  mountSoul(graph, "p-rev", "release-gate");

  // Verified evidence bound to snapshot digest v1 and document version v1
  graph.upsertNode("snap-ev-v1", "RepositorySnapshot", "Snap v1", { snapshot: { digest: "snap-digest-v1" } }, { writer: "system", verified: true, sourceSha: "snap-digest-v1" });
  graph.upsertNode("doc-ev-v1", "Artifact", "Spec v1", { documentVersion: "doc-v1", artifactDigest: "art-v1" }, { writer: "system", verified: true, sourceSha: "art-v1" });
  graph.upsertNode("commit-only-ev", "Artifact", "Commit only", { commitSha: "art-v1" }, { writer: "system", verified: true, sourceSha: "commit-sha-1" });

  // 1) Missing candidate revision fails closed to unknown
  const noRev = evaluateAgainstSoul(graph, "cand-1", "p-rev", [
    { criterion: "snap-tests", status: "pass", evidenceIds: ["snap-ev-v1"] },
    { criterion: "doc-signed", status: "pass", evidenceIds: ["doc-ev-v1"] },
    { criterion: "notes", status: "pass" },
  ], { persist: false });
  assert.equal(noRev.overallStatus, "incomplete");
  assert.deepEqual(noRev.criteria[0]?.downgradeReasons, ["candidate_revision_missing"]);

  // 2) Exact matching candidate revision passes and records release judgment metadata
  graph.upsertNode("ev-unified-v1", "Test", "Unified test v1", { snapshotFingerprint: "cand-rev-1", artifactDigest: "cand-rev-1" }, { writer: "system", verified: true });
  graph.upsertNode("art-unified-v1", "Artifact", "Unified art v1", { documentVersion: "cand-rev-1", artifactDigest: "cand-rev-1" }, { writer: "system", verified: true });
  const passV1 = evaluateAgainstSoul(graph, "cand-1", "p-rev", [
    { criterion: "snap-tests", status: "pass", evidenceIds: ["ev-unified-v1"] },
    { criterion: "doc-signed", status: "pass", evidenceIds: ["art-unified-v1"] },
    { criterion: "notes", status: "pass" },
  ], { candidateRevision: "cand-rev-1", gateId: "gate:release-1" });
  assert.equal(passV1.passed, true);
  assert.equal(passV1.overallStatus, "passed");
  assert.equal(passV1.candidateRevision, "cand-rev-1");
  assert.equal(passV1.gateId, "gate:release-1");
  assert.deepEqual(passV1.evidenceRefs, ["art-unified-v1", "ev-unified-v1"]);
  assert.deepEqual(passV1.criteria[0]?.matchedRevisionEvidenceIds, ["ev-unified-v1"]);

  // 3) Disallowed binding kind (commit_sha when only document_version/artifact_digest allowed) fails closed
  const wrongKind = evaluateAgainstSoul(graph, "cand-1", "p-rev", [
    { criterion: "snap-tests", status: "pass", evidenceIds: ["ev-unified-v1"] },
    { criterion: "doc-signed", status: "pass", evidenceIds: ["commit-only-ev"] },
    { criterion: "notes", status: "pass" },
  ], { candidateRevision: { value: "art-v1", kind: "commit_sha" }, persist: false });
  assert.equal(wrongKind.overallStatus, "incomplete");
  assert.deepEqual(wrongKind.criteria[1]?.downgradeReasons, ["candidate_revision_mismatch"]);

  // 4) Flipping candidateRevision after a passing evaluation invalidates both direct re-eval and checkpoint-resumed eval!
  const afterFlipDirect = evaluateAgainstSoul(graph, "cand-1", "p-rev", [
    { criterion: "snap-tests", status: "pass", evidenceIds: ["ev-unified-v1"] },
    { criterion: "doc-signed", status: "pass", evidenceIds: ["art-unified-v1"] },
    { criterion: "notes", status: "pass" },
  ], { candidateRevision: "cand-rev-2", gateId: "gate:release-1", persist: false });
  assert.equal(afterFlipDirect.passed, false);
  assert.equal(afterFlipDirect.overallStatus, "incomplete");
  assert.equal(afterFlipDirect.criteria[0]?.effectiveStatus, "unknown");
  assert.equal(afterFlipDirect.criteria[1]?.effectiveStatus, "unknown");
  assert.deepEqual(afterFlipDirect.criteria[0]?.downgradeReasons, ["candidate_revision_mismatch"]);
  assert.deepEqual(afterFlipDirect.criteria[1]?.downgradeReasons, ["candidate_revision_mismatch"]);

  const afterFlipCheckpoint = evaluateAgainstSoul(graph, "cand-1", "p-rev", [], {
    candidateRevision: "cand-rev-2",
    gateId: "gate:release-1",
    resumeFromEvaluationId: passV1.id!,
    persist: false,
  });
  assert.equal(afterFlipCheckpoint.passed, false);
  assert.equal(afterFlipCheckpoint.overallStatus, "incomplete");
  assert.equal(afterFlipCheckpoint.criteria[0]?.effectiveStatus, "unknown");
  assert.equal(afterFlipCheckpoint.criteria[1]?.effectiveStatus, "unknown");
  assert.deepEqual(afterFlipCheckpoint.criteria[0]?.downgradeReasons, ["candidate_revision_mismatch"]);
  assert.equal(afterFlipCheckpoint.criteria[2]?.effectiveStatus, "pass", "non-revision-bound criterion keeps resumed status");

  // 5) Resuming from checkpoint at the SAME candidate revision stays passing
  const sameRevCheckpoint = evaluateAgainstSoul(graph, "cand-1", "p-rev", [], {
    candidateRevision: "cand-rev-1",
    gateId: "gate:release-1",
    resumeFromEvaluationId: passV1.id!,
    persist: false,
  });
  assert.equal(sameRevCheckpoint.passed, true);
  assert.equal(sameRevCheckpoint.overallStatus, "passed");

  // 6) Invalid revisionBindingKind rejected during canon normalization
  assert.throws(() => normalizeCanon("bad", "1.0.0", {
    modules: [{ id: "m", criteria: [{ id: "c", revisionBindingRequired: true, revisionBindingKinds: ["branch_name" as never] }] }],
  }), /invalid revisionBindingKind/u);
});
