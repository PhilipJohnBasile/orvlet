// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/subagent-circuit-guard.row3410.test.ts
// specs/subagent-limits.md, "Runaway circuit breaker" (row 3410): the child's session events feed the breaker.
import assert from "node:assert/strict";
import test from "node:test";
import { CoreErrorType, SessionEventType, createSessionEvent, type SessionId } from "@orvlet/contracts";
import { runCompactSummaryModelRequest } from "../src/runtime/methods/compact-summary-model-request.ts";
import { createSubagentCircuitGuard, resolveSubagentCircuitLimits } from "../src/subagent/circuit-guard.ts";

const session = "sess_child" as SessionId;
const ev = (type: SessionEventType, payload: Record<string, unknown>) => createSessionEvent(type, session, payload, {} as never);
const scheduled = (id: string, tool: string, input: unknown) => ev(SessionEventType.ToolCallScheduled, { toolCallId: id, toolName: tool, input });
const failed = (id: string, message: string) => ev(SessionEventType.ToolCallError, { toolCallId: id, error: { type: "ToolExecutionFailed", message } });

function guard(limits: Parameters<typeof resolveSubagentCircuitLimits>[0], clock = { t: 1_000 }) {
  const trips: string[] = [];
  const g = createSubagentCircuitGuard({ limits, now: () => clock.t, onTrip: (trip) => trips.push(trip.message) });
  return { g, trips, clock };
}

test("the same failing tool call repeated trips the breaker once with a concise diagnostic", () => {
  const { g, trips } = guard({ repeatedFailureLimit: 3 });
  for (let i = 0; i < 5; i++) {
    g.observe(scheduled(`c${i}`, "Bash", { command: "npm test" }));
    g.observe(failed(`c${i}`, "exit 1: command not found"));
  }
  assert.equal(trips.length, 1);
  assert.match(trips[0]!, /circuit breaker: repeated-tool-failure/);
  assert.match(trips[0]!, /Last failing tool: Bash/);
  assert.equal(g.tripped?.reason, "repeated-tool-failure");
});

test("a success between failures resets the loop detector", () => {
  const { g, trips } = guard({ repeatedFailureLimit: 3 });
  for (let i = 0; i < 6; i++) {
    g.observe(scheduled(`f${i}`, "Bash", { command: "x" }));
    g.observe(failed(`f${i}`, "boom"));
    if (i % 2 === 1) g.observe(ev(SessionEventType.ToolCallResult, { toolCallId: `ok${i}` }));
  }
  assert.equal(trips.length, 0);
});

test("turn, token and wall-clock limits trip", () => {
  const turns = guard({ maxTurns: 2 });
  for (let i = 0; i < 3; i++) turns.g.observe(ev(SessionEventType.ModelComplete, { usage: { inputTokens: 1, outputTokens: 1 } }));
  assert.equal(turns.g.tripped?.reason, "turn-limit");

  const tokens = guard({ maxTokens: 100 });
  tokens.g.observe(ev(SessionEventType.ModelComplete, { usage: { inputTokens: 90, outputTokens: 20 } }));
  assert.equal(tokens.g.tripped?.reason, "token-limit");

  const wall = guard({ maxWallClockMs: 5_000 });
  wall.clock.t += 6_000;
  wall.g.observe(ev(SessionEventType.ModelComplete, { usage: { inputTokens: 1, outputTokens: 1 } }));
  assert.equal(wall.g.tripped?.reason, "wall-clock-limit");
});

test("the last permitted answer may finish but another request cannot reach the provider", () => {
  for (const [limits, reason] of [
    [{ maxTurns: 2, maxTokens: 100 }, "turn-limit"],
    [{ maxTurns: 3, maxTokens: 30 }, "token-limit"],
  ] as const) {
    const { g, trips } = guard(limits);
    for (let i = 0; i < 2; i++) {
      g.observe(ev(SessionEventType.ModelRequest, {}));
      g.observe(ev(SessionEventType.ModelComplete, { usage: { inputTokens: 10, outputTokens: 5 } }));
    }
    assert.equal(trips.length, 0);
    g.observe(ev(SessionEventType.ModelRequest, {}));
    assert.equal(g.tripped?.reason, reason);
    assert.equal(g.tripped?.turns, 2);
    assert.equal(g.tripped?.tokens, 30);
    g.observe(ev(SessionEventType.ModelRequest, {}));
    assert.equal(trips.length, 1, "a tripped guard is terminal");
  }
});

test("the timer trips a child stuck inside one command and disposes cleanly", () => {
  const clock = { t: 0 };
  let tick: (() => void) | undefined;
  const trips: string[] = [];
  const g = createSubagentCircuitGuard({
    limits: { maxWallClockMs: 2_000 }, now: () => clock.t, onTrip: (t) => trips.push(t.reason),
    setInterval: ((fn: () => void) => { tick = fn; return 1 as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval,
    clearInterval: (() => { tick = undefined; }) as typeof clearInterval,
  });
  g.start();
  clock.t = 1_000; tick?.();
  assert.equal(trips.length, 0);
  clock.t = 2_500; tick?.();
  assert.deepEqual(trips, ["wall-clock-limit"]);
  g.dispose(); g.dispose();
  assert.equal(tick, undefined);
});

test("invalid overrides fall back to the defaults", () => {
  const limits = resolveSubagentCircuitLimits({ maxTurns: -1, maxTokens: 1.5, maxWallClockMs: 60_000 });
  assert.equal(limits.maxTurns, 200);
  assert.equal(limits.maxTokens, 5_000_000);
  assert.equal(limits.maxWallClockMs, 60_000);
});

test("environment variables set process-wide limits and the config wins", async () => {
  const { readSubagentCircuitEnv } = await import("../src/subagent/circuit-guard.ts");
  const env = readSubagentCircuitEnv({ ORVLET_SUBAGENT_MAX_TURNS: "7", ORVLET_SUBAGENT_MAX_WALL_CLOCK_SEC: "90", ORVLET_SUBAGENT_MAX_TOKENS: "abc" });
  assert.deepEqual(env, { maxTurns: 7, maxWallClockMs: 90_000 });
});

test("a limit tripped by the compaction request prevents the first model call", async () => {
  const abort = new AbortController();
  const guard = createSubagentCircuitGuard({ limits: { maxTokens: 30 }, onTrip: trip => abort.abort(trip.message) });
  guard.observe(ev(SessionEventType.ModelComplete, { usage: { inputTokens: 25, outputTokens: 5 } }));
  assert.equal(guard.tripped, undefined);
  guard.observe(ev(SessionEventType.ModelRequest, {}));
  assert.equal(abort.signal.aborted, true);
  let calls = 0;
  const attempted = () => { calls++; throw new Error("Unexpected model invocation"); };
  await assert.rejects(runCompactSummaryModelRequest({
    request: { messages: [], traceContext: {} as never, abortSignal: abort.signal },
    model: { streamText: attempted, generateText: attempted } as never,
  }), { type: CoreErrorType.TurnCancelled });
  assert.equal(calls, 0);
});

test("cancellation between stream failure and replacement prevents the fallback provider call", async () => {
  const controller = new AbortController();
  let starts = 0;
  let replacements = 0;
  await assert.rejects(runCompactSummaryModelRequest({
    request: { messages: [], traceContext: {} as never, abortSignal: controller.signal },
    logger: { warn: () => controller.abort() } as never,
    model: {
      streamText() { starts++; throw new Error("Stream ended before content"); },
      async generateText() { replacements++; throw new Error("Unexpected replacement"); },
    } as never,
  }), { type: CoreErrorType.TurnCancelled });
  assert.equal(starts, 1);
  assert.equal(controller.signal.aborted, true);
  assert.equal(replacements, 0);
});
