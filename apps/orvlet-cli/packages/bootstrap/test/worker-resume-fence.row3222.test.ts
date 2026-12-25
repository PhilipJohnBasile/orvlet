import assert from "node:assert/strict";
import test from "node:test";
import { interruptedTurnHandlers } from "../src/orvlet-protocol-v4/commands/handlers/interrupted-turn.js";
import { subagentMessageHandlers } from "../src/orvlet-protocol-v4/commands/handlers/subagent-message.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const barrier = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };

test("worker completion waits across interruption resolution and resumed anchor creation", async () => {
  const resolution = barrier(), continuation = barrier();
  let interruption: unknown = { anchorMessageId: "anchor", reason: "ended", unknownToolCalls: [], pendingModelStep: true };
  let deliveries = 0;
  const child = { app: { sessionId: "child", runtime: { getActiveTurnInfo: () => undefined,
    resumeInterruptedTurn: () => continuation.promise } } };
  const parent = { app: { runtime: { deliverWorkerCompletion: async () => { deliveries++; return "admitted"; } } } };
  const host = { getRecord: (id: string) => id === "child" ? child : parent,
    getTurnInterruption: () => interruption,
    resolveTurnInterruption: async () => { interruption = null; await resolution.promise; } };
  const resume = interruptedTurnHandlers.resumeInterruptedTurn(host as never, { sessionId: "child", commandId: "worker-resume:assignment:anchor", payload: { anchorMessageId: "anchor" } } as never);
  const deliver = () => subagentMessageHandlers.deliverWorkerCompletion(host as never, { sessionId: "parent", payload: { childSessionId: "child", assignmentCommandId: "assignment", parentBranchGeneration: 0 } } as never);
  await tick();
  assert.deepEqual(await deliver(), { type: "deliverWorkerCompletion", disposition: "pending" });
  assert.equal(deliveries, 0, "The old cancelled run cannot consume completion during resolution");
  resolution.release(); await resume;
  assert.deepEqual(await deliver(), { type: "deliverWorkerCompletion", disposition: "pending" });
  continuation.release(); await tick(); await tick();
  assert.deepEqual(await deliver(), { type: "deliverWorkerCompletion", disposition: "admitted" });
  assert.equal(deliveries, 1);
});

test("failed resume resolution releases the child lock and leaves ordinary cancellation deliverable", async () => {
  const child = { activeAbortController: undefined as AbortController | undefined, app: { sessionId: "child", runtime: { getActiveTurnInfo: () => undefined } } };
  let resumed = false;
  const host = { getRecord: () => child,
    getTurnInterruption: () => ({ anchorMessageId: "anchor", reason: "ended", unknownToolCalls: [] }),
    resolveTurnInterruption: async () => { resumed = Boolean(child.activeAbortController); throw new Error("resolution refused"); } };
  await assert.rejects(interruptedTurnHandlers.resumeInterruptedTurn(host as never, { sessionId: "child", payload: { anchorMessageId: "anchor" } } as never), /resolution refused/u);
  assert.equal(resumed, true, "The lock precedes asynchronous resolution");
  assert.equal(child.activeAbortController, undefined);
  const parent = { app: { runtime: { deliverWorkerCompletion: async () => "admitted" } } };
  const ordinary = { getRecord: (id: string) => id === "child" ? child : parent, getTurnInterruption: () => null };
  assert.deepEqual(await subagentMessageHandlers.deliverWorkerCompletion(ordinary as never, { sessionId: "parent", payload: { childSessionId: "child" } } as never), { type: "deliverWorkerCompletion", disposition: "admitted" });
});
