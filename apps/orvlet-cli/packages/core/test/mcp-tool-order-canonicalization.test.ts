import assert from "node:assert/strict";
import test from "node:test";
import type { McpPort, McpToolDescriptor } from "@orvlet/contracts";
import { createToolRegistry } from "../src/tool/registry.js";
import { registerMcpTools } from "../src/mcp/index.js";

test("#3454 live wiring: registerMcpTools registers tools in deterministic (server, tool) order across reconnect jitter", () => {
  const descriptorsA: McpToolDescriptor[] = [
    { serverName: "zeta", toolName: "beta", description: "Zeta beta", inputSchema: { type: "object" } },
    { serverName: "alpha", toolName: "z_tool", description: "Alpha z", inputSchema: { type: "object" } },
    { serverName: "alpha", toolName: "a_tool", description: "Alpha a", inputSchema: { type: "object" } },
    { serverName: "zeta", toolName: "alpha", description: "Zeta alpha", inputSchema: { type: "object" } },
  ];
  const descriptorsB = [...descriptorsA].reverse();

  const stubPort: McpPort = {
    listTools: async () => descriptorsA,
    callTool: async () => ({ content: [], isError: false }),
    listResources: async () => [],
    readResource: async () => ({ contents: [] }),
  };

  const regA = createToolRegistry();
  const regB = createToolRegistry();
  const namesA = registerMcpTools(regA, stubPort, descriptorsA);
  const namesB = registerMcpTools(regB, stubPort, descriptorsB);

  assert.deepEqual(namesA, namesB);
  assert.deepEqual(namesA, [
    "mcp__alpha__a_tool",
    "mcp__alpha__z_tool",
    "mcp__zeta__alpha",
    "mcp__zeta__beta",
  ]);
});
