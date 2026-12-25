// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/command-inbox-epoch-fence.test.ts
// specs/dots.md, "Owner fencing of live controls": a command built from an earlier run of a session
// (another log epoch) is answered stale and never executed by the current owner.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CommandInbox } from "../src/orvlet-protocol-v4/command-inbox.ts";

const SESSION = "sess_fence";
const CURRENT_EPOCH = "epoch-after-restart";

function inbox() {
  return new CommandInbox({
    getRevision: (sessionId) => (sessionId === SESSION ? 7 : null),
    getLogEpoch: (sessionId) => (sessionId === SESSION ? CURRENT_EPOCH : null),
  });
}

function envelope(type: string, payload: Record<string, unknown>, baseLogEpoch?: string) {
  return {
    commandId: randomUUID(),
    clientId: "client-test",
    sessionId: SESSION,
    type,
    payload,
    issuedAt: Date.now(),
    ...(baseLogEpoch ? { baseLogEpoch } : {}),
  };
}

for (const [type, payload] of [
  ["stop", {}],
  ["cancelBackgroundWork", { workId: "work-1" }],
  ["messageSubagent", { childSessionId: "sess_child", message: "Summarize instead." }],
] as const) {
  test(`${type} built from an earlier run is answered stale and not executed`, async () => {
    const outcome = await inbox().handle(envelope(type, payload, "epoch-before-restart"));
    assert.equal(outcome.kind, "ack");
    assert.equal(outcome.ack.status, "stale");
    assert.equal(outcome.ack.reasonCode, "proto.staleLogEpoch");
  });

  test(`${type} built from the current run is admitted`, async () => {
    const outcome = await inbox().handle(envelope(type, payload, CURRENT_EPOCH));
    assert.equal(outcome.kind, "execute", JSON.stringify(outcome.ack));
  });

  test(`${type} without an epoch keeps its previous admission`, async () => {
    const outcome = await inbox().handle(envelope(type, payload));
    assert.equal(outcome.kind, "execute", JSON.stringify(outcome.ack));
  });
}
