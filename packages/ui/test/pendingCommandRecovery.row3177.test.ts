// Row 3177: a message recorded on the client whose run was accepted but never stored by the agent
// (restart or a kill between admission and the first turn step) is offered once for retry instead
// of being dropped silently. Run with:
//   cd packages/ui && ../../node_modules/.bin/tsx --test test/pendingCommandRecovery.row3177.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { PendingCommandRegistry } from "../src/v4/pendingCommandRegistry.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const envelope = {
  commandId: "cmd-1",
  clientId: "client-1",
  sessionId: "s1",
  type: "sendText",
  payload: { text: "Do the thing" },
  issuedAt: Date.now(),
} as never;

test("row 3177: an unknown command that never started stays recoverable for one retry", () => {
  const storage = memoryStorage();
  const registry = new PendingCommandRegistry({ storage, now: () => Date.now() });
  registry.record(envelope);
  registry.applyAck(envelope, { status: "accepted", commandId: "cmd-1" } as never);
  registry.applyQuery({
    results: [{ key: { sessionId: "s1", commandId: "cmd-1" }, result: "unknown" }],
  } as never);
  const recoverable = registry.listRecoverable("s1");
  assert.equal(recoverable.length, 1);
  assert.equal(recoverable[0]?.recovery, "neverStarted");
  assert.equal(recoverable[0]?.replay.kind, "input");
});

test("row 3177: retry consumes the entry once; a second retry has nothing to send", () => {
  const storage = memoryStorage();
  const registry = new PendingCommandRegistry({ storage, now: () => Date.now() });
  registry.record(envelope);
  registry.applyQuery({
    results: [{ key: { sessionId: "s1", commandId: "cmd-1" }, result: "unknown" }],
  } as never);
  const replay = registry.consumeReplay({ sessionId: "s1", commandId: "cmd-1" });
  assert.equal(replay?.type, "sendText");
  assert.deepEqual(replay?.payload, { text: "Do the thing" });
  assert.equal(registry.consumeReplay({ sessionId: "s1", commandId: "cmd-1" }), null);
  assert.deepEqual(registry.listRecoverable("s1"), []);
});

test("row 3177: dismissal keeps the entry out of the recovery banner", () => {
  const storage = memoryStorage();
  const registry = new PendingCommandRegistry({ storage, now: () => Date.now() });
  registry.record(envelope);
  registry.applyQuery({
    results: [{ key: { sessionId: "s1", commandId: "cmd-1" }, result: "unknown" }],
  } as never);
  registry.dismissRecovery("s1", "cmd-1");
  assert.deepEqual(registry.listRecoverable("s1"), []);
  // A stored entry survives a renderer reload; it is still dismissed there.
  const reloaded = new PendingCommandRegistry({ storage, now: () => Date.now() });
  assert.deepEqual(reloaded.listRecoverable("s1"), []);
});
