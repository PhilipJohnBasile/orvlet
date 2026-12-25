// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-protocol-negotiation-row2649.test.ts
// specs/mcp-protocol-negotiation-row2649.md: the real adapter against a real stdio server that only speaks
// an older protocol revision connects and lists tools, and a call that gets no answer is abandoned with a
// timeout error naming the server, tool and configured time (the message the model receives).
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-filter-timeout-server.mjs");
const stdio = (env: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  type: "stdio" as const,
  command: process.execPath,
  args: [FIXTURE],
  env,
  timeoutMs: 10_000,
  ...extra,
});

for (const version of ["2024-11-05", "2025-03-26"]) {
  test(`a server that answers initialize with ${version} still connects, lists tools and runs a call`, async () => {
    const adapter = createMcpAdapter({ clientVersion: "test" });
    try {
      const status = await adapter.connectServer("old", stdio({ FORCE_PROTOCOL_VERSION: version }));
      assert.equal(status.status, "connected");
      assert.equal(status.toolCount, 4);
      const result = await adapter.callTool({ serverName: "old", toolName: "alpha", arguments: {} });
      assert.match(JSON.stringify(result), /alpha ok/u);
    } finally {
      await adapter.close();
    }
  });
}

test("a server answering with an unsupported revision is refused, not silently used", async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("ancient", stdio({ FORCE_PROTOCOL_VERSION: "1999-01-01" }));
    assert.notEqual(status.status, "connected");
  } finally {
    await adapter.close();
  }
});

test("a call that gets no answer is abandoned after the configured time and the timeout is reported", async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    await adapter.connectServer("old", stdio({ FORCE_PROTOCOL_VERSION: "2024-11-05" }, { toolTimeoutMs: 700 }));
    const started = Date.now();
    await assert.rejects(adapter.callTool({ serverName: "old", toolName: "sleepy", arguments: {} }), /old\/sleepy timed out after 700ms/u);
    assert.ok(Date.now() - started < 5_000, "the call did not wait for the connection timeout");
  } finally {
    await adapter.close();
  }
});
