// Unit harness for the production completion reader; no provider or desktop qualification.
import assert from "node:assert/strict";
import test from "node:test";
import { deliverWorkerCompletion } from "../src/runtime/methods/worker-task-completion.ts";

function setup(includePrivateAnswer = false) {
  const inputs = new Map<string, any>();
  const queued: any[] = [];
  const child = { id: "child", parentID: "parent", workspaceID: "remote:a:/p", directory: "/p" };
  const run = { version: 1, runId: "run-child", userMessageId: "assignment-message", turnNumber: 1,
    ai: { id: "pi", runner: "external", integration: "pi", title: "Pi", location: "agent" },
    workspaceKey: "remote:a:/p", cwd: "/p", status: "completed", startedAt: 1, endedAt: 2 };
  let failSave = false;
  const runtime = {
    sessionId: "parent", branchGeneration: 3, shuttingDown: false,
    ensureContextInitialized: async () => {}, rootTraceContext: {},
    sessionStore: {
      getSession: async (id: string) => id === "child" ? child : { id: "parent", directory: "/p", workspaceID: "remote:a:/p" },
      messages: async () => [
        { info: { id: "assignment-message", role: "user", anchor: { sourceCommandId: "assignment" } }, parts: [{ type: "text", text: "Do the work" }] },
        { info: { id: "answer", role: "assistant" }, parts: [{ type: "text", text: "Actual stored answer" }] },
        ...(includePrivateAnswer ? [{
          info: {
            id: "private-answer",
            role: "assistant",
            semantics: { source: "composer_shell_private", providerVisibility: "hidden" },
          },
          parts: [{ type: "text", text: "Private transcript text" }],
        }] : []),
      ],
      sessionEntries: async () => [{ data: run }],
      getSessionInputById: async (id: string) => inputs.get(id) ?? null,
      saveSessionInput: async (input: any) => {
        assert.equal(queued.length, 0, "durability must precede queue admission");
        if (failSave) throw new Error("disk unavailable");
        inputs.set(input.id, { ...input, status: "admitted" });
      },
    },
    enqueueRuntimeCommand: (command: any) => queued.push(command),
  };
  const request = { childSessionId: "child", assignmentCommandId: "assignment", parentBranchGeneration: 3 };
  return { runtime, request, child, run, inputs, queued, setFailSave: (value: boolean) => { failSave = value; } };
}

test("completion reads the actual child result and durably admits one stable wake", async () => {
  const s = setup();
  assert.equal(await deliverWorkerCompletion.call(s.runtime as never, s.request), "admitted");
  assert.equal(s.queued.length, 1);
  assert.match(s.queued[0].text, /Actual stored answer/);
  assert.equal(s.queued[0].id, "worker-completion:child:assignment");
  assert.equal(await deliverWorkerCompletion.call(s.runtime as never, s.request), "already_admitted");
  assert.equal(s.queued.length, 1);
  // Simulated process restart: only durable storage survives. Existing input recovery owns requeue.
  s.queued.length = 0;
  assert.equal(await deliverWorkerCompletion.call(s.runtime as never, s.request), "already_admitted");
  assert.equal(s.queued.length, 0);
});

test("no wake before durable save; retry uses the same id", async () => {
  const s = setup(); s.setFailSave(true);
  await assert.rejects(deliverWorkerCompletion.call(s.runtime as never, s.request), /disk unavailable/);
  assert.equal(s.queued.length, 0); assert.equal(s.inputs.size, 0);
  s.setFailSave(false);
  assert.equal(await deliverWorkerCompletion.call(s.runtime as never, s.request), "admitted");
});

test("completion omits provider-hidden child answers from the stored and queued notification", async () => {
  const s = setup(true);
  assert.equal(await deliverWorkerCompletion.call(s.runtime as never, s.request), "admitted");
  const stored = s.inputs.get("worker-completion:child:assignment");
  assert.match(stored.payload.text, /Actual stored answer/u);
  assert.doesNotMatch(stored.payload.text, /Private transcript text/u);
  assert.equal(s.queued[0].text, stored.payload.text);
});

test("stale branches, foreign parents and same-path remote workspaces cannot wake", async () => {
  for (const mutation of [
    (s: ReturnType<typeof setup>) => { s.runtime.branchGeneration = 4; },
    (s: ReturnType<typeof setup>) => { s.child.parentID = "another-parent"; },
    (s: ReturnType<typeof setup>) => { s.child.workspaceID = "remote:b:/p"; },
  ]) {
    const s = setup(); mutation(s);
    await assert.rejects(deliverWorkerCompletion.call(s.runtime as never, s.request));
    assert.equal(s.queued.length, 0); assert.equal(s.inputs.size, 0);
  }
});

test("a running or user-cancelled child never generates a successful wake", async () => {
  const s = setup(); s.run.status = "running";
  assert.equal(await deliverWorkerCompletion.call(s.runtime as never, s.request), "pending");
  assert.equal(s.inputs.size, 0);
  s.run.status = "cancelled";
  assert.equal(await deliverWorkerCompletion.call(s.runtime as never, s.request), "admitted");
  assert.equal(s.queued[0].wake, false);
});
