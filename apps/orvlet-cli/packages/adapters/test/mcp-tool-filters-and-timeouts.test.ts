// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-tool-filters-and-timeouts.test.ts
// specs/mcp-tool-filters-and-timeouts.md (rows 1790, 1795): a real stdio MCP server, the real adapter.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { isMcpToolExposed } from "../src/mcp/descriptor.js";
import { createMcpAdapter } from "../src/mcp/index.js";
import { OrvletConfigFileSchema as configSchema } from "../src/config/schema.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-filter-timeout-server.mjs");
const stdio = (extra: Record<string, unknown> = {}, env: Record<string, string> = {}) => ({
  type: "stdio" as const,
  command: process.execPath,
  args: [FIXTURE],
  env,
  timeoutMs: 10_000,
  ...extra,
});

async function withAdapter<T>(body: (adapter: ReturnType<typeof createMcpAdapter>) => Promise<T>): Promise<T> {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    return await body(adapter);
  } finally {
    await adapter.close();
  }
}

test("isMcpToolExposed: the deny list wins and an allow list exposes only its names", () => {
  assert.equal(isMcpToolExposed("a", {}), true);
  assert.equal(isMcpToolExposed("a", { enabledTools: ["a"] }), true);
  assert.equal(isMcpToolExposed("b", { enabledTools: ["a"] }), false);
  assert.equal(isMcpToolExposed("a", { enabledTools: ["a"], disabledTools: ["a"] }), false);
  assert.equal(isMcpToolExposed("b", { disabledTools: ["a"] }), true);
  assert.equal(isMcpToolExposed("a", { enabledTools: [] }), false);
});

test("enabledTools exposes only the listed tools and the status reports the hidden count", async () => {
  await withAdapter(async (adapter) => {
    const status = await adapter.connectServer("fx", stdio({ enabledTools: ["alpha", "beta"] }));
    assert.equal(status.status, "connected");
    assert.equal(status.toolCount, 2);
    assert.equal(status.hiddenToolCount, 2);
    const names = (await adapter.listTools()).map((tool) => tool.toolName).sort();
    assert.deepEqual(names, ["alpha", "beta"]);
    await assert.rejects(
      adapter.callTool({ serverName: "fx", toolName: "gamma", arguments: {} }),
      /fx\/gamma is not exposed/u,
    );
    const ok = await adapter.callTool({ serverName: "fx", toolName: "alpha", arguments: {} });
    assert.match(JSON.stringify(ok), /alpha ok/u);
  });
});

test("disabledTools hides the listed tools", async () => {
  await withAdapter(async (adapter) => {
    const status = await adapter.connectServer("fx", stdio({ disabledTools: ["sleepy", "gamma"] }));
    assert.equal(status.toolCount, 2);
    assert.equal(status.hiddenToolCount, 2);
    assert.deepEqual((await adapter.listTools()).map((tool) => tool.toolName).sort(), ["alpha", "beta"]);
  });
});

test("toolTimeoutMs ends a hung tool call with an error naming the server and tool", { timeout: 20_000 }, async () => {
  await withAdapter(async (adapter) => {
    await adapter.connectServer("fx", stdio({ toolTimeoutMs: 300 }));
    const startedAt = Date.now();
    await assert.rejects(
      adapter.callTool({ serverName: "fx", toolName: "sleepy", arguments: {} }),
      /MCP tool fx\/sleepy timed out after 300ms/u,
    );
    assert.ok(Date.now() - startedAt < 5_000);
  });
});

test("startupTimeoutMs ends a hung startup with an error naming the server", { timeout: 20_000 }, async () => {
  await withAdapter(async (adapter) => {
    const startedAt = Date.now();
    const status = await adapter.connectServer("fx", stdio({ startupTimeoutMs: 400 }, { HANG_INITIALIZE: "1" }));
    assert.equal(status.status, "failed");
    assert.match(status.error ?? "", /MCP server fx .*timed out after 400ms/u);
    assert.ok(Date.now() - startedAt < 8_000);
  });
});

test("the config accepts camelCase and Codex-style names", () => {
  const parsed = configSchema.parse({
    mcp: {
      servers: {
        a: { command: "x", enabled_tools: ["t1"], disabled_tools: ["t2"], startup_timeout_sec: 5, tool_timeout_sec: 2.5 },
        b: { command: "x", enabledTools: ["t1"], startupTimeoutMs: 1500, toolTimeoutMs: 900 },
      },
    },
  });
  assert.deepEqual(parsed.mcp?.servers?.a, {
    type: "stdio",
    command: "x",
    enabledTools: ["t1"],
    disabledTools: ["t2"],
    startupTimeoutMs: 5000,
    toolTimeoutMs: 2500,
  });
  assert.equal(parsed.mcp?.servers?.b && "startupTimeoutMs" in parsed.mcp.servers.b, true);
});
