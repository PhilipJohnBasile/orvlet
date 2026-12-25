// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-pool-live-configs-row873.test.ts
// specs/prompt-suggestions.md "From connected apps": a pool lease reports the configuration each live
// server was connected with, so a status-only reader can tell a same-named server of another
// workspace from its own.
import assert from "node:assert/strict";
import test from "node:test";
import type { McpPort, McpServerConfig, McpServerStatus } from "@orvlet/contracts";
import { createMcpConnectionPool } from "../src/mcp/pool.ts";
import { sameMcpServerConfig } from "../src/mcp/pool-key.ts";

function fakeAdapter(serverName: string): McpPort {
  const status: McpServerStatus = { status: "connected", transport: "stdio", toolCount: 0, updatedAt: new Date().toISOString() } as McpServerStatus;
  return {
    connectConfiguredServers: async () => ({ statuses: { [serverName]: status }, tools: [] }),
    connectServer: async () => status,
    disconnectServer: async () => status,
    status: async () => ({ [serverName]: status }),
    listTools: async () => [],
    callTool: async () => ({ content: [] }),
    close: async () => {},
  } as unknown as McpPort;
}

test("a lease reports the live configuration per server, and equal definitions compare equal", async () => {
  const pool = createMcpConnectionPool({ createAdapter: ({ serverName }) => fakeAdapter(serverName), idleGraceMs: 0, isOffline: () => false });
  const lease = pool.acquireLease({ leaseId: "status" });
  const notes: McpServerConfig = { type: "stdio", command: "/usr/bin/true", args: ["a"] } as McpServerConfig;
  await lease.connectServer("notes", notes);
  const live = await lease.liveConfigs!();
  assert.deepEqual(Object.keys(live), ["notes"]);
  assert.ok(sameMcpServerConfig(live.notes, { args: ["a"], command: "/usr/bin/true", type: "stdio" } as McpServerConfig), "key order does not matter");
  assert.ok(!sameMcpServerConfig(live.notes, { type: "stdio", command: "/opt/other/notes", args: ["a"] } as McpServerConfig));
  assert.ok(!sameMcpServerConfig(live.notes, undefined));
  await lease.close?.();
  await pool.close();
});
