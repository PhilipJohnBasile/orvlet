// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// Regression tests for specs/provider-neutral-models.md "Waiting for the first token": the status
// appears after two seconds, counts whole seconds and tolerates clock skew.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MODEL_WAIT_STATUS_DELAY_MS,
  nextModelWaitTickDelayMs,
  resolveModelWaitElapsedMs,
} from "../src/v4/modelWaitStatus.js";

const START = 1_790_000_000_000;

test("short waits keep the plain spinner", () => {
  assert.equal(resolveModelWaitElapsedMs(START, START), null);
  assert.equal(resolveModelWaitElapsedMs(START, START + MODEL_WAIT_STATUS_DELAY_MS - 1), null);
});

test("longer waits show whole elapsed seconds", () => {
  assert.equal(resolveModelWaitElapsedMs(START, START + MODEL_WAIT_STATUS_DELAY_MS), 2_000);
  assert.equal(resolveModelWaitElapsedMs(START, START + 42_700), 42_000);
  assert.equal(resolveModelWaitElapsedMs(START, START + 154_000), 154_000);
});

test("a start in the future or an invalid time shows nothing", () => {
  assert.equal(resolveModelWaitElapsedMs(START + 5_000, START), null);
  assert.equal(resolveModelWaitElapsedMs(Number.NaN, START), null);
});

test("the timer wakes when the status first appears and then on each second", () => {
  assert.equal(nextModelWaitTickDelayMs(START, START + 500), 1_500);
  assert.equal(nextModelWaitTickDelayMs(START, START + 2_000), 1_000);
  assert.equal(nextModelWaitTickDelayMs(START, START + 42_700), 300);
  assert.equal(nextModelWaitTickDelayMs(START + 5_000, START), MODEL_WAIT_STATUS_DELAY_MS);
});
