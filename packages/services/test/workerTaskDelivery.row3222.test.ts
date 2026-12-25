// Production recovery coordinator with a recorded transport double; real runtime evidence is separate.
import assert from "node:assert/strict";
import test from "node:test";
import { readTrustedOrvletAgentV4Connection } from "../src/orvlet-agent/orvletAgentConnectionScope.js";
import { createWorkerTaskDelivery } from "../src/orvlet-agent/workerTaskDelivery.ts";

const worker = { taskId: "child", parentTaskId: "parent", workspacePath: "/same", workspaceIdentity: "remote:one:/same",
  workerStartReceipt: { requestId: "request", fingerprint: "a".repeat(64), traceId: "original-input",
    assignment: { prompt: "Original authorized assignment", parentBranchGeneration: 7 } } } as any;
function setup(known: boolean, disposition = "pending") {
  const calls: any[] = [];
  const errors: unknown[] = [];
  let delivered = 0;
  let hydrated = false;
  const delivery = createWorkerTaskDelivery({
    agent: {
      subscribeConversationV4: async () => { hydrated = true; return {ack: {subscriptionId: "worker-subscription"}}; },
      unsubscribeConversationV4: async () => {},
      queryConversationCommandsV4: async (input: any) => { assert.ok(hydrated, "hydrate the existing interruption projection before recovery"); assert.ok(readTrustedOrvletAgentV4Connection(input), "recovery query needs the existing trusted relay"); calls.push(["query", input]); return { results: [{ result: known ? { status: "accepted" } : "unknown" }] }; },
      sendConversationCommandV4: async (input: any) => { calls.push(["command", input]); return { status: "accepted", result: input.envelope.type === "deliverWorkerCompletion" ? { type: "deliverWorkerCompletion", disposition } : undefined }; },
    } as never,
    tasks: () => ({ resumeTask: async (input: any) => { calls.push(["resume", input]); }, sendPrompt: async (input: any) => { calls.push(["prompt", input]); } }) as never,
    delivered: async () => { delivered++; }, failed: error => errors.push(error),
  });
  return { calls, errors, delivery, delivered: () => delivered };
}

test("recovery preserves parent, remote route and original input; never re-prompts an admitted assignment", async () => {
  const s = setup(true);
  s.delivery.observe(worker, true); s.delivery.observe(worker, true);
  await s.delivery.settled();
  assert.deepEqual(s.calls.map(call => call[0]), ["resume", "query", "command", "command"]);
  assert.equal(s.calls[2][1].envelope.type, "recoverWorkerAssignment");
  assert.deepEqual(s.calls[2][1].envelope.payload, { parentSessionId: "parent", assignmentCommandId: "original-input", parentBranchGeneration: 7 });
  assert.ok(s.calls.every(call => call[1].workspaceIdentity === "remote:one:/same"));
  assert.equal(s.delivered(), 0); assert.deepEqual(s.errors, []);
});

test("crash before first admission reuses the saved prompt ID, and observed terminal delivery settles the receipt", async () => {
  const s = setup(false, "admitted");
  s.delivery.observe(worker, true); await s.delivery.settled();
  const prompt = s.calls.find(call => call[0] === "prompt")[1];
  assert.equal(prompt.traceId, "original-input"); assert.equal(prompt.content, "Original authorized assignment");
  assert.equal(s.delivered(), 1);
  const restarted = setup(true, "already_admitted");
  restarted.delivery.observe(worker, true); await restarted.delivery.settled();
  assert.equal(restarted.calls.some(call => call[0] === "prompt"), false);
  assert.equal(restarted.delivered(), 1);
});

test("live terminal observation never resumes a child or sends a synthetic prompt", async () => {
  const s = setup(true, "admitted");
  s.delivery.observe(worker); await s.delivery.settled();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0][1].envelope.type, "deliverWorkerCompletion");
  assert.equal(s.calls[0][1].envelope.payload.text, undefined);
});

test("a terminal edge arriving during a pending observation is reconciled after that observation", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let observations = 0;
  let delivered = 0;
  const delivery = createWorkerTaskDelivery({
    agent: { sendConversationCommandV4: async () => {
      observations++;
      if (observations === 1) await gate;
      return { status: "accepted", result: { type: "deliverWorkerCompletion", disposition: observations === 1 ? "pending" : "admitted" } };
    } } as never,
    tasks: () => ({} as never), delivered: async () => { delivered++; }, failed: error => { throw error; },
  });
  delivery.observe(worker); delivery.observe(worker); release();
  await delivery.settled();
  await new Promise(resolve => setImmediate(resolve));
  await delivery.settled();
  assert.equal(observations, 2);
  assert.equal(delivered, 1);
});
