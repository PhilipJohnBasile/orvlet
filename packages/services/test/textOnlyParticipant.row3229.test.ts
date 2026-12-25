import assert from "node:assert/strict";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { createTextOnlyParticipantRunner } from "../src/session/textOnlyParticipant.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
function harness(protocol = "pi-rpc") {
  const events = new Emitter<OrvletTaskTerminalOutcome>();
  const calls: Array<Record<string, unknown>> = [];
  let send: (params: Record<string, unknown>) => Promise<void> = async (params) => {
    events.fire({ taskId: "other", inputId: params.traceId as string, workspacePath: "/workspace", outcome: "succeeded" });
    events.fire({ taskId: "child", inputId: "stale-input", workspacePath: "/workspace", outcome: "succeeded" });
    events.fire({ taskId: "child", inputId: params.traceId as string, workspacePath: "/wrong", outcome: "succeeded" });
    events.fire({ taskId: "child", inputId: params.traceId as string, workspacePath: "/workspace", outcome: "succeeded" });
  };
  const tasks = {
    createTask: async (params: Record<string, unknown>) => { calls.push(params); return { taskId: "child" }; },
    sendPrompt: async (params: Record<string, unknown>) => { calls.push(params); await send(params); },
    onDynamicTaskTerminalOutcome: () => events.event,
    getTaskSnapshot: async () => ({ messages: [{ role: "user", content: "question" }, { role: "assistant", content: "result" }] }),
    stopGeneration: async (params: Record<string, unknown>) => { calls.push({ stop: params }); },
  };
  const run = createTextOnlyParticipantRunner({ tasks: tasks as never, agents: { listAgents: async () => ({ agents: [{ id: "agent", installed: true, protocol }] }) } as never });
  return { run, calls, setSend: (next: typeof send) => { send = next; } };
}
test("an ordinary text-only child uses exact input and owner-scoped terminal outcomes", async () => {
  const h = harness();
  const result = await h.run({ agentId: "agent", workspacePath: "/workspace", parentTaskId: "parent", prompt: "question", signal: new AbortController().signal });
  assert.equal(result.text, "result");
  assert.equal(result.usage, undefined);
  assert.deepEqual(h.calls[0]!.externalAgent, { agentId: "agent", useWorktree: false, executionRole: "text-only" });
  assert.equal(h.calls[0]!.parentTaskId, "parent");
  assert.equal(h.calls[1]!.content, "question");
});
test("unsupported agent and remote workspace refuse before task creation", async () => {
  const h = harness("acp");
  await assert.rejects(h.run({ agentId: "agent", workspacePath: "/workspace", prompt: "question", signal: new AbortController().signal }), /cannot enforce/u);
  await assert.rejects(h.run({ agentId: "agent", workspacePath: "/workspace", workspaceIdentity: "remote:ssh:box:22:user:/workspace", prompt: "question", signal: new AbortController().signal }), /this Mac only/u);
  assert.equal(h.calls.length, 0);
});
test("cancellation stops only the participant task through the ordinary owner", async () => {
  const h = harness(); const controller = new AbortController();
  h.setSend(async () => { controller.abort(new Error("Room stopped")); });
  await assert.rejects(h.run({ agentId: "agent", workspacePath: "/workspace", prompt: "question", signal: controller.signal }), /Room stopped/u);
  assert.deepEqual(h.calls.at(-1), { stop: { workspacePath: "/workspace", taskId: "child" } });
});
