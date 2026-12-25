import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletProtocolMessage, OrvletAppControlResponse } from "@orvlet/shared";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import type { OrvletProtocolTransport, OrvletProtocolTransportClosedEvent } from "../src/orvlet-agent/orvletProtocolTransport.js";

test("production agent service preserves validated caller authority only within its owned workspace", async () => {
  const incoming = new Emitter<OrvletProtocolMessage>();
  const closed = new Emitter<OrvletProtocolTransportClosedEvent>();
  const sent: OrvletProtocolMessage[] = [];
  const transport: OrvletProtocolTransport = {
    kind: "memory", onMessage: incoming.event, onClose: closed.event,
    async send(message) {
      sent.push(message);
      if ("method" in message && "id" in message && message.method === "session/list") queueMicrotask(() => incoming.fire({ id: message.id, result: { sessions: [] } }));
    }, dispose() { incoming.dispose(); closed.dispose(); },
  };
  const client = new OrvletProtocolClient(transport);
  const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => client);
  const requests: any[] = [];
  const service = createOrvletAgentService({ appControl: async request => { requests.push(request); return { ok: false, code: "refused", message: "Test owner refused" } as OrvletAppControlResponse; } });
  const workspace = { workspacePath: "/work/a", workspaceKey: "/work/a" };
  const policy = { models: [{ providerId: "p", modelId: "small", reasoningLevels: ["low"] }], modes: ["plan"] };
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const request = (id: string, scope = workspace, callerPolicy: unknown = policy) => incoming.fire({ id, method: "interaction/appControl", params: { workspace: scope, sessionId: "caller", requestId: id, callerPolicy, operation: { kind: "set_task_config", taskId: "target", mode: "plan" } } });
  try {
    await service.listSessions({ workspacePath: workspace.workspacePath, runtimePolicy: "existing-only" });
    request("valid"); await tick();
    assert.equal(requests.length, 1); assert.deepEqual(requests[0].callerPolicy, policy);
    assert.equal("callerPolicy" in requests[0].operation, false);
    request("wrong-scope", { workspacePath: "/work/b", workspaceKey: "/work/b" });
    request("bad-policy", workspace, { ...policy, modes: ["invented-mode"] }); await tick();
    assert.equal(requests.length, 1);
    for (const id of ["wrong-scope", "bad-policy"]) assert.ok(sent.some(message => "id" in message && message.id === id && "error" in message));
  } finally { existing.mock.restore(); client.dispose(); await service.disposeAllAndWait(); }
});
