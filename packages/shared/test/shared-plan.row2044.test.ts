import assert from "node:assert/strict";
import test from "node:test";
import { addUserItem, promoteUserItem, reconcileSharedPlan, type SharedPlanItem } from "../src/shared-plan.js";

const base: SharedPlanItem[] = [
  { id: "a", title: "Write code", status: "completed", origin: "agent" },
  { id: "b", title: "Run tests", status: "in_progress", origin: "agent" },
];

test("user item is stored with badge and starts now only when idle with no question", () => {
  const idle = addUserItem(base, "  Update docs ", "u1", { agentIdle: true, questionPending: false });
  assert.equal(idle.startNow, true);
  assert.deepEqual(idle.plan.at(-1), { id: "u1", title: "Update docs", status: "pending", origin: "user" });
  assert.equal(addUserItem(base, "x", "u2", { agentIdle: true, questionPending: true }).startNow, false);
  assert.equal(addUserItem(base, "x", "u3", { agentIdle: false, questionPending: false }).startNow, false);
  assert.equal(addUserItem(base, "   ", "u4", { agentIdle: true, questionPending: false }).plan.length, 2);
});

test("re-plan keeps progress and cannot drop user items", () => {
  const withUser = addUserItem(base, "Update docs", "u1", { agentIdle: false, questionPending: false }).plan;
  const next = reconcileSharedPlan(withUser, [
    { title: "Write code", status: "pending" },
    { id: "b", title: "Run tests", status: "pending" },
    { title: "Ship" },
  ]);
  assert.deepEqual(next.map((i) => [i.title, i.status, i.origin]), [
    ["Write code", "completed", "agent"],
    ["Run tests", "in_progress", "agent"],
    ["Ship", "pending", "agent"],
    ["Update docs", "pending", "user"],
  ]);
});

test("agent promotes a user item into a real step", () => {
  const plan = addUserItem(base, "Update docs", "u1", { agentIdle: false, questionPending: false }).plan;
  const promoted = promoteUserItem(plan, "u1").at(-1)!;
  assert.deepEqual([promoted.origin, promoted.status], ["agent", "in_progress"]);
  assert.equal(promoteUserItem(plan, "a")[0]!.status, "completed");
});
