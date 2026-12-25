// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/stop-requested-event.test.ts
// An accepted user Stop is recorded as one `turn_stop_requested` event before the run is aborted
// (specs/stop.md, "Feedback"). Only a stop that asks for it records it; a mismatched or idle stop,
// and an internal preemption, record nothing. A failed append never fails the stop.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { stopActiveForegroundExecution } from "../src/runtime/methods/foreground-command-lifecycle.ts";

function fakeRuntime(options: { failAppend?: boolean } = {}) {
  const controller = new AbortController();
  const order: string[] = [];
  const appended: SessionEvent[] = [];
  const warnings: string[] = [];
  controller.signal.addEventListener("abort", () => order.push("abort"));
  const runtime = {
    sessionId: "sess_1",
    rootTraceContext: { traceId: "trace_root" },
    activeTurn: { turnId: "turn_1", traceContext: { traceId: "trace_turn", turnId: "turn_1" } },
    activeForegroundExecution: {
      controller,
      disposeParentAbort: () => undefined,
      foregroundExecutionId: "fx_1",
      preserveQueueAutoDrainOnCancel: false,
    },
    executionPort: undefined,
    logger: { warn: (message: string) => warnings.push(message), info: () => undefined },
    appendEvent: async (event: SessionEvent) => {
      order.push(`append:${event.type}`);
      if (options.failAppend) throw new Error("store unavailable");
      appended.push(event);
    },
  };
  const stop = (stopOptions: Parameters<typeof stopActiveForegroundExecution>[0]) =>
    stopActiveForegroundExecution.call(runtime as never, stopOptions);
  return { runtime, controller, order, appended, warnings, stop };
}

test("an accepted stop that asks for it appends turn_stop_requested before the abort", async () => {
  const fake = fakeRuntime();
  const result = fake.stop({ expectedForegroundExecutionId: "fx_1", recordStopRequest: true });
  assert.equal(result.kind, "stopped");
  assert.ok(result.kind === "stopped" && result.stopRequestRecorded, "the caller can wait for the record");
  await (result.kind === "stopped" ? result.stopRequestRecorded : undefined);
  assert.deepEqual(fake.order, [`append:${SessionEventType.TurnStopRequested}`, "abort"]);
  assert.equal(fake.appended.length, 1);
  const event = fake.appended[0]!;
  assert.deepEqual(event.payload, { foregroundExecutionId: "fx_1" });
  assert.equal(event.turnId, "turn_1");
  assert.equal(event.sessionId, "sess_1");
  assert.equal(fake.controller.signal.aborted, true);
});

test("a stop that does not ask for it, a mismatched stop and an idle runtime record nothing", async () => {
  const internal = fakeRuntime();
  const preempted = internal.stop({ reason: "send queued now" });
  assert.equal(preempted.kind, "stopped");
  assert.equal(preempted.kind === "stopped" ? preempted.stopRequestRecorded : "x", undefined);
  assert.deepEqual(internal.appended, []);

  const mismatch = fakeRuntime();
  const result = mismatch.stop({ expectedForegroundExecutionId: "fx_other", recordStopRequest: true });
  assert.equal(result.kind, "mismatch");
  assert.equal(mismatch.controller.signal.aborted, false);
  assert.deepEqual(mismatch.appended, []);

  // A second stop of an execution that is already stopping is idle and records nothing more.
  const twice = fakeRuntime();
  const first = twice.stop({ expectedForegroundExecutionId: "fx_1", recordStopRequest: true });
  await (first.kind === "stopped" ? first.stopRequestRecorded : undefined);
  const second = twice.stop({ expectedForegroundExecutionId: "fx_1", recordStopRequest: true });
  assert.equal(second.kind, "idle");
  assert.equal(twice.appended.length, 1);
});

test("a failed append is logged and never fails or delays the stop", async () => {
  const fake = fakeRuntime({ failAppend: true });
  const result = fake.stop({ expectedForegroundExecutionId: "fx_1", recordStopRequest: true });
  assert.equal(result.kind, "stopped");
  assert.equal(fake.controller.signal.aborted, true);
  await assert.doesNotReject(async () => {
    await (result.kind === "stopped" ? result.stopRequestRecorded : undefined);
  });
  assert.deepEqual(fake.warnings, ["Recording the stop request failed"]);
});
