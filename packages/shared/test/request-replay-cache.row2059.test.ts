import assert from "node:assert/strict";
import test from "node:test";
import { RequestReplayCache } from "../src/request-replay-cache.js";

test("a re-sent request id runs once, in flight and after completion", async () => {
  const cache = new RequestReplayCache<number>();
  let runs = 0;
  const exec = async () => ++runs;
  const [a, b] = await Promise.all([cache.run("r1", exec), cache.run("r1", exec)]);
  assert.deepEqual([a, b, runs], [1, 1, 1]);
  assert.equal(await cache.run("r1", exec), 1);
  assert.equal(await cache.run("r2", exec), 2);
});
test("results are freed only by acknowledgement or restated unresolved ids", async () => {
  const cache = new RequestReplayCache<number>();
  for (const id of ["a", "b", "c"]) await cache.run(id, async () => 1);
  assert.equal(cache.size, 3);
  assert.equal(cache.acknowledge(["a", "zzz"]), 1);
  assert.equal(cache.restateUnresolved(["c"]), 1);
  assert.deepEqual([cache.has("a"), cache.has("b"), cache.has("c")], [false, false, true]);
});
test("a rejected first execution is replayed, not retried", async () => {
  const cache = new RequestReplayCache<number>();
  let runs = 0;
  const bad = async () => { runs++; throw new Error("boom"); };
  await assert.rejects(cache.run("x", bad));
  await assert.rejects(cache.run("x", bad));
  assert.equal(runs, 1);
});

test("cacheRejections: false forgets a failed first execution so a retry runs again", async () => {
  const cache = new RequestReplayCache<number>({ cacheRejections: false });
  let runs = 0;
  const flaky = async () => { runs++; if (runs === 1) throw new Error("transport"); return 7; };
  await assert.rejects(cache.run("x", flaky));
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(await cache.run("x", flaky), 7);
  assert.equal(runs, 2);
});
