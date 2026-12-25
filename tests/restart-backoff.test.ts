// Run with: pnpm exec tsx --test tests/restart-backoff.test.ts
// specs/process-lifecycle.md, "Restart backoff and crash-loop stop": the shared restart policy.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RESTART_BACKOFF_OPTIONS,
  RestartBackoff,
  waitForRestartDelay,
} from "../packages/shared/src/restart-backoff.ts";

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("defaults: 0.5 s growing to a 30 s cap, five fast failures in 60 s, healthy after 30 s", () => {
  assert.deepEqual({ ...DEFAULT_RESTART_BACKOFF_OPTIONS }, {
    initialDelayMs: 500,
    maxDelayMs: 30_000,
    jitterRatio: 0.2,
    failureWindowMs: 60_000,
    maxFailuresInWindow: 5,
    healthyAfterMs: 30_000,
  });
});

test("the first failure restarts at once, later ones wait longer with jitter, up to the cap", () => {
  const time = clock();
  // random() = 0.5 is no jitter; the window is long enough to never block here.
  const backoff = new RestartBackoff(
    { maxFailuresInWindow: 100 },
    { now: time.now, random: () => 0.5 },
  );
  const delays: number[] = [];
  for (let failure = 0; failure < 10; failure += 1) {
    const decision = backoff.nextStart();
    assert.equal(decision.kind, "start");
    if (decision.kind !== "start") return;
    delays.push(decision.delayMs);
    time.advance(decision.delayMs);
    const startedAt = time.now();
    time.advance(100);
    backoff.recordExit({ startedAt, unexpected: true });
  }
  assert.deepEqual(delays, [0, 0, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);

  const jittered = new RestartBackoff({}, { now: time.now, random: () => 1 });
  for (let failure = 0; failure < 3; failure += 1) {
    jittered.recordExit({ startedAt: time.now() - 10, unexpected: true });
  }
  // Third failure: 1 000 ms · (1 + 0.2).
  const decision = jittered.nextStart();
  assert.equal(decision.kind === "start" ? decision.delayMs : -1, 1_200);
});

test("five fast failures within a minute stop restarts; failures spread over time do not", () => {
  const time = clock();
  const backoff = new RestartBackoff({ jitterRatio: 0 }, { now: time.now });
  for (let failure = 1; failure <= 4; failure += 1) {
    assert.equal(backoff.recordExit({ startedAt: time.now() - 50, unexpected: true }), false);
    time.advance(1_000);
  }
  assert.equal(backoff.recordExit({ startedAt: time.now() - 50, unexpected: true }), true);
  const decision = backoff.nextStart();
  assert.equal(decision.kind, "blocked");
  assert.equal(decision.kind === "blocked" ? decision.failureCount : 0, 5);

  const spread = new RestartBackoff({ jitterRatio: 0 }, { now: time.now });
  for (let failure = 0; failure < 12; failure += 1) {
    assert.equal(spread.recordExit({ startedAt: time.now() - 50, unexpected: true }), false);
    time.advance(20_000); // at most three failures fall inside any 60 s window
  }
  assert.equal(spread.blocked, false);
});

test("a healthy run resets the policy; expected stops never count", () => {
  const time = clock();
  const backoff = new RestartBackoff({ jitterRatio: 0 }, { now: time.now });
  for (let failure = 0; failure < 4; failure += 1) {
    backoff.recordExit({ startedAt: time.now() - 50, unexpected: true });
  }
  assert.equal(backoff.snapshot().failureCount, 4);
  // An expected stop (idle recycle, quit) after a short run changes nothing.
  assert.equal(backoff.recordExit({ startedAt: time.now() - 50, unexpected: false }), false);
  assert.equal(backoff.snapshot().failureCount, 4);
  // A crash after 30 s of healthy running restarts at once and starts counting from zero.
  assert.equal(backoff.recordExit({ startedAt: time.now() - 30_000, unexpected: true }), false);
  assert.deepEqual(backoff.nextStart(), { kind: "start", delayMs: 0 });
  assert.equal(backoff.snapshot().failureCount, 0);
});

test("reset after a stop allows one start; another fast failure stops again at once", () => {
  const time = clock();
  const backoff = new RestartBackoff({ jitterRatio: 0 }, { now: time.now });
  for (let failure = 0; failure < 5; failure += 1) {
    backoff.recordExit({ startedAt: time.now() - 50, unexpected: true });
  }
  assert.equal(backoff.blocked, true);
  backoff.reset();
  assert.deepEqual(backoff.nextStart(), { kind: "start", delayMs: 0 });
  assert.equal(backoff.recordExit({ startedAt: time.now() - 50, unexpected: true }), true);
  assert.equal(backoff.blocked, true);
  // Reset, then a healthy run: back to normal.
  backoff.reset();
  backoff.recordExit({ startedAt: time.now() - 40_000, unexpected: true });
  assert.equal(backoff.blocked, false);
  assert.equal(backoff.recordExit({ startedAt: time.now() - 50, unexpected: true }), false);
});

test("waitForRestartDelay resolves after the delay and rejects when aborted", async () => {
  await waitForRestartDelay(0);
  const startedAt = Date.now();
  await waitForRestartDelay(30);
  assert.ok(Date.now() - startedAt >= 25);
  const controller = new AbortController();
  const waiting = waitForRestartDelay(10_000, controller.signal);
  controller.abort(new Error("cancelled"));
  await assert.rejects(waiting, /cancelled/);
});
