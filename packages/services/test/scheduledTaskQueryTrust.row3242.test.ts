import assert from "node:assert/strict";
import test from "node:test";
import type { ScheduledRunOperation } from "@orvlet/shared/scheduled-delivery";
import type { IOrvletAgentService, OrvletAgentCommandsQueryParams } from "../src/orvlet-agent/orvletAgent.js";
import { readTrustedOrvletAgentV4Connection } from "../src/orvlet-agent/orvletAgentConnectionScope.js";
import { createScheduledTaskDeliveryMethods } from "../src/orvlet-agent/scheduledTaskDelivery.js";

const operation = (identity: string, remoteSessionId: string): ScheduledRunOperation => ({
  operationId: `operation-${identity}`, revision: "revision", promptCommandId: `prompt-${identity}`,
  reservation: { automationId: "schedule", instanceId: "incarnation", taskId: `task-${identity}`,
    taskReservationId: "reservation", workspaceKey: identity, workspacePath: "/same/path",
    workspaceIdentity: identity, remoteSessionId, allowCreate: false },
  prompt: "fixture", modelSelection: { providerId: "fixture", modelId: "fixture" },
  contextMode: "one-continuing-task",
});

function fixture() {
  let listeners = 0;
  let failed = false;
  const seen: OrvletAgentCommandsQueryParams[] = [];
  const connections: string[] = [];
  const agent = {
    onAgentRuntimeLifecycle() { listeners++; return { dispose() { listeners--; } }; },
    async queryConversationCommandsV4(params: OrvletAgentCommandsQueryParams) {
      const trusted = readTrustedOrvletAgentV4Connection(params);
      if (!trusted) throw new Error("fault.command.queryConnectionUntrusted");
      connections.push(trusted.connectionId);
      assert.equal(trusted.clientMode, "desktop-continuous");
      seen.push(params);
      if (failed) throw new Error("synthetic receipt failure");
      return { results: [{ ...params.commands[0], result: "unknown" }] };
    },
    async createSession() { assert.fail("query cannot create a task"); },
    async sendConversationCommandV4() { assert.fail("query cannot send a prompt"); },
  };
  const service = createScheduledTaskDeliveryMethods({ agent: agent as unknown as IOrvletAgentService,
    toMode: () => undefined, prepared: async () => {} });
  return { agent, service, seen, connections, get listeners() { return listeners; }, fail() { failed = true; } };
}

test("Host receipt queries keep exact frozen routes and release independent workspace scopes", async () => {
  const f = fixture();
  const ops = [operation("remote-A", "session-A"), operation("remote-B", "session-B")];
  const frozen = JSON.stringify(ops);
  for (const op of ops) {
    assert.equal(await f.service.queryScheduledPrompt(op), "unknown");
    assert.equal(f.listeners, 0);
  }
  assert.equal(new Set(f.connections).size, 2);
  assert.deepEqual(f.seen.map(p => [p.workspacePath, p.workspaceIdentity, p.remoteSessionId, p.commands]),
    ops.map(op => ["/same/path", op.reservation.workspaceIdentity, op.reservation.remoteSessionId,
      [{ sessionId: op.reservation.taskId, commandId: op.promptCommandId }]]));
  assert.equal(JSON.stringify(ops), frozen);
});

test("query failure disposes its scope and never falls back to creation or prompt admission", async () => {
  const f = fixture(); f.fail();
  await assert.rejects(f.service.queryScheduledPrompt(operation("remote-A", "session-A")), /synthetic receipt failure/u);
  assert.equal(f.listeners, 0);
  assert.equal(f.seen.length, 1);
});

test("raw unscoped receipt queries remain refused", async () => {
  const f = fixture();
  await assert.rejects(f.agent.queryConversationCommandsV4({ workspacePath: "/same/path",
    commands: [{ sessionId: "task", commandId: "command" }] }), /queryConnectionUntrusted/u);
  assert.equal(f.seen.length, 0);
});

test("production raw agent and an unhandshaken terminal cannot query or start a runtime", async () => {
  const { createOrvletAgentService } = await import("../src/orvlet-agent/orvletAgentService.js");
  const { createOrvletAgentConnectionScope } = await import("../src/orvlet-agent/orvletAgentConnectionScope.js");
  let starts = 0;
  const base = createOrvletAgentService({ commandResolver: async () => { starts++; throw new Error("must not start"); } });
  const scope = createOrvletAgentConnectionScope(base, { connectionId: "untrusted-terminal", clientMode: "desktop-continuous" });
  try {
    const query = { workspacePath: "/same/path", commands: [{ sessionId: "task", commandId: "command" }] };
    await assert.rejects(base.queryConversationCommandsV4(query), /queryConnectionUntrusted/u);
    await assert.rejects(scope.service.queryConversationCommandsV4({ ...query,
      __orvletTrustedV4Connection: { connectionId: "forged", clientMode: "desktop-continuous" },
    } as never), /handshakeRequired/u);
    assert.equal(starts, 0);
  } finally { await scope.dispose(); await base.disposeAllAndWait(); }
});
