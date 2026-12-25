import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_STREAMING_STEP_SETTINGS as S, easeStep, normalizeStreamingStepSettings, streamingStepDelta,
} from "../src/v4/streamingWindowStep.js";

const base = { following: true, viewportHeight: 1000, settings: S };
test("stays still until the edge passes the trigger point", () => {
  assert.equal(streamingStepDelta({ ...base, edgeInViewport: 500 }), 0);
  assert.equal(streamingStepDelta({ ...base, edgeInViewport: 900 }), 0);
});
test("one step lands the edge on the settle point", () => {
  assert.equal(streamingStepDelta({ ...base, edgeInViewport: 950 }), 350);
});
test("no movement when the reader is not following", () => {
  assert.equal(streamingStepDelta({ ...base, following: false, edgeInViewport: 990 }), 0);
});
test("settings are adjustable but clamped, settle stays above trigger", () => {
  assert.deepEqual(normalizeStreamingStepSettings({ triggerFraction: 0.7, settleFraction: 0.8 }), { triggerFraction: 0.7, settleFraction: 0.65 });
  assert.deepEqual(normalizeStreamingStepSettings({}), S);
  assert.equal(easeStep(0), 0);
  assert.equal(easeStep(2), 1);
  assert.ok(easeStep(0.5) > 0.5);
});
