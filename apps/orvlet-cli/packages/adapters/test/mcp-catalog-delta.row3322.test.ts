// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Logger, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import { createMcpConnectionPool, type PooledMcpPort } from "../src/mcp/pool.js";
import { createInMemoryMcpToolCatalog } from "../src/mcp/tool-catalog-cache.js";

test("only actual session snapshot reads count cached connecting descriptors, with no identity or schema in diagnostics", { timeout: 10000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "catalog-delta-"));
  const script = join(cwd, "peer.mjs");
  await writeFile(script, "// initial");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const reads: unknown[] = [];
  const logger: Logger = {
    debug() {}, warn() {}, error() {}, child() { return this; },
    info(_, context) { if (context?.event === "mcp.catalog.snapshot") reads.push(context); },
  };
  const catalog = createInMemoryMcpToolCatalog();
  let connecting = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  let sequence = 0;
  const pool = createMcpConnectionPool({
    logger, toolCatalogCache: catalog, idleGraceMs: 0,
    createAdapter() {
      const ordinal = ++sequence;
      const status: McpServerStatus = { status: "connecting", transport: "stdio", toolCount: 0, updatedAt: new Date().toISOString() };
      const tools: McpToolDescriptor[] = [];
      const adapter: PooledMcpPort = {
        async connectConfiguredServers() { throw new Error("Only the real pool handles bulk connections"); },
        async connectServer() {
          connecting.resolve();
          await release.promise;
          status.status = "connected";
          status.toolCount = 1;
          tools.push({ serverName: "peer", toolName: "tool" + ordinal, description: "private", inputSchema: { type: "object" } });
          return status;
        },
        async status() { return { peer: status }; },
        async disconnectServer() { return undefined; },
        async listTools() { return tools; },
        async callTool() { throw new Error("No dispatch expected"); },
        getToolSnapshot() { return { peer: { status, tools, ...(tools.length ? { toolsVersion: String(ordinal) } : {}) } }; },
        async close() {},
      };
      return adapter;
    },
  });
  t.after(() => pool.close());
  const expected: unknown[] = [];
  for (const [i, count] of [0, 1, 0, 0].entries()) {
    if (i === 2) await writeFile(script, "// replaced with a different size");
    const lease = pool.acquireLease({ sessionId: "session-" + i }) as PooledMcpPort;
    connecting = Promise.withResolvers<void>();
    release = Promise.withResolvers<void>();
    const pending = lease.connectConfiguredServers(
      { peer: { type: "stdio", command: process.execPath, args: [script], enabled: true } },
      { workingDirectory: cwd, ...(i === 3 ? { workspaceIdentity: "ssh://other.invalid/same-path" } : {}) },
    );
    try {
      await connecting.promise;
      assert.deepEqual(reads, expected, "preparing the catalog does not count as a read");
      const first = lease.getToolSnapshot!().peer;
      assert.equal(first?.tools?.length, count);
      if (count) {
        assert.deepEqual(first?.tools?.map(tool => tool.toolName), ["tool1"]);
        assert.equal(Reflect.get(first!.tools![0]!, "cached"), true);
      }
      assert.deepEqual(await lease.listTools(), []);
      assert.equal(lease.getToolSnapshot!().peer?.status.status, "connecting");
      expected.push({ event: "mcp.catalog.snapshot", cachedToolCount: count });
      assert.deepEqual(reads, expected);
    } finally {
      release.resolve();
      await pending;
    }
    assert.deepEqual(lease.getToolSnapshot!().peer?.tools?.map(tool => tool.toolName), ["tool" + (i + 1)]);
    assert.deepEqual(reads, expected);
    await lease.close();
  }
  assert.equal(sequence, 4);
});

test("a shared peer refreshes the live owner's catalog after its creator closes", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "catalog-shared-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const servers = { peer: { type: "stdio" as const, command: process.execPath, args: [], isolation: "workspace" as const } };
  const cache = createInMemoryMcpToolCatalog();
  let change: (() => void) | undefined;
  const status: McpServerStatus = { transport: "stdio", status: "connected", toolCount: 1, updatedAt: "now" };
  let version = "first";
  const tools = () => [{ serverName: "peer", toolName: version, inputSchema: { type: "object" } }];
  const pool = createMcpConnectionPool({
    toolCatalogCache: cache,
    createAdapter(): PooledMcpPort {
      assert.equal(change, undefined);
      return {
        onSnapshotChanged(listener) { change = listener; return () => { change = undefined; }; },
        async connectConfiguredServers() { throw new Error("Use the pool"); },
        async connectServer() { return status; },
        async disconnectServer() { return undefined; },
        async status() { return { peer: status }; },
        async listTools() { return tools(); },
        async callTool() { throw new Error("Not a tool call"); },
        getToolSnapshot() { return { peer: { status, tools: tools(), toolsVersion: version } }; },
        async close() {},
      };
    },
  });
  t.after(() => pool.close());
  const first = pool.acquireLease({ sessionId: "first" });
  const second = pool.acquireLease({ sessionId: "second" });
  const names = async () => (await cache.prepareAsync({ servers, workingDirectory: cwd })).lookup.byServer.peer?.map(t => t.toolName);
  await first.connectConfiguredServers(servers, { workingDirectory: cwd });
  await second.connectConfiguredServers(servers, { workingDirectory: cwd });
  await first.close();
  assert.deepEqual(await names(), ["first"]);
  version = "second";
  change!();
  assert.deepEqual(await names(), ["second"]);
  await second.close();
  version = "no-owner";
  change!();
  assert.deepEqual(await names(), ["second"]);
});
