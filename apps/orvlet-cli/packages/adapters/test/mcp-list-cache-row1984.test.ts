// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-list-cache-row1984.test.ts
// specs/mcp-list-caching.md: ttlMs/cacheScope on list results avoid refetching; no hint means no
// caching; list_changed and reconnects invalidate.
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-list-cache-fixture-server.mjs");

async function count(log: string, method: string): Promise<number> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line === method).length;
}

test("ttlMs avoids refetching, absent ttlMs refetches, list_changed and reconnect invalidate", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "requests.log");
  const adapter = createMcpAdapter({ clientVersion: "test", workingDirectory: dir });
  const config = { type: "stdio" as const, command: process.execPath, args: [FIXTURE, log] };
  try {
    assert.equal((await adapter.connectServer("cache", config)).status, "connected");

    await adapter.listPrompts!({ serverName: "cache" });
    await adapter.listPrompts!({ serverName: "cache" });
    assert.equal(await count(log, "prompts/list"), 1, "fresh ttlMs entry is served from cache");

    await adapter.listResources!({ serverName: "cache" });
    await adapter.listResources!({ serverName: "cache" });
    assert.equal(await count(log, "resources/list"), 2, "no ttlMs means every call asks the server");

    await adapter.callTool({ serverName: "cache", toolName: "change", arguments: {} });
    await new Promise((done) => setTimeout(done, 100));
    await adapter.listPrompts!({ serverName: "cache" });
    assert.equal(await count(log, "prompts/list"), 2, "list_changed drops the entry");
    await adapter.listPrompts!({ serverName: "cache" });
    assert.equal(await count(log, "prompts/list"), 2, "and the refetched entry is cached again");

    await adapter.disconnectServer("cache");
    assert.equal((await adapter.connectServer("cache", config)).status, "connected");
    await adapter.listPrompts!({ serverName: "cache" });
    assert.equal(await count(log, "prompts/list"), 3, "a reconnect starts with an empty cache");
  } finally {
    await adapter.close();
  }
});
