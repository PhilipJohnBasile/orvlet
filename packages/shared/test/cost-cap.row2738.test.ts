// Row 2738: dry-run cost cap refuses over-cap work and never runs when the estimate fails.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithCostCap } from "../src/cost-cap.js";

test("under the cap runs, over the cap refuses without running, a failed estimate refuses", async () => {
  let ran = 0;
  const run = async () => (ran += 1, "ok");
  const under = await runWithCostCap(async () => 10, run, 100);
  assert.deepEqual(under, { status: "ran", estimate: 10, value: "ok" });
  const at = await runWithCostCap(async () => 100, run, 100);
  assert.equal(at.status, "ran", "exactly the cap is allowed");
  const over = await runWithCostCap(async () => 101, run, 100);
  assert.equal(over.status, "refused");
  const failed = await runWithCostCap(async () => { throw new Error("no network"); }, run, 100);
  assert.equal(failed.status, "estimate_failed");
  assert.equal((await runWithCostCap(async () => Number.NaN, run, 100)).status, "estimate_failed");
  assert.equal(ran, 2, "only the two allowed calls ran");
});
