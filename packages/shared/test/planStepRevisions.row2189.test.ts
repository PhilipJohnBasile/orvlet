// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/planStepRevisions.row2189.test.ts
// specs/plan-step-revisions.md: revisions of a plan step in order and the delta since its last review.
import assert from "node:assert/strict";
import test from "node:test";
import { buildPlanStepTimelines, type PlanStepReviewRecord } from "../src/plan-step-review.ts";

const record = (over: Partial<PlanStepReviewRecord>): PlanStepReviewRecord =>
  ({ id: "r", at: 1, taskId: "t1", workspacePath: "/w", step: "Add greeting", round: 0, fixRounds: 2, status: "approved", message: "", ...over }) as PlanStepReviewRecord;

test("revisions are listed in order with the delta since the previous review", () => {
  const timelines = buildPlanStepTimelines([
    record({ id: "b", at: 20, round: 1, status: "approved", files: [{ path: "a.ts", patch: "v2" }, { path: "b.ts", patch: "same" }, { path: "c.ts", patch: "new" }] }),
    record({ id: "a", at: 10, round: 0, status: "changes-requested", files: [{ path: "a.ts", patch: "v1" }, { path: "b.ts", patch: "same" }], verdict: { verdict: "request_changes", summary: "", findings: [{ path: "a.ts", severity: "major", body: "x" }] } }),
  ]);
  assert.equal(timelines.length, 1);
  const [first, second] = timelines[0]!.revisions;
  assert.deepEqual([first?.revision, first?.recordId, first?.findingCount, first?.delta], [1, "a", 1, []]);
  assert.deepEqual([second?.revision, second?.recordId], [2, "b"]);
  assert.deepEqual(second?.delta, [{ path: "a.ts", kind: "changed" }, { path: "c.ts", kind: "new" }], "an unchanged file is not part of the delta");
});

test("steps are separate per task and keep the order of their first record", () => {
  const timelines = buildPlanStepTimelines([
    record({ id: "1", step: "B", round: 0 }),
    record({ id: "2", step: "A", round: 0 }),
    record({ id: "3", step: "B", round: 1 }),
    record({ id: "4", step: "B", round: 0, taskId: "t2" }),
  ]);
  assert.deepEqual(timelines.map((entry) => `${entry.taskId}:${entry.step}:${entry.revisions.length}`), ["t1:B:2", "t1:A:1", "t2:B:1"]);
});

test("two review runs of one step stay separate revision lists", () => {
  const timelines = buildPlanStepTimelines([
    record({ id: "run1:0", round: 0 }),
    record({ id: "run1:1", round: 1 }),
    record({ id: "run2:0", round: 0, at: 99 }),
  ]);
  assert.deepEqual(timelines.map((entry) => entry.revisions.length), [2, 1]);
});

test("a step without file lists has no delta", () => {
  const [timeline] = buildPlanStepTimelines([record({ id: "1", round: 0 }), record({ id: "2", round: 1 })]);
  assert.deepEqual(timeline?.revisions.map((entry) => entry.delta), [[], []]);
});
