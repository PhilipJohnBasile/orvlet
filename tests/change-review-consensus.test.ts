// Run with: pnpm exec tsx --test tests/change-review-consensus.test.ts
// Parallel /review reviewers (specs/multi-agent-commands.md, "Parallel reviewers and consensus"):
// merging findings, each reviewer's vote and the consensus, all computed and never taken from a model.
import assert from "node:assert/strict";
import test from "node:test";
import {
  changeReviewConsensus,
  changeReviewParamsSchema,
  changeReviewVote,
  isSameChangeReviewFinding,
  mergeChangeReviewFindings,
  type ChangeReviewFinding,
} from "../packages/shared/src/change-review.ts";

function finding(overrides: Partial<ChangeReviewFinding>): ChangeReviewFinding {
  return { path: "a.ts", startLine: 10, endLine: 12, severity: "medium", priority: "P2", title: "Missing null check on user", body: "x", ...overrides };
}

test("votes follow the reviewer's own findings", () => {
  assert.equal(changeReviewVote([]), "accept");
  assert.equal(changeReviewVote([finding({ priority: "P3" })]), "accept");
  assert.equal(changeReviewVote([finding({ priority: "P2" }), finding({ priority: "P1" })]), "revise");
  assert.equal(changeReviewVote([finding({ priority: "P0" })]), "reject");
  assert.equal(changeReviewVote([finding({ priority: undefined, severity: "high" })]), "revise", "severity high ranks as P1");
});

test("the consensus is the most common vote; a tie goes to the stricter vote", () => {
  assert.equal(changeReviewConsensus([]), undefined);
  assert.deepEqual(changeReviewConsensus(["accept", "accept", "reject"]), { vote: "accept", accept: 2, revise: 0, reject: 1 });
  assert.deepEqual(changeReviewConsensus(["accept", "revise"]), { vote: "revise", accept: 1, revise: 1, reject: 0 });
  assert.deepEqual(changeReviewConsensus(["accept", "revise", "reject"]), { vote: "reject", accept: 1, revise: 1, reject: 1 });
});

test("a duplicate needs the same path, overlapping lines and similar titles", () => {
  const base = finding({});
  assert.equal(isSameChangeReviewFinding(base, finding({ startLine: 12, endLine: 14, title: "User may be null (missing check)" })), true);
  assert.equal(isSameChangeReviewFinding(base, finding({ path: "b.ts" })), false);
  assert.equal(isSameChangeReviewFinding(base, finding({ startLine: 13, endLine: 20 })), false);
  assert.equal(isSameChangeReviewFinding(base, finding({ title: "Leaks a file handle" })), false);
});

test("merging keeps the highest priority, the longer body and who found it; ranked and capped", () => {
  const merged = mergeChangeReviewFindings([
    [finding({ priority: "P2", body: "short" }), finding({ path: "c.ts", title: "Style nit here", priority: "P3" })],
    undefined,
    [finding({ priority: "P0", severity: "high", body: "a much longer explanation" })],
  ]);
  assert.equal(merged.findings.length, 2);
  assert.equal(merged.findings[0]!.priority, "P0");
  assert.equal(merged.findings[0]!.severity, "high");
  assert.equal(merged.findings[0]!.body, "a much longer explanation");
  assert.deepEqual(merged.findings[0]!.foundBy, [1, 3]);
  assert.deepEqual(merged.findings[1]!.foundBy, [1]);
  const many = Array.from({ length: 25 }, (_, index) => finding({ path: `f${index}.ts` }));
  const capped = mergeChangeReviewFindings([many]);
  assert.equal(capped.findings.length, 20);
  assert.equal(capped.droppedCount, 5);
});

test("the wire accepts 2–3 reviewers and nothing else", () => {
  const params = {
    workspace: { workspacePath: "/w", workspaceKey: "/w" },
    operationId: "op",
    sourceLabel: "changes",
    files: [{ path: "a.ts", patch: "@@ -1 +1 @@\n-a\n+b\n" }],
  };
  assert.ok(changeReviewParamsSchema.safeParse(params).success, "one reviewer as before");
  assert.ok(changeReviewParamsSchema.safeParse({ ...params, reviewers: [{ focus: "security" }, { focus: "tests" }] }).success);
  assert.ok(!changeReviewParamsSchema.safeParse({ ...params, reviewers: [{ focus: "security" }] }).success);
  assert.ok(!changeReviewParamsSchema.safeParse({ ...params, reviewers: Array.from({ length: 4 }, () => ({ focus: "general" })) }).success);
  assert.ok(!changeReviewParamsSchema.safeParse({ ...params, reviewers: [{ focus: "style" }, { focus: "tests" }] }).success);
});
