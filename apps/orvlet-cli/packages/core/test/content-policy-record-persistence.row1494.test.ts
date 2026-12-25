// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/content-policy-record-persistence.row1494.test.ts
// A content-policy decision record is kept with the task (specs/content-policy-classification.md,
// "Record", "Kept with the task"): `decision_reported` with a record becomes a `runtime/policy_decision`
// session entry; a plain `/decide` report does not, and a failed save does not fail the turn.
import assert from "node:assert/strict";
import test from "node:test";
import { SESSION_ENTRY_POLICY_DECISION, SessionEventType } from "@orvlet/contracts";
import { persistDurableSessionEvent } from "../src/runtime/methods/event-durable-persistence.ts";

const record = {
  schema: "orvlet.policy-decision/1",
  policy: { id: "community-forum", version: "2026-10-18.1", digest: `sha256:${"a".repeat(64)}` },
  outcome: "labelled",
  label: "spam",
  confidence: "high",
  model: { providerId: "p", modelId: "m" },
  constrained: true,
  content: { kind: "text", sha256: "b".repeat(64), characters: 12 },
  decidedAt: "2026-10-18T00:00:00.000Z",
};

function event(payload: unknown) {
  return {
    id: "evt-1", sessionId: "s1", turnId: "t1", type: SessionEventType.DecisionReported,
    timestamp: new Date("2026-10-18T00:00:01.000Z"), sequenceNumber: 3, traceId: "x", payload,
  } as never;
}

function runtime(save: (entry: unknown) => Promise<void>, warnings: unknown[] = []) {
  return { sessionStore: { saveSessionEntry: save }, logger: { warn: (...args: unknown[]) => warnings.push(args) } } as never;
}

test("a decision report with a policy record is saved as a session entry without the content", async () => {
  const saved: Array<Record<string, unknown>> = [];
  await persistDurableSessionEvent.call(runtime(async (entry) => void saved.push(entry as Record<string, unknown>)), event({ summary: "Classification under …", status: "decided", policyDecision: record }), { traceId: "x" } as never);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0], {
    id: "policy-decision:evt-1",
    sessionID: "s1",
    type: SESSION_ENTRY_POLICY_DECISION,
    touchSession: false,
    time: { created: Date.parse("2026-10-18T00:00:01.000Z"), updated: Date.parse("2026-10-18T00:00:01.000Z") },
    data: { record, eventId: "evt-1", turnId: "t1" },
  });
});

test("a /decide report has no record and saves nothing; a failed save is logged, not thrown", async () => {
  const saved: unknown[] = [];
  await persistDurableSessionEvent.call(runtime(async (entry) => void saved.push(entry)), event({ summary: "Decision: a", status: "decided" }), { traceId: "x" } as never);
  assert.equal(saved.length, 0);
  const warnings: unknown[] = [];
  await persistDurableSessionEvent.call(runtime(async () => { throw new Error("disk full"); }, warnings), event({ status: "decided", policyDecision: record }), { traceId: "x" } as never);
  assert.equal(warnings.length, 1);
});
