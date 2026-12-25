// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2029: a plan-step review entry carries the reading order and summary of its newest finished step review
// that gave one, so the guide rail also follows plan-step reviews.
import assert from "node:assert/strict";
import test from "node:test";
import type { PlanStepReviewRecord } from "@orvlet/shared/plan-step-review";
import { buildPlanStepReviewEntry, getPlanStepReviewKey } from "../src/lib/planStepReviewEntry.js";

const record = (extra: Partial<PlanStepReviewRecord> & Pick<PlanStepReviewRecord, "id" | "status">): PlanStepReviewRecord => ({
  at: 1,
  taskId: "task-1",
  workspacePath: "/w",
  step: "Add the parser",
  round: 0,
  fixRounds: 2,
  message: "",
  ...extra,
});

test("row 2029: the plan-step entry takes the newest reading order and its summary; none when no verdict gave one", () => {
  const key = getPlanStepReviewKey({ workspacePath: "/w" });
  const withOrder = buildPlanStepReviewEntry({
    key,
    now: 10,
    records: [
      record({ id: "a:0", at: 1, status: "approved", verdict: { verdict: "approve", summary: "First.", findings: [], readingOrder: [{ path: "x.ts", why: "old" }] } }),
      record({ id: "b:0", at: 2, status: "approved", verdict: { verdict: "approve", summary: "Second.", findings: [], readingOrder: [{ path: "y.ts", why: "new" }, { path: "z.ts", why: "" }] } }),
      record({ id: "c:0", at: 3, status: "approved", verdict: { verdict: "approve", summary: "Third, no order.", findings: [] } }),
    ],
  });
  assert.deepEqual(withOrder.readingOrder, [{ path: "y.ts", why: "new" }, { path: "z.ts", why: "" }]);
  assert.equal(withOrder.summary, "Second.");
  const without = buildPlanStepReviewEntry({
    key,
    now: 10,
    records: [record({ id: "c:0", status: "approved", verdict: { verdict: "approve", summary: "No order.", findings: [] } })],
  });
  assert.equal(without.readingOrder, null);
  assert.equal(without.summary, null);
});
