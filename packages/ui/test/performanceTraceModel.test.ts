import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acceptPerformanceTraceState,
  describePerformanceTrace,
} from "../src/settings/performanceTraceModel.js";
import type { PerformanceTraceState } from "@orvlet/shared";

test("a late initial read cannot replace a newer trace-state event", () => {
  const recording: PerformanceTraceState = {
    revision: 2,
    phase: "recording",
    recoveryDirectory: "/traces",
  };
  const initial: PerformanceTraceState = {
    revision: 0,
    phase: "idle",
    recoveryDirectory: "/traces",
  };
  assert.equal(acceptPerformanceTraceState(recording, initial), recording);
  assert.equal(acceptPerformanceTraceState(null, recording), recording);
  const ready = { ...recording, revision: 4, phase: "ready" as const, sizeBytes: 1024 };
  assert.equal(acceptPerformanceTraceState(recording, ready), ready);
});

test("status labels distinguish unknown stop failures from a stopped but unreadable trace", () => {
  const base = { revision: 2, recoveryDirectory: "/traces" };
  assert.match(describePerformanceTrace({ ...base, phase: "stop-failed" }), /state is unknown/);
  assert.match(
    describePerformanceTrace({ ...base, phase: "file-failed" }),
    /Recording has stopped/,
  );
  assert.match(describePerformanceTrace({ ...base, phase: "ready", sizeBytes: 1024 }), /1.0 KiB/);
  assert.match(
    describePerformanceTrace({ ...base, phase: "idle", savedPath: "/chosen/trace.json" }),
    /Saved to \/chosen\/trace.json/,
  );
});
