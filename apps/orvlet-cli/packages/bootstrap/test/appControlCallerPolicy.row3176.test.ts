import assert from "node:assert/strict";
import test from "node:test";
import { createProtocolAppControlPort } from "../src/orvlet-protocol/app-control-port.js";

const workspace = { workspacePath: "/work/a", workspaceKey: "/work/a" };
test("trusted runtime policy crosses stdio outside operation and missing authority never reaches Host", async () => {
  const requests: any[] = [];
  const port = createProtocolAppControlPort({ requestClient: async (_method: string, params: unknown) => { requests.push(params); return { ok: true, message: "checked" }; }, notify() {} } as never, workspace);
  const policy = { models: [{ providerId: "p", modelId: "small", reasoningLevels: ["low"] }], modes: ["plan" as const] };
  const request = { sessionId: "caller", operation: { kind: "set_task_config" as const, taskId: "target", mode: "plan" as const } };
  await assert.rejects(port.execute(request)); assert.equal(requests.length, 0);
  await port.execute({ ...request, callerPolicy: policy });
  assert.deepEqual(requests[0].callerPolicy, policy);
  assert.equal("callerPolicy" in requests[0].operation, false);
  assert.deepEqual(requests[0].workspace, workspace);
});
