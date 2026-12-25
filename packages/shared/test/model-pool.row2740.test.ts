// Run with: pnpm exec tsx --test packages/shared/test/model-pool.row2740.test.ts
// Row 2740: one resident copy per path with double-checked loading, warm-up, and a budget that returns.
import assert from "node:assert/strict";
import test from "node:test";
import { ResidentPool, runWithBudget } from "../src/model-pool.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("concurrent callers and a warm-up share one load; the same object comes back", async () => {
  const pool = new ResidentPool<{ id: number }>();
  let loads = 0;
  const load = async () => {
    loads += 1;
    await pause(20);
    return { id: loads };
  };
  pool.warm("m", load);
  const [a, b, c] = await Promise.all([pool.get("m", load), pool.get("m", load), pool.get("m", load)]);
  assert.equal(loads, 1, "loaded once");
  assert.ok(a === b && b === c, "the same object, not an equal copy");
  assert.equal(await pool.get("m", load), a, "later callers reuse it");
  assert.equal(pool.has("m"), true);
  const other = await pool.get("n", load);
  assert.notEqual(other, a, "another key is another copy");
});

test("a failed load is not cached and the next caller retries", async () => {
  const pool = new ResidentPool<string>();
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls === 1) throw new Error("disk");
    return "ok";
  };
  await assert.rejects(pool.get("m", flaky), /disk/u);
  assert.equal(await pool.get("m", flaky), "ok");
  assert.equal(calls, 2);
  pool.warm("x", async () => {
    throw new Error("ignored");
  });
  await pause(5);
  assert.equal(pool.has("x"), false, "a failed warm-up leaves nothing behind and does not throw");
});

test("a hung call returns at the budget, before the call finishes", async () => {
  let finished = false;
  let aborted = false;
  const started = Date.now();
  const result = await runWithBudget(async (signal) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    await pause(400);
    finished = true;
    return "late";
  }, 40);
  const elapsed = Date.now() - started;
  assert.deepEqual(result, { status: "timeout" });
  assert.ok(elapsed < 300, `returned in ${elapsed} ms, well before the 400 ms call`);
  assert.equal(finished, false, "the call is still running when the caller has its answer");
  assert.equal(aborted, true, "and it was told to stop");
});

test("a call within its budget returns its value; a failing call reports the error", async () => {
  assert.deepEqual(await runWithBudget(async () => 7, 100), { status: "ok", value: 7 });
  const failed = await runWithBudget(async () => {
    throw new Error("boom");
  }, 100);
  assert.equal(failed.status, "failed");
});
