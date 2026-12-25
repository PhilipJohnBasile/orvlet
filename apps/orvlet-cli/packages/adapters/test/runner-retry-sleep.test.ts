// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/runner-retry-sleep.test.ts
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { sleep } from "../src/model/runner-retry.ts";

test("a retry delay that elapses removes its abort listener", async () => {
  const controller = new AbortController();
  for (let retry = 0; retry < 12; retry += 1) await sleep(1, controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("a retry delay rejects with the abort reason when the request is cancelled", async () => {
  const controller = new AbortController();
  const reason = new Error("stopped");
  const pending = sleep(60_000, controller.signal);
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("long retry waits use timer-sized chunks and ignore wall-clock jumps", async (t) => {
  const maximum = 2_147_483_647;
  let elapsed = 0;
  let wallClock = 10_000;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => wallClock);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let done = false;
  const pending = sleep(maximum + 100).then(() => { done = true; });
  wallClock += 100_000_000_000;
  elapsed = maximum;
  t.mock.timers.tick(maximum);
  await Promise.resolve();
  assert.equal(done, false, "the remaining chunk cannot finish after a forward clock jump");
  wallClock = -100_000_000_000;
  elapsed += 99;
  t.mock.timers.tick(99);
  await Promise.resolve();
  assert.equal(done, false);
  elapsed += 1;
  t.mock.timers.tick(1);
  await pending;
  assert.equal(done, true, "a backward clock jump does not prolong the monotonic wait");
});

test("cancellation in a later long-wait chunk releases the timer and abort listener", async (t) => {
  const maximum = 2_147_483_647;
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const reason = new Error("cancelled during the second chunk");
  const pending = sleep(maximum + 100, controller.signal);
  elapsed = maximum;
  t.mock.timers.tick(maximum);
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  t.mock.timers.tick(100);
});
