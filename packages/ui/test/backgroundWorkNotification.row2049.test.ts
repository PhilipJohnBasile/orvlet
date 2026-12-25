import assert from "node:assert/strict";
import test from "node:test";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { collectTerminalTaskNotificationPayloads } from "../src/lib/taskNotificationOrchestrator.js";

function session(phase: string, hasBackgroundWork: boolean): SessionSummary {
  return { sessionId: "s1", title: "T", phase, hasBackgroundWork } as unknown as SessionSummary;
}
const fm = ((d: { defaultMessage?: string }) => d.defaultMessage ?? "x") as never;
const collect = (prev: SessionSummary, next: SessionSummary) =>
  collectTerminalTaskNotificationPayloads({
    previousBySessionId: new Map([["s1", prev]]),
    sessions: [next],
    formatMessage: fm,
  });

test("finished turn with background work does not notify; notifies when the work ends", () => {
  assert.equal(collect(session("running", false), session("completedSuccess", true)).length, 0);
  assert.equal(collect(session("completedSuccess", true), session("completedSuccess", false)).length, 1);
});
test("no background work: completion notifies once as before", () => {
  assert.equal(collect(session("running", false), session("completedSuccess", false)).length, 1);
  assert.equal(collect(session("completedSuccess", false), session("completedSuccess", false)).length, 0);
});
