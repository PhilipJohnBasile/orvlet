import assert from "node:assert/strict";
import test from "node:test";
import { agentDataToolEntry } from "../src/tool/handlers/agent-data.js";
import { isToolHandlerFailure } from "../src/tool/executor/errors.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

function context(port: Partial<NonNullable<ToolExecutionContext["agentDataPort"]>>, signal?: AbortSignal) {
  return { agentDataPort: port, abortSignal: signal } as ToolExecutionContext;
}

const run = agentDataToolEntry.handler;

test("a failed store operation reports a tool failure even if the handler resolves", async () => {
  const locked = "The agent database stayed locked for 5,002 ms.";
  const reply = await run({ action: "set", key: "one", value: 1 }, context({
    set: async () => { throw new Error(locked); },
  }));
  assert.ok(isToolHandlerFailure(reply));
  assert.equal(reply.message, "Not done: " + locked);
  const invalid = await run({ action: "delete" }, context({}));
  assert.ok(isToolHandlerFailure(invalid));
  assert.match(invalid.message, /needs a key/u);
});

test("absent keys are successful reads and deletes", async () => {
  const ctx = context({ get: async () => undefined, delete: async () => false });
  for (const action of ["get", "delete"]) {
    assert.partialDeepStrictEqual(await run({ action, key: "missing" }, ctx), { status: "success" });
  }
});

test("cancelling a blocked store call interrupts once and preserves the Stop reason", async () => {
  const ctrl = new AbortController();
  let interrupts = 0;
  const reason = new Error("Stopped");
  const ctx = context({
    interrupt: () => { interrupts++; },
    get: async (_, call) => {
      assert.equal(call?.signal, ctrl.signal);
      ctrl.abort(reason);
      throw ctrl.signal.reason;
    },
  }, ctrl.signal);
  await assert.rejects(run({ action: "get", key: "one" }, ctx), reason);
  assert.equal(interrupts, 1);
});
