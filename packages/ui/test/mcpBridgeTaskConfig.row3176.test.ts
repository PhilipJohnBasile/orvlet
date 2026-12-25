import assert from "node:assert/strict";
import test from "node:test";
import { setMcpBridgeTaskConfig } from "../src/mcp-bridge/mcpBridgeTaskConfig.js";

test("MCP whole-request preflight refuses valid-model/invalid-mode and invalid-model/valid-mode with zero writes", async () => {
  const writes: unknown[] = [];
  const service = { getTaskConfigOptions: async () => [
    { id: "model", type: "select", options: [{ value: "p/model", modelProviderId: "p", modelThoughtLevels: ["low"] }] },
    { id: "mode", type: "select", options: [{ value: "plan" }] },
  ], setModel: async (input: unknown) => { writes.push(input); }, setConfigOption: async (input: unknown) => { writes.push(input); } } as never;
  await assert.rejects(setMcpBridgeTaskConfig(service, { taskId: "a", model: { providerId: "p", modelId: "model" }, mode: "yolo" }), /permission mode/u);
  await assert.rejects(setMcpBridgeTaskConfig(service, { taskId: "a", model: { providerId: "p", modelId: "model", reasoningLevel: "high" }, mode: "plan" }), /reasoning/u);
  assert.equal(writes.length, 0);
});
