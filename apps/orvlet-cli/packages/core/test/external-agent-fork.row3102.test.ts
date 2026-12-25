// Row 3102: forking an external task binds the new task to the agent's own forked session when the
// agent has one, and otherwise drops the native id so the fork starts from the kept conversation.
import assert from "node:assert/strict";
import test from "node:test";
import { bindForkedExternalAgentSession } from "../src/runtime/methods/external-agent-fork.ts";

function runtime(port: Record<string, unknown>) {
  const saved: Array<Record<string, unknown>> = [];
  return {
    saved,
    value: {
      externalAgent: {
        title: "Muse Code",
        binding: () => ({ version: 1, agentId: "muse", title: "Muse Code", useWorktree: false, acpSessionId: "old" }),
        ...port,
      },
      sessionStore: {
        saveSessionEntry: async (entry: Record<string, unknown>) => {
          saved.push(entry);
        },
      },
    },
  };
}

test("row 3102: a native fork keeps the agent's forked session id on the new task", async () => {
  const fork = runtime({
    forkSession: async () => ({ native: true, acpSessionId: "muse-forked", message: "Muse Code forked its session." }),
  });
  const outcome = await bindForkedExternalAgentSession.call(fork.value as never, { forkedSessionId: "task-fork", droppedMessages: false });
  assert.deepEqual(outcome, { native: true, message: "Muse Code forked its session." });
  assert.equal(fork.saved.length, 1);
  const nativeEntry = fork.saved[0]!;
  assert.equal(nativeEntry.id, "task-fork:external_agent");
  assert.equal((nativeEntry.data as Record<string, unknown>).acpSessionId, "muse-forked");
});

test("row 3102: an agent without a fork, or a fork that drops turns, starts a fresh session", async () => {
  const noFork = runtime({});
  const noForkOutcome = await bindForkedExternalAgentSession.call(noFork.value as never, { forkedSessionId: "task-fork", droppedMessages: false });
  assert.equal(noForkOutcome?.native, false);
  assert.equal((noFork.saved[0]!.data as Record<string, unknown>).acpSessionId, undefined);

  const drops = runtime({
    forkSession: async () => {
      throw new Error("must not fork when later turns are dropped");
    },
  });
  const dropped = await bindForkedExternalAgentSession.call(drops.value as never, { forkedSessionId: "task-fork", droppedMessages: true });
  assert.equal(dropped?.native, false);
  assert.match(dropped?.message ?? "", /fresh Muse Code session/u);
  assert.equal((drops.saved[0]!.data as Record<string, unknown>).acpSessionId, undefined);
});

test("row 3102: an Orvlet task (no external agent) writes no binding", async () => {
  const value = { externalAgent: undefined, sessionStore: { saveSessionEntry: async () => undefined } };
  assert.equal(await bindForkedExternalAgentSession.call(value as never, { forkedSessionId: "task-fork", droppedMessages: false }), undefined);
});
