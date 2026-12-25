// Run with: pnpm exec tsx --test tests/exact-head-merge-readiness-row1697.test.ts
// specs/exact-head-merge-readiness.md (row 1697): fail-closed exact-head merge readiness.
import assert from "node:assert/strict";
import test from "node:test";

import { evaluateExactHeadMergeReadiness } from "../packages/shared/src/exact-head-merge-readiness.ts";

const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";

const PASS_CHECKS = [
  {
    name: "typecheck",
    state: "pass" as const,
    bucket: "pass",
    link: null,
    workflow: "ci",
    startedAt: null,
    completedAt: null,
    description: null,
  },
];

test("row 1697: allows merge only when reviewedHeadSha and testedHeadSha exactly match headSha with green checks", () => {
  const report = evaluateExactHeadMergeReadiness({
    headSha: SHA_1,
    reviewedHeadSha: SHA_1,
    testedHeadSha: SHA_1,
    state: "open",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    checks: PASS_CHECKS,
    pagination: { checksComplete: true, reviewsComplete: true, commentsComplete: true },
  });
  assert.equal(report.ready, true);
  assert.deepEqual(report.reasons, []);
  assert.match(report.message, /Merge ready at exact head 111111111111/);
});

test("row 1697: refuses merge when a later commit or rebase moved headSha after review or tests", () => {
  const driftedReview = evaluateExactHeadMergeReadiness({
    headSha: SHA_2,
    reviewedHeadSha: SHA_1,
    testedHeadSha: SHA_2,
    checks: PASS_CHECKS,
  });
  assert.equal(driftedReview.ready, false);
  assert.ok(driftedReview.reasons.includes("head-drifted-from-review"));

  const driftedTest = evaluateExactHeadMergeReadiness({
    headSha: SHA_2,
    reviewedHeadSha: SHA_2,
    testedHeadSha: SHA_1,
    checks: PASS_CHECKS,
  });
  assert.equal(driftedTest.ready, false);
  assert.ok(driftedTest.reasons.includes("head-drifted-from-tested"));
});

test("row 1697: fails closed on unknown head, missing review/test, incomplete pagination, conflicts or review blockers", () => {
  const unknownHead = evaluateExactHeadMergeReadiness({
    headSha: null,
    reviewedHeadSha: SHA_1,
    testedHeadSha: SHA_1,
    checks: PASS_CHECKS,
  });
  assert.equal(unknownHead.ready, false);
  assert.ok(unknownHead.reasons.includes("unknown-head-sha"));

  const incompletePagination = evaluateExactHeadMergeReadiness({
    headSha: SHA_1,
    reviewedHeadSha: SHA_1,
    testedHeadSha: SHA_1,
    checks: PASS_CHECKS,
    pagination: { checksComplete: true, reviewsComplete: false },
  });
  assert.equal(incompletePagination.ready, false);
  assert.ok(incompletePagination.reasons.includes("incomplete-paginated-evidence"));

  const failingCheck = evaluateExactHeadMergeReadiness({
    headSha: SHA_1,
    reviewedHeadSha: SHA_1,
    testedHeadSha: SHA_1,
    checks: [{ ...PASS_CHECKS[0]!, state: "fail" }],
  });
  assert.equal(failingCheck.ready, false);
  assert.ok(failingCheck.reasons.includes("checks-failing"));

  const blockers = evaluateExactHeadMergeReadiness({
    headSha: SHA_1,
    reviewedHeadSha: SHA_1,
    testedHeadSha: SHA_1,
    checks: PASS_CHECKS,
    mergeable: "CONFLICTING",
    reviewDecision: "CHANGES_REQUESTED",
    openBlockersCount: 2,
  });
  assert.equal(blockers.ready, false);
  assert.ok(blockers.reasons.includes("merge-conflict"));
  assert.ok(blockers.reasons.includes("changes-requested"));
  assert.ok(blockers.reasons.includes("open-blockers"));
});
