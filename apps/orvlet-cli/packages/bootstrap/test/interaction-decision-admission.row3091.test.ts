// Actual registry, command executor and gateway; no model, subprocess or network.
import assert from "node:assert/strict";
import test from "node:test";
import { PERMISSION_FULL_ACCESS_OPTION_ID, type CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { V4InteractionRegistry } from "../src/orvlet-protocol-v4/interaction-registry.ts";
import { ConversationV4Gateway } from "../src/orvlet-protocol-v4/v4-gateway.ts";
import { V4CommandExecutor } from "../src/orvlet-protocol-v4/commands/executor.ts";

function fixture() {
  const interactions = new V4InteractionRegistry();
  const executor = new V4CommandExecutor({ interactions } as never);
  const gateway = new ConversationV4Gateway({ sessionExists: () => true, emitWireFrame() {},
    executeCommand: (value, admission) => executor.execute(value, admission),
  });
  let sequence = 0;
  const envelope = (id = "request", optionId = "rejectOnce"): CommandEnvelope => ({
    commandId: `decision-${++sequence}`, clientId: "fixture", sessionId: "task", type: "resolveInteraction",
    issuedAt: Date.now(), payload: { interactionId: id, answer: { optionId } },
  });
  return { interactions, gateway, envelope };
}

test("only delivered decisions are accepted; same command duplicates and late/unknown commands are noops", async () => {
  const f = fixture();
  try {
    const answers: unknown[] = [];
    f.interactions.register("request", (answer) => answers.push(answer));
    const first = f.envelope();
    assert.equal((await f.gateway.handleCommand(first)).status, "accepted");
    assert.equal((await f.gateway.handleCommand(first)).status, "duplicate");
    assert.equal(answers.length, 1);
    for (const id of ["request", "unknown"]) {
      const ack = await f.gateway.handleCommand(f.envelope(id));
      assert.equal(ack.status, "noop"); assert.equal(ack.reasonCode, "proto.alreadyResolved");
    }
    const full = await f.gateway.handleCommand(f.envelope("unknown", PERMISSION_FULL_ACCESS_OPTION_ID));
    assert.equal(full.status, "noop"); assert.equal(full.reasonCode, "proto.alreadyResolved");
  } finally { f.gateway.dispose(); }
});

test("another surface wins before a fresh command; undelivered changed decision cannot be accepted", async () => {
  const f = fixture();
  try {
    const answers: unknown[] = [];
    f.interactions.register("request", (answer) => answers.push(answer));
    assert.equal(f.interactions.resolve("request", { optionId: "allowOnce" }), true);
    const ack = await f.gateway.handleCommand(f.envelope());
    assert.equal(ack.status, "noop"); assert.equal(ack.reasonCode, "proto.alreadyResolved");
    assert.deepEqual(answers, [{ optionId: "allowOnce" }]);
  } finally { f.gateway.dispose(); }
});

test("a Full access grant in progress yields a retryable noop without dropping the registered decision", async () => {
  const f = fixture();
  let reject!: (error: Error) => void;
  const grant = new Promise<void>((_yes, no) => { reject = no; });
  try {
    const answers: unknown[] = [];
    f.interactions.register("request", (answer) => answers.push(answer), {
      sessionId: "task", kind: "other", fullAccess: () => grant,
    });
    const pending = f.interactions.resolveFullAccess("request", "task");
    const ack = await f.gateway.handleCommand(f.envelope());
    assert.equal(ack.status, "noop"); assert.equal(ack.reasonCode, "proto.interactionPending");
    assert.equal(answers.length, 0);
    reject(new Error("test grant failed")); await assert.rejects(pending);
    assert.equal((await f.gateway.handleCommand(f.envelope())).status, "accepted");
    assert.equal(answers.length, 1);
  } finally { f.gateway.dispose(); }
});
