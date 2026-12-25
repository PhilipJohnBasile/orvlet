// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-server-fingerprint.row2072.test.ts
// specs/tool-approvals.md, "When the server behind an always-allowed tool changes" (row 2072): the
// adapter puts the server's command-or-URL fingerprint on every tool descriptor it lists, from the
// configuration it connected with (a real local stdio server).
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";
import { mcpServerFingerprint } from "../src/mcp/server-fingerprint.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-progress-fixture-server.mjs");

test("listed tools carry the fingerprint of the configuration the server was connected with", { timeout: 30_000 }, async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const config = { type: "stdio" as const, command: process.execPath, args: [FIXTURE], env: { NOTES_TOKEN: "first" } };
    const status = await adapter.connectServer("progress", config);
    assert.equal(status.status, "connected");
    const tools = await adapter.listTools();
    assert.ok(tools.length > 0);
    for (const tool of tools) assert.equal(tool.serverFingerprint, mcpServerFingerprint(config));
    // A different environment is the same server; a different argument list is not.
    assert.equal(mcpServerFingerprint({ ...config, env: { NOTES_TOKEN: "rotated" } }), tools[0]!.serverFingerprint);
    assert.notEqual(mcpServerFingerprint({ ...config, args: [FIXTURE, "--other"] }), tools[0]!.serverFingerprint);
  } finally {
    await adapter.close();
  }
});
