import assert from "node:assert/strict";
import test from "node:test";
import { runTaskQueueControl } from "../src/v4/taskQueueControl.js";
import type { V4ConversationContextValue } from "../src/v4/V4ConversationContext.js";

function fixture(count = 25) {
  let released = 0;
  const commands: Array<Record<string, any>> = [];
  const snapshot = {
    sessionId: "a",
    revision: 10,
    queue: {
      items: Array.from({ length: count }, (_, i) => ({
        queueItemId: `q${i}`,
        text: `line\n ${"x".repeat(350)}`,
        kind: i === 0 ? "compact" : "sendText",
        dispatch: { state: "queued" },
        delivery: { admitted: "queue" },
      })),
    },
  };
  const state = { status: "live", snapshot };
  const port = {
    layer: {
      acquire: (id: string) => {
        assert.equal(id, "a");
        return { store: { getState: () => state }, release: () => released++ };
      },
    },
    sendCommand: async (command: Record<string, any>) => {
      commands.push(command);
      assert.equal(command.baseRevision, snapshot.revision);
      snapshot.queue.items = snapshot.queue.items.filter(
        (item) => item.queueItemId !== command.payload.queueItemId,
      );
      snapshot.revision++;
      return { commandId: command.commandId, status: "accepted" };
    },
  } as unknown as Pick<V4ConversationContextValue, "layer" | "sendCommand">;
  return { port, state, commands, released: () => released };
}

test("live list is bounded, normalized and refreshed on each call; never writes", async () => {
  const h = fixture();
  const first = await runTaskQueueControl(h.port, { taskId: "a", action: "list" });
  assert.ok(first.ok);
  const result = first.result as any;
  assert.equal(result.total, 25);
  assert.equal(result.messages.length, 20);
  assert.equal(result.messages[0].text.length, 300);
  assert.doesNotMatch(result.messages[0].text, /\n/u);
  h.state.snapshot.queue.items = [];
  const second = await runTaskQueueControl(h.port, { taskId: "a", action: "list" });
  assert.ok(second.ok);
  assert.equal((second.result as any).total, 0);
  assert.equal(h.commands.length, 0);
  assert.equal(h.released(), 2);
});

test("both drain modes use newest CAS revisions, cap at 20 and leave compact intents", async () => {
  for (const mode of ["send", "discard"] as const) {
    const h = fixture();
    const out = await runTaskQueueControl(h.port, { taskId: "a", action: "drain", mode });
    assert.ok(out.ok);
    assert.equal((out.result as any).drained, 20);
    assert.equal(h.commands.length, 20);
    assert.equal(h.state.snapshot.queue.items[0]?.kind, "compact");
    assert.equal(h.commands[0]?.type, mode === "send" ? "sendQueuedNow" : "deleteQueueItem");
    if (mode === "send") assert.equal(h.commands[0]?.payload.sendNowMode, "join");
    assert.equal(h.released(), 1);
  }
});

test("cancellation and disconnected cached snapshots cannot produce a read or write", async () => {
  const h = fixture();
  h.state.status = "error";
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runTaskQueueControl(h.port, { taskId: "a", action: "list" }, controller.signal),
    /cancelled/u,
  );
  assert.equal(h.commands.length, 0);
  assert.equal(h.released(), 1);
});

test("drain stops after the first rejected command", async () => {
  const h = fixture(3);
  let calls = 0;
  h.port.sendCommand = async () => {
    calls++;
    return { status: "rejected" } as never;
  };
  const out = await runTaskQueueControl(h.port, { taskId: "a", action: "drain", mode: "discard" });
  assert.ok(out.ok);
  assert.equal((out.result as any).drained, 0);
  assert.equal(calls, 1);
});


test("a disconnect after an accepted drain cannot return a stale successful queue total", async () => {
  const h = fixture(2);
  h.port.sendCommand = async () => { h.state.status = "error"; return { status: "accepted" } as never; };
  await assert.rejects(runTaskQueueControl(h.port, { taskId: "a", action: "drain", mode: "discard" }), /snapshot became unavailable/u);
  assert.equal(h.released(), 1);
});


test("ACK before live frames waits for its own item, returns the actual total and uses the next owner CAS revision", async () => {
  for (const mode of ["send", "discard"] as const) {
    const h = fixture(3); let ownerRevision = 10;
    h.port.sendCommand = async (command: any) => {
      assert.equal(command.baseRevision, ownerRevision, "another write must wait for the committed owner view"); h.commands.push(command);
      const decision = ++ownerRevision, committed = ++ownerRevision;
      setTimeout(() => { h.state.snapshot.revision = decision; }, 5);
      setTimeout(() => { h.state.snapshot.queue.items = h.state.snapshot.queue.items.filter(item => item.queueItemId !== command.payload.queueItemId); h.state.snapshot.revision = committed; }, 20);
      return { commandId: command.commandId, status: "accepted", revisionAtDecision: decision } as any;
    };
    const out = await runTaskQueueControl(h.port, { taskId: "a", action: "drain", mode }); assert.ok(out.ok);
    assert.equal((out.result as any).drained, 2); assert.equal((out.result as any).total, 1); assert.equal(h.commands.length, 2); assert.equal(h.released(), 1);
  }
});

test("cancellation while an accepted command awaits projection sends no next write", async () => {
  const h = fixture(3), controller = new AbortController(); let writes = 0;
  h.port.sendCommand = async () => { writes++; setTimeout(() => controller.abort(), 5); return { status: "accepted", revisionAtDecision: 11 } as any; };
  await assert.rejects(runTaskQueueControl(h.port, { taskId: "a", action: "drain", mode: "discard" }, controller.signal), /cancelled/u);
  assert.equal(writes, 1); assert.equal(h.released(), 1);
});

test("send drain never promotes an already admitted guide or the replacement guide created by Join", async () => {
  const h = fixture(3);
  h.state.snapshot.queue.items[1]!.delivery.admitted = "guide";
  h.port.sendCommand = async (command: any) => {
    h.commands.push(command);
    assert.equal(command.payload.queueItemId, "q2");
    h.state.snapshot.queue.items = h.state.snapshot.queue.items.filter(item => item.queueItemId !== "q2");
    h.state.snapshot.queue.items.push({ ...h.state.snapshot.queue.items[1]!, queueItemId: "joined-guide", delivery: { admitted: "guide" } });
    h.state.snapshot.revision++;
    return { status: "accepted", revisionAtDecision: h.state.snapshot.revision } as any;
  };
  const out = await runTaskQueueControl(h.port, { taskId: "a", action: "drain", mode: "send" });
  assert.ok(out.ok); assert.equal((out.result as any).drained, 1); assert.equal((out.result as any).total, 3);
  assert.equal(h.commands.length, 1); assert.equal(h.released(), 1);
});
