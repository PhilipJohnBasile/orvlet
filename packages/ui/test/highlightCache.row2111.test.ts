// Run with: cd packages/ui && pnpm exec tsx --test test/highlightCache.row2111.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundedLru,
  HIGHLIGHT_CACHE_MAX_CHARS,
  HIGHLIGHT_CACHE_MAX_ENTRIES,
  createHighlightDispatcher,
  splitStreamedHighlight,
} from "../src/lib/highlightCache.js";

test("limits are 256 entries and 4M characters", () => {
  assert.equal(HIGHLIGHT_CACHE_MAX_ENTRIES, 256);
  assert.equal(HIGHLIGHT_CACHE_MAX_CHARS, 4_000_000);
  const cache = new BoundedLru<number, number>();
  for (let index = 0; index < 300; index += 1) cache.set(index, index, 10);
  assert.equal(cache.size, 256);
  assert.equal(cache.get(0), undefined);
  assert.equal(cache.get(299), 299);
});

test("least recently used goes first and weight is bounded", () => {
  const cache = new BoundedLru<string, string>(10, 100);
  cache.set("a", "A", 40);
  cache.set("b", "B", 40);
  cache.get("a");
  cache.set("c", "C", 40);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), "A");
  assert.equal(cache.weight, 80);
  cache.set("huge", "H", 101);
  assert.equal(cache.get("huge"), undefined);
  cache.set("a", "A2", 10);
  assert.equal(cache.weight, 50);
});

test("dispatcher uses the worker, then falls back for good after one failure", async () => {
  const calls: string[] = [];
  const failures: unknown[] = [];
  let workerFails = false;
  const dispatch = createHighlightDispatcher<string>(
    async () => {
      calls.push("worker");
      if (workerFails) throw new Error("wasm");
      return "w";
    },
    async () => {
      calls.push("thread");
      return "t";
    },
    (error) => failures.push(error),
  );
  const request = { code: "x", language: "ts", theme: "t" };
  assert.equal(await dispatch(request), "w");
  workerFails = true;
  assert.equal(await dispatch(request), "t");
  workerFails = false;
  assert.equal(await dispatch(request), "t");
  assert.deepEqual(calls, ["worker", "worker", "thread", "thread"]);
  assert.equal(failures.length, 1);
  const noWorker = createHighlightDispatcher<string>(null, async () => "t");
  assert.equal(await noWorker(request), "t");
});

test("streamed fence keeps the highlighted lines and shows the tail as plain text", () => {
  assert.deepEqual(splitStreamedHighlight("const a = 1;\n", "const a = 1;\nconst b"), { highlightedLines: 1, plainTail: "const b" });
  assert.deepEqual(splitStreamedHighlight("const a = 1;\nconst", "const a = 1;\nconst b = 2;"), { highlightedLines: 1, plainTail: "const b = 2;" });
  assert.deepEqual(splitStreamedHighlight("old", "new text"), { highlightedLines: 0, plainTail: "new text" });
});

import { createHighlightWorkerRequest, type WorkerLike } from "../src/lib/highlightWorkerClient.js";

function fakeWorker(behavior: "echo" | "error-message" | "crash" | "silent"): WorkerLike & { terminated: boolean; posted: unknown[] } {
  const worker: WorkerLike & { terminated: boolean; posted: unknown[] } = {
    terminated: false,
    posted: [],
    onmessage: null,
    onerror: null,
    terminate() {
      worker.terminated = true;
    },
    postMessage(message) {
      worker.posted.push(message);
      const { id } = message as { id: number };
      queueMicrotask(() => {
        if (behavior === "echo") worker.onmessage?.({ data: { id, tokens: [[]], fg: "#000" } });
        else if (behavior === "error-message") worker.onmessage?.({ data: { id, error: "wasm" } });
        else if (behavior === "crash") worker.onerror?.({});
      });
    },
  };
  return worker;
}

test("worker client resolves answers, rejects errors, crashes and timeouts, and creates the worker lazily once", async () => {
  let created = 0;
  const good = fakeWorker("echo");
  const request = createHighlightWorkerRequest<{ tokens: unknown[][] }>(() => (created += 1, good), 50)!;
  assert.equal(created, 0);
  assert.deepEqual((await request({ code: "a", language: "ts", theme: "t" })).tokens, [[]]);
  await request({ code: "b", language: "ts", theme: "t" });
  assert.equal(created, 1);

  const bad = createHighlightWorkerRequest(() => fakeWorker("error-message"), 50)!;
  await assert.rejects(bad({ code: "a", language: "ts", theme: "t" }), /wasm/u);
  const crashing = fakeWorker("crash");
  await assert.rejects(createHighlightWorkerRequest(() => crashing, 50)!({ code: "a", language: "ts", theme: "t" }), /failed/u);
  assert.equal(crashing.terminated, true);
  await assert.rejects(createHighlightWorkerRequest(() => fakeWorker("silent"), 20)!({ code: "a", language: "ts", theme: "t" }), /timed out/u);
  await assert.rejects(createHighlightWorkerRequest(() => null, 20)!({ code: "a", language: "ts", theme: "t" }), /not available/u);
  await assert.rejects(createHighlightWorkerRequest(() => { throw new Error("no worker"); }, 20)!({ code: "a", language: "ts", theme: "t" }), /not available/u);
});

test("dispatcher falls back in-thread when the worker client rejects", async () => {
  const dispatch = createHighlightDispatcher<string>(
    createHighlightWorkerRequest<string>(() => fakeWorker("error-message"), 50),
    async () => "in-thread",
  );
  assert.equal(await dispatch({ code: "a", language: "ts", theme: "t" }), "in-thread");
});
