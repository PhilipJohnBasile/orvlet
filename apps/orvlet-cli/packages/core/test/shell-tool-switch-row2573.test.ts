// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/shell-tool-switch-row2573.test.ts
// Per-chat Shell switch (specs/shell-tool-switch.md): the reserved set entry hides Bash only.
import assert from "node:assert/strict";
import test from "node:test";
import type { McpPort } from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { TASK_SHELL_SWITCH_NAME, taskDisabledMcpToolNames } from "../src/runtime/methods/task-mcp-servers.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";

function runtimeWith(disabled: string[]) {
  const registry = createToolRegistry();
  registry.register(bashToolEntry as never);
  registerMcpTools(
    registry,
    { callTool: async () => ({ content: [] }) } as unknown as McpPort,
    [{ serverName: "notes", toolName: "save", inputSchema: { type: "object", properties: {} } }],
  );
  return { registry, taskDisabledMcpServers: new Set(disabled) } as never;
}

test("the shell switch off hides Bash and leaves MCP tools", () => {
  assert.deepEqual(taskDisabledMcpToolNames.call(runtimeWith([])), []);
  assert.deepEqual(taskDisabledMcpToolNames.call(runtimeWith([TASK_SHELL_SWITCH_NAME])), ["Bash"]);
});

test("a server switch alone does not hide Bash", () => {
  assert.deepEqual(taskDisabledMcpToolNames.call(runtimeWith(["notes"])), ["mcp__notes__save"]);
});
