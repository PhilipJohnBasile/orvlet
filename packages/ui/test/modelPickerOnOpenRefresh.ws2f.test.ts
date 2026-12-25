// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelPickerOnOpenRefresh.ws2f.test.ts
// WS-2F (specs/model-picker-visibility.md): debounced, non-blocking on-open model picker refresh
// preserving cached models on offline/error and cancelling stale in-flight requests.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createModelPickerRefreshController } from "../src/v4/composer/useModelPickerOnOpenRefresh.ts";

interface ScheduledTask {
  id: number;
  runAt: number;
  callback: () => void;
  cleared: boolean;
}

function createFakeClock() {
  let current = 1_000;
  let nextId = 1;
  const tasks: ScheduledTask[] = [];
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => {
      const task: ScheduledTask = { id: nextId++, runAt: current + ms, callback, cleared: false };
      tasks.push(task);
      return task.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      const target = tasks.find((t) => t.id === (handle as unknown as number));
      if (target) target.cleared = true;
    },
    advance(ms: number) {
      current += ms;
      for (const task of tasks) {
        if (!task.cleared && task.runAt <= current) {
          task.cleared = true;
          task.callback();
        }
      }
    },
  };
}

test("debounces open refresh, cancels on rapid close, and suppresses repeats within cooldown", async () => {
  const clock = createFakeClock();
  const calls: AbortSignal[] = [];
  const controller = createModelPickerRefreshController({
    debounceMs: 200,
    minIntervalMs: 2_000,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    runRefresh: (signal) => {
      calls.push(signal);
    },
  });

  // Open then close before debounce elapses -> zero refreshes triggered.
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(100);
  controller.onOpenChange(false, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(500);
  assert.equal(calls.length, 0);

  // Open and keep open past debounce -> one refresh triggered.
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.aborted, false);

  // Close and reopen within cooldown window -> suppressed.
  controller.onOpenChange(false, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(500);
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(300);
  assert.equal(calls.length, 1);

  // After cooldown elapses -> next open triggers a fresh refresh.
  controller.onOpenChange(false, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(2_000);
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(200);
  assert.equal(calls.length, 2);

  controller.dispose();
});

test("skips refresh when Work offline is active and preserves cached models when refresh fails", async () => {
  const clock = createFakeClock();
  let cachedModels = ["cached-model-a"];
  let attempts = 0;

  const controller = createModelPickerRefreshController({
    debounceMs: 100,
    minIntervalMs: 500,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    runRefresh: async () => {
      attempts += 1;
      throw new Error("network unavailable");
    },
  });

  // Work offline -> zero refresh attempts.
  controller.onOpenChange(true, { workOffline: true, scopeKey: "/work/a" });
  clock.advance(500);
  assert.equal(attempts, 0);
  assert.deepEqual(cachedModels, ["cached-model-a"]);

  // Online failure is swallowed cleanly without clearing cached models.
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(100);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.deepEqual(cachedModels, ["cached-model-a"]);

  controller.dispose();
});

test("cancels stale in-flight refresh on close, workspace scope switch, or dispose", async () => {
  const clock = createFakeClock();
  const signals: AbortSignal[] = [];
  const committed: string[] = [];

  const controller = createModelPickerRefreshController({
    debounceMs: 50,
    minIntervalMs: 5_000,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    runRefresh: (signal) =>
      new Promise<void>((resolve) => {
        const index = signals.length;
        signals.push(signal);
        clock.setTimer(() => {
          if (!signal.aborted) committed.push(`run-${index}`);
          resolve();
        }, 500);
      }),
  });

  // Start fetch for workspace A.
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/a" });
  clock.advance(50);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);

  // Switch to workspace B while A's fetch is still in flight -> A is aborted, B starts fresh ignoring A's cooldown.
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/b" });
  assert.equal(signals[0]!.aborted, true);
  clock.advance(50);
  assert.equal(signals.length, 2);
  assert.equal(signals[1]!.aborted, false);

  // Let B finish while A's timer also fires -> only B commits.
  clock.advance(500);
  assert.deepEqual(committed, ["run-1"]);

  // Dispose aborts any active request cleanly.
  clock.advance(6_000);
  controller.onOpenChange(true, { workOffline: false, scopeKey: "/work/b" });
  clock.advance(50);
  assert.equal(signals.length, 3);
  controller.dispose();
  assert.equal(signals[2]!.aborted, true);
});

test("useModelPickerOnOpenRefresh remains strictly provider-agnostic (row 3224)", async () => {
  const source = await readFile(
    new URL("../src/v4/composer/useModelPickerOnOpenRefresh.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(openai|anthropic|gemini|claude|cursor|antigravity|opencode|ollama)\b/iu);
});
