import assert from "node:assert/strict";
import test from "node:test";
import {
  SETTINGS_FIRST_LOAD_DEADLINE_MS,
  SettingsLoadTimeoutError,
  startSettingsLoadDeadline,
} from "../src/lib/settingsLoadDeadline.js";

function fakeTimers() {
  const pending = new Map<number, { callback: () => void; ms: number }>();
  let next = 1;
  return {
    pending,
    timers: {
      setTimeout: (callback: () => void, ms: number) => {
        const id = next++;
        pending.set(id, { callback, ms });
        return id;
      },
      clearTimeout: (handle: unknown) => {
        pending.delete(handle as number);
      },
    },
    fireAll() {
      for (const [id, entry] of [...pending]) {
        pending.delete(id);
        entry.callback();
      }
    },
  };
}

test("an unsettled first read reports the deadline once", () => {
  const clock = fakeTimers();
  let calls = 0;
  startSettingsLoadDeadline(
    () => false,
    () => calls++,
    SETTINGS_FIRST_LOAD_DEADLINE_MS,
    clock.timers,
  );
  assert.equal([...clock.pending.values()][0]?.ms, SETTINGS_FIRST_LOAD_DEADLINE_MS);
  clock.fireAll();
  assert.equal(calls, 1);
});

test("a settled read does not report the deadline", () => {
  const clock = fakeTimers();
  let calls = 0;
  startSettingsLoadDeadline(() => true, () => calls++, 10, clock.timers);
  clock.fireAll();
  assert.equal(calls, 0);
});

test("disposing cancels the deadline", () => {
  const clock = fakeTimers();
  let calls = 0;
  const dispose = startSettingsLoadDeadline(() => false, () => calls++, 10, clock.timers);
  dispose();
  clock.fireAll();
  assert.equal(calls, 0);
});

test("the timeout error is actionable English", () => {
  const error = new SettingsLoadTimeoutError("Provider settings", 15_000);
  assert.match(error.message, /^Provider settings did not load within 15 seconds\./);
  assert.match(error.message, /Retry/);
});
