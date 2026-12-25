// Run with: pnpm exec tsx --test tests/mcp-always-loaded-tools-row1678.test.ts
// specs/mcp-always-loaded-tools.md (row 1678): planning with always-loaded tools, the budget, the
// user's choice against the server's flag and the shared config reader.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelToolContract } from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import {
  estimateToolSchemaTokens,
  planToolSearch,
  selectAlwaysLoadedTools,
} from "../apps/orvlet-cli/packages/core/src/tool/deferred-tools.ts";
import { normalizeMcpToolDescriptor, withMcpAlwaysLoad } from "../apps/orvlet-cli/packages/adapters/src/mcp/descriptor.ts";
import {
  MCP_ALWAYS_LOAD_TOKEN_BUDGET,
  mcpAlwaysLoadTokenBudget,
  mcpStartupAndOutputFieldsShape,
  readMcpStartupAndOutputFields,
} from "../packages/shared/src/mcp-server-limits.ts";
import { z } from "zod";

const toolSearch = { name: "ToolSearch", description: "Loads deferred tools.", inputSchema: { type: "object" } } as ModelToolContract;
const builtIns = ["Read", "Bash"].map((name) => ({ name, description: name, inputSchema: { type: "object" } }) as ModelToolContract);

function mcpTools(count: number, padding = 0): ModelToolContract[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `mcp__fixture__tool_${String(index).padStart(2, "0")}`,
    description: `Does one thing.${" Detail.".repeat(padding)}`,
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
  }) as ModelToolContract);
}

test("always-loaded tools are sent after ToolSearch, before searched tools, and appear once", () => {
  const tools = [...builtIns, ...mcpTools(40)];
  const plan = planToolSearch({
    tools,
    toolSearch,
    contextWindow: 32_768,
    loadedOrder: ["mcp__fixture__tool_05", "mcp__fixture__tool_30"],
    alwaysLoad: new Set(["mcp__fixture__tool_30", "mcp__fixture__tool_12"]),
  });
  assert.equal(plan.active, true);
  assert.deepEqual(plan.tools.map((tool) => tool.name), [
    "Read",
    "Bash",
    "ToolSearch",
    "mcp__fixture__tool_12",
    "mcp__fixture__tool_30",
    "mcp__fixture__tool_05",
  ]);
  assert.deepEqual(plan.alwaysLoaded, ["mcp__fixture__tool_12", "mcp__fixture__tool_30"]);
  assert.deepEqual(plan.alwaysLoadOverBudget, []);
  // The index still lists every deferrable tool.
  assert.match(plan.tools.find((tool) => tool.name === "ToolSearch")!.description!, /Deferred tools \(40\)/u);
  // The same configuration gives the same prefix (cache stability).
  const again = planToolSearch({ tools, toolSearch, contextWindow: 32_768, loadedOrder: [], alwaysLoad: new Set(["mcp__fixture__tool_12", "mcp__fixture__tool_30"]) });
  assert.equal(JSON.stringify(plan.tools.slice(0, 5)), JSON.stringify(again.tools.slice(0, 5)));
});

test("without tool search, always-loaded marks change nothing", () => {
  const tools = [...builtIns, ...mcpTools(3)];
  const plan = planToolSearch({ tools, toolSearch, contextWindow: 1_000_000, loadedOrder: [], alwaysLoad: new Set(["mcp__fixture__tool_01"]) });
  assert.equal(plan.active, false);
  assert.deepEqual(plan.tools.map((tool) => tool.name), tools.map((tool) => tool.name));
  assert.deepEqual(plan.alwaysLoaded, []);
});

test("the budget admits a prefix and leaves the rest deferred", () => {
  assert.equal(mcpAlwaysLoadTokenBudget(1_000_000), MCP_ALWAYS_LOAD_TOKEN_BUDGET);
  assert.equal(mcpAlwaysLoadTokenBudget(32_768), Math.floor(32_768 * 0.05));
  assert.equal(mcpAlwaysLoadTokenBudget(undefined), MCP_ALWAYS_LOAD_TOKEN_BUDGET);
  const big = mcpTools(40, 120);
  const cost = estimateToolSchemaTokens(big[0]!);
  const budget = mcpAlwaysLoadTokenBudget(32_768);
  const fit = Math.floor(budget / cost);
  assert.ok(fit >= 1 && fit < 10, `fit ${fit}`);
  const marked = new Set(big.slice(0, 10).map((tool) => tool.name));
  const selected = selectAlwaysLoadedTools(big, marked, 32_768);
  assert.equal(selected.loaded.length, fit);
  assert.equal(selected.overBudget.length, 10 - fit);
  const plan = planToolSearch({ tools: [...builtIns, ...big], toolSearch, contextWindow: 32_768, loadedOrder: [], alwaysLoad: marked });
  assert.deepEqual(plan.alwaysLoadOverBudget, selected.overBudget);
  assert.equal(plan.tools.length, builtIns.length + 1 + fit);
});

test("the user's choice wins over the server's _meta.alwaysLoad flag; only boolean true counts", () => {
  const flagged = normalizeMcpToolDescriptor("fixture", { name: "flagged", inputSchema: { type: "object" }, _meta: { alwaysLoad: true } });
  const truthy = normalizeMcpToolDescriptor("fixture", { name: "truthy", inputSchema: { type: "object" }, _meta: { alwaysLoad: "yes" } });
  const plain = normalizeMcpToolDescriptor("fixture", { name: "plain", inputSchema: { type: "object" } });
  assert.equal(flagged.serverAlwaysLoad, true);
  assert.equal(truthy.serverAlwaysLoad, undefined);
  assert.equal(withMcpAlwaysLoad(flagged, {}).alwaysLoad, true);
  assert.equal(withMcpAlwaysLoad(flagged, { alwaysLoadTools: { flagged: false } }).alwaysLoad, undefined);
  assert.equal(withMcpAlwaysLoad(plain, { alwaysLoadTools: { plain: true } }).alwaysLoad, true);
  assert.equal(withMcpAlwaysLoad(truthy, {}).alwaysLoad, undefined);
  // A server cannot set the resolved flag itself.
  assert.equal(withMcpAlwaysLoad({ ...plain, alwaysLoad: true }, {}).alwaysLoad, undefined);
});

test("the shared reader keeps valid choices and the strict DTO rejects invalid ones", () => {
  assert.deepEqual(readMcpStartupAndOutputFields({ alwaysLoadTools: { a: true, b: false, c: "yes", "": true } }).alwaysLoadTools, { a: true, b: false });
  assert.equal(readMcpStartupAndOutputFields({ alwaysLoadTools: ["a"] }).alwaysLoadTools, undefined);
  const dto = z.object(mcpStartupAndOutputFieldsShape).strict();
  assert.equal(dto.safeParse({ alwaysLoadTools: { a: true } }).success, true);
  assert.equal(dto.safeParse({ alwaysLoadTools: { a: "true" } }).success, false);
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`t${index}`, true]));
  assert.equal(dto.safeParse({ alwaysLoadTools: many }).success, false);
});
