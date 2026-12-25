import assert from "node:assert/strict";
import test from "node:test";
import { createKnowledgeJobQueue } from "../src/knowledge/knowledgeJobQueue.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("watch work waits through pause and catches up once after clear", async () => {
  const calls: string[] = [];
  const queue = createKnowledgeJobQueue({
    run: async (id, _signal, _generation, reason) => { calls.push(id + ":" + reason); },
    onQueued: () => {},
  });
  queue.setPowerPaused(true);
  queue.schedule("collection", "watch");
  assert.deepEqual(calls, []);
  queue.setPowerPaused(false);
  await queue.whenIdle();
  assert.deepEqual(calls, ["collection:watch"]);
});

test("an active watch is aborted and gets one catch-up after clear", async () => {
  const started = gate();
  let attempts = 0;
  const queue = createKnowledgeJobQueue({
    run: async (_id, signal, _generation, reason) => {
      assert.equal(reason, "watch");
      attempts += 1;
      if (attempts === 1) {
        started.resolve();
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
    },
    onQueued: () => {},
  });
  queue.schedule("collection", "watch");
  await started.promise;
  queue.setPowerPaused(true);
  await Promise.resolve();
  assert.equal(attempts, 1);
  queue.setPowerPaused(false);
  await queue.whenIdle();
  assert.equal(attempts, 2);
});

test("manual indexing remains admitted while paused and supersedes stale watch work", async () => {
  const calls: string[] = [];
  const entered = gate();
  const release = gate();
  const queue = createKnowledgeJobQueue({
    run: async (_id, _signal, _generation, reason) => {
      calls.push(reason);
      entered.resolve();
      await release.promise;
    },
    onQueued: () => {},
  });
  queue.setPowerPaused(true);
  queue.schedule("collection", "watch");
  queue.schedule("collection", "manual");
  await entered.promise;
  assert.deepEqual(calls, ["manual"]);
  release.resolve();
  await queue.whenIdle();
  assert.deepEqual(calls, ["manual"]);
});
