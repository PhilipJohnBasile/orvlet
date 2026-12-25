// Run with: cd packages/ui && pnpm exec tsx --test test/editorWarm.row2110.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createHoverWarm, scheduleShellPreload } from "../src/editorWarm.js";

function fakeTimers() {
  const pending = new Map<number, { callback: () => void; ms: number }>();
  let next = 1;
  return {
    pending,
    set: (callback: () => void, ms: number) => {
      pending.set(next, { callback, ms });
      return next++;
    },
    clear: (handle: unknown) => void pending.delete(handle as number),
    fireAll: () => {
      for (const [id, entry] of [...pending]) {
        pending.delete(id);
        entry.callback();
      }
    },
  };
}

test("pointer rest of 150 ms warms once; leaving first cancels", () => {
  const timers = fakeTimers();
  let warmed = 0;
  const hover = createHoverWarm(() => void (warmed += 1), 150, timers);
  hover.enter();
  assert.equal([...timers.pending.values()][0]!.ms, 150);
  hover.leave();
  timers.fireAll();
  assert.equal(warmed, 0);
  hover.enter();
  hover.enter();
  assert.equal(timers.pending.size, 1);
  timers.fireAll();
  assert.equal(warmed, 1);
});

test("focus warms immediately and cancels a pending timer", () => {
  const timers = fakeTimers();
  let warmed = 0;
  const hover = createHoverWarm(() => void (warmed += 1), 150, timers);
  hover.enter();
  hover.focus();
  assert.equal(warmed, 1);
  assert.equal(timers.pending.size, 0);
});

test("shell preload waits for the first listing and can be cancelled", () => {
  let warmed = 0;
  let idleCallback: (() => void) | null = null;
  let cancelled = false;
  const idle = (callback: () => void) => {
    idleCallback = callback;
    return () => void (cancelled = true);
  };
  scheduleShellPreload(false, () => void (warmed += 1), idle);
  assert.equal(idleCallback, null);
  const cancel = scheduleShellPreload(true, () => void (warmed += 1), idle);
  assert.ok(idleCallback);
  (idleCallback as () => void)();
  assert.equal(warmed, 1);
  cancel();
  assert.equal(cancelled, true);
});
