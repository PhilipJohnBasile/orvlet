// Row 2555: automatic session reconnect for up to a minute, then a clear stop. The pure schedule
// decides the delays and the message; the Electron fixture proves the retry on a real dropped host.
import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_RECONNECT_WINDOW_MS,
  autoReconnectMessage,
  isAutoReconnectError,
  isSubscriptionDown,
  nextAutoReconnect,
} from "../src/v4/autoReconnect.ts";

test("the retry starts within a second and backs off, never past the minute", () => {
  assert.deepEqual(nextAutoReconnect(0, 0), { delayMs: 1_000, remainingMs: AUTO_RECONNECT_WINDOW_MS });
  assert.deepEqual(nextAutoReconnect(1, 1_000), { delayMs: 1_000, remainingMs: 59_000 });
  assert.deepEqual(nextAutoReconnect(2, 2_000), { delayMs: 2_000, remainingMs: 58_000 });
  assert.deepEqual(nextAutoReconnect(5, 12_000), { delayMs: 8_000, remainingMs: 48_000 });
  // A retry near the end waits only for what is left, so the window is never extended.
  assert.deepEqual(nextAutoReconnect(7, 55_000), { delayMs: 5_000, remainingMs: 5_000 });
  assert.equal(nextAutoReconnect(8, 60_000), null);
  assert.equal(nextAutoReconnect(20, 90_000), null);
});

test("only a connection failure is retried; a task the host says is gone is not", () => {
  assert.equal(isAutoReconnectError("The connection was closed before the task could be read."), true);
  assert.equal(isAutoReconnectError("timeout waiting for the session snapshot"), true);
  assert.equal(isAutoReconnectError("sessionNotFound"), false);
  assert.equal(isAutoReconnectError("The subscription failed for an unspecified reason."), true);
});

test("one down episode spans the connecting phases of its own retries", () => {
  // The first subscribe of a session is connecting with no error yet: not an episode.
  assert.equal(isSubscriptionDown("connecting", null), false);
  assert.equal(isSubscriptionDown("live", null), false);
  assert.equal(isSubscriptionDown("closed", "boom"), false);
  // After a failure the store keeps lastError through the retry's connecting phase, so the
  // one-minute window is not restarted by each attempt (row 2555 exhausted leg).
  assert.equal(isSubscriptionDown("error", "Orvlet Agent runtime is not running"), true);
  assert.equal(isSubscriptionDown("connecting", "Orvlet Agent runtime is not running"), true);
  assert.equal(isSubscriptionDown("live", "stale"), false);
});

test("the user is told how long is left, then that it stopped and the queue is kept", () => {
  assert.equal(autoReconnectMessage({ phase: "idle", attempt: 0, remainingMs: 0 }), null);
  const waiting = autoReconnectMessage({ phase: "waiting", attempt: 3, remainingMs: 47_200 });
  assert.match(waiting ?? "", /Reconnecting automatically \(48 s left\)/u);
  assert.match(waiting ?? "", /Queued messages are kept/u);
  assert.match(autoReconnectMessage({ phase: "exhausted", attempt: 8, remainingMs: 0 }) ?? "", /within a minute/u);
});
