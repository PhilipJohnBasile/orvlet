import assert from "node:assert/strict";
import test from "node:test";
import { buildPlanStepperView, planToMarkdown, reopenStepForFix, type PlanStepState } from "../src/plan-stepper.js";

const steps: PlanStepState[] = [
  { id: "a", title: "Parse", status: "completed", reviewed: true },
  { id: "b", title: "Render", status: "completed", reviewed: false },
  { id: "c", title: "Docs", status: "pending", reviewed: false },
];

test("stages and a single next action", () => {
  const v = buildPlanStepperView({ steps, unownedChangedPaths: ["x.ts"] });
  assert.deepEqual([v.build, v.review, v.outsideThePlan], [{ done: 2, total: 3 }, { reviewed: 1, total: 3 }, ["x.ts"]]);
  assert.equal(v.nextAction, 'Start "Docs"');
  const all = steps.map((s) => ({ ...s, status: "completed" as const }));
  assert.equal(buildPlanStepperView({ steps: all, unownedChangedPaths: [] }).nextAction, 'Review "Render"');
  const reviewed = all.map((s) => ({ ...s, reviewed: true }));
  assert.equal(buildPlanStepperView({ steps: reviewed, unownedChangedPaths: [] }).nextAction, "Open a pull request");
  assert.equal(buildPlanStepperView({ steps: reviewed, prNumber: 7, unownedChangedPaths: [] }).nextAction, "Merge #7");
});
test("fix on a reviewed step reopens that step only", () => {
  const next = reopenStepForFix(steps, "a");
  assert.deepEqual(next.map((s) => [s.status, s.reviewed]), [["in_progress", false], ["completed", false], ["pending", false]]);
  assert.deepEqual(reopenStepForFix(steps, "c"), steps);
});
test("markdown export lists steps and Outside the plan", () => {
  const md = planToMarkdown({ steps, prNumber: 3, unownedChangedPaths: ["x.ts"] });
  assert.match(md, /Build 2\/3 · Review 1\/3 · PR #3/);
  assert.match(md, /- \[x\] Parse \(reviewed\)/);
  assert.match(md, /## Outside the plan\n- x\.ts/);
});
