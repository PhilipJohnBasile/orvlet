import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_BACKGROUND_CUSTOM, resolveBackgroundActivity, sanitizeBackgroundCustom, sanitizeBackgroundProfile } from "../src/background-activity.ts";

const idle = { onBattery: false, lowPowerMode: false, screenLocked: false };
test("profiles set the intervals and pause rules", () => {
  assert.equal(resolveBackgroundActivity("balanced", DEFAULT_BACKGROUND_CUSTOM, idle).refreshMs, 60_000);
  assert.equal(resolveBackgroundActivity("performance", DEFAULT_BACKGROUND_CUSTOM, { ...idle, screenLocked: true }).paused, false);
  assert.deepEqual(resolveBackgroundActivity("battery-saver", DEFAULT_BACKGROUND_CUSTOM, { ...idle, onBattery: true }), { profile: "battery-saver", refreshMs: null, healthMs: null, paused: true, pauseReason: "battery" });
  assert.equal(resolveBackgroundActivity("balanced", DEFAULT_BACKGROUND_CUSTOM, { ...idle, onBattery: true }).paused, false);
  assert.equal(resolveBackgroundActivity("balanced", DEFAULT_BACKGROUND_CUSTOM, { ...idle, lowPowerMode: true }).pauseReason, "low-power");
  assert.equal(resolveBackgroundActivity("balanced", DEFAULT_BACKGROUND_CUSTOM, { ...idle, screenLocked: true }).pauseReason, "locked");
  const custom = { ...DEFAULT_BACKGROUND_CUSTOM, refreshSeconds: 30, healthSeconds: 90, pauseOnBattery: true };
  assert.deepEqual([resolveBackgroundActivity("custom", custom, idle).refreshMs, resolveBackgroundActivity("custom", custom, idle).healthMs], [30_000, 90_000]);
  assert.equal(resolveBackgroundActivity("custom", custom, { ...idle, onBattery: true }).pauseReason, "battery");
});
test("stored values are clamped and unknown profiles fall back", () => {
  assert.equal(sanitizeBackgroundProfile("nope"), "balanced");
  assert.deepEqual(sanitizeBackgroundCustom({ refreshSeconds: 1, healthSeconds: 99999 }).refreshSeconds, 5);
  assert.equal(sanitizeBackgroundCustom({ refreshSeconds: 1, healthSeconds: 99999 }).healthSeconds, 3600);
});
