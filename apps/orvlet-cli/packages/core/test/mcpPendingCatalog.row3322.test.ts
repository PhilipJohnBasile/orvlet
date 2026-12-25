// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createRuntimeMcpServerWaitPort } from "../src/runtime/methods/mcp.js";
import { formatWaitForMcpServersModelContent, safeParseWaitForMcpServersOutput } from "../src/tool/handlers/wait-for-mcp-servers.js";

function pending(changes: { disabled?: boolean; replaced?: boolean; cold?: boolean; retained?: boolean; auth?: boolean } = {}) {
  const server = { type: "stdio", command: "peer" };
  const status = { status: "connecting", transport: "stdio", toolCount: 0, updatedAt: "now",
    ...(changes.auth ? { authorization: { type: "oauth_authorization_code" } } : {}) };
  const descriptor = { cached: true, serverName: "alpha", toolName: "private-tool", description: "private-description" };
  const mcp = { servers: { alpha: server, other: server } };
  const mcpPort = {
    status: async () => ({ alpha: status, other: status }),
    listTools: async () => {
      if (changes.replaced) mcp.servers = { alpha: { ...server }, other: server };
      return [];
    },
    getToolSnapshot: () => ({
      alpha: { status, tools: changes.cold ? [] : changes.retained ? [{ ...descriptor, cached: false }] : [descriptor] },
      other: { status, tools: [{ ...descriptor, serverName: "other" }] },
    }),
  };
  const runtime = { config: { mcp }, mcpPort, taskDisabledMcpServers: new Set(changes.disabled ? ["alpha"] : []) };
  return createRuntimeMcpServerWaitPort(runtime as unknown as Parameters<typeof createRuntimeMcpServerWaitPort>[0], { waitMs: 0 })
    .waitForServers(["alpha"]);
}

test("wait reports the pending server's previous tool count without offering its tools", async () => {
  const result = await pending();
  assert.equal(result.ready, false);
  assert.deepEqual(result.connected, []);
  assert.deepEqual(result.stillPending, ["alpha"]);
  const answer = String(formatWaitForMcpServersModelContent(result));
  assert.match(answer, /Previous catalog for alpha .*unavailable.*: 1/u);
  assert.doesNotMatch(answer + JSON.stringify(result), /private-|other/u);
  for (const item of [{ server: "other", count: 1 }, { server: "alpha", count: -1 }, { server: "alpha", count: 1.25 }]) {
    assert.equal(safeParseWaitForMcpServersOutput({ ...result, previousToolCounts: [item] }).success, false);
  }
});

test("wait omits counts for other, replaced, disabled, auth, cold and live catalogs", async () => {
  for (const changes of [{ cold: true }, { disabled: true }, { auth: true }, { replaced: true }, { retained: true }]) {
    const result = await pending(changes);
    assert.ok(!("previousToolCounts" in result));
    assert.doesNotMatch(String(formatWaitForMcpServersModelContent(result)), /Previous catalog/u);
  }
});
