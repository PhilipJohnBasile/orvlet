import assert from "node:assert/strict";
import test from "node:test";
import {
  createRafStreamBatcher,
  detectWebKitHostCapabilities,
  scheduleWebKitSafeIdle,
} from "../src/lib/rafStreamBatcher.js";

test("MAC-24: createRafStreamBatcher coalesces high-frequency token bursts into 1 commit per frame", () => {
  const queuedFrames: Array<() => void> = [];
  const flushes: string[] = [];

  const batcher = createRafStreamBatcher<string>({
    merge: (pending, incoming) => pending + incoming,
    onFlush: (batched) => flushes.push(batched),
    scheduler: {
      requestFrame: (cb) => {
        queuedFrames.push(cb);
        return queuedFrames.length;
      },
      cancelFrame: (id) => {
        queuedFrames[id - 1] = () => {};
      },
    },
  });

  for (const token of ["Hello", ", ", "Orvlet", " ", "120Hz", "!"]) {
    batcher.push(token);
  }
  assert.equal(queuedFrames.length, 1, "burst of 6 deltas schedules only 1 frame");
  assert.equal(flushes.length, 0);

  queuedFrames[0]!();
  assert.deepEqual(flushes, ["Hello, Orvlet 120Hz!"]);

  const stats = batcher.stats();
  assert.equal(stats.enqueuedDeltas, 6);
  assert.equal(stats.frameFlushes, 1);
  assert.equal(stats.coalescedCount, 5);
  assert.equal(stats.hasPending, false);

  // Explicit flushNow drains synchronously and cancels scheduled frame.
  batcher.push("tail");
  batcher.flushNow();
  assert.deepEqual(flushes, ["Hello, Orvlet 120Hz!", "tail"]);
  queuedFrames[1]!();
  assert.equal(flushes.length, 2, "cancelled frame must not double-flush");

  // cancel drops pending delta without committing.
  batcher.push("dropped");
  batcher.cancel();
  assert.equal(batcher.stats().hasPending, false);
  assert.equal(flushes.length, 2);
});

test("MAC-24: scheduleWebKitSafeIdle uses fallback timer when WebKit omits requestIdleCallback", () => {
  let scheduledDelay = -1;
  let cleared = false;
  let ran = false;

  const cancel = scheduleWebKitSafeIdle(
    () => {
      ran = true;
    },
    2000,
    {
      setTimeout: ((fn: () => void, delay?: number) => {
        scheduledDelay = delay ?? -1;
        fn();
        return 77 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof globalThis.setTimeout,
      clearTimeout: (() => {
        cleared = true;
      }) as typeof globalThis.clearTimeout,
    },
  );

  assert.equal(ran, true);
  assert.equal(scheduledDelay, 16);
  cancel();
  assert.equal(cleared, true);
});

test("MAC-24: detectWebKitHostCapabilities probes bridge, CSS.highlights, WebKit backdrop-filter, and 120 Hz budget", () => {
  const caps = detectWebKitHostCapabilities({
    __orvletMacBridge: { invoke: () => Promise.resolve(), subscribe: () => () => {} },
    CSS: {
      highlights: new Map(),
      supports: (prop: string) => prop === "-webkit-backdrop-filter",
    },
    matchMedia: () => ({ matches: false }),
  });

  assert.equal(caps.hasNativeMacBridge, true);
  assert.equal(caps.hasCssHighlights, true);
  assert.equal(caps.hasBackdropFilter, true);
  assert.equal(caps.hasRequestIdleCallback, false);
  assert.equal(caps.prefersReducedMotion, false);
  assert.equal(caps.targetFrameBudgetMs, 8.33);

  const reduced = detectWebKitHostCapabilities({
    matchMedia: () => ({ matches: true }),
  });
  assert.equal(reduced.prefersReducedMotion, true);
  assert.equal(reduced.targetFrameBudgetMs, 16.67);
});
