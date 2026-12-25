// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-deferred-connect.test.ts
// specs/resident-memory.md: a server with static tool definitions is listed without starting its
// process; the first call starts it once and later calls reuse it.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-deferred-fixture-server.mjs");
const STATIC_TOOLS = [
  {
    name: "js",
    description: "Run JavaScript.",
    inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
];

async function starts(log: string): Promise<number> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.startsWith("start ")).length;
}

async function lastPid(log: string): Promise<number> {
  const text = await readFile(log, "utf8").catch(() => "");
  const lines = text.split("\n").filter((line) => line.startsWith("start "));
  return Number(lines.at(-1)?.slice("start ".length));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(t: import("node:test").TestContext, options: { deferredIdleReleaseMs?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-deferred-"));
  const log = join(dir, "starts.log");
  const adapter = createMcpAdapter({ clientVersion: "test", workingDirectory: dir, ...options });
  t.after(async () => {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { adapter, dir, log };
}

test("deferred server is listed without a process, descriptors match a live connection", async (t) => {
  const { adapter, log } = await setup(t);
  const base = { type: "stdio" as const, command: process.execPath, args: [FIXTURE, log], protocolVersion: "legacy" as const };
  const status = await adapter.connectServer("deferred", { ...base, deferredTools: STATIC_TOOLS });
  assert.equal(status.status, "connected");
  assert.equal(status.toolCount, 1);
  assert.equal(await starts(log), 0, "no process before the first call");
  assert.equal((await adapter.pingServer?.("deferred")) ?? true, true, "a ping does not start it");
  assert.equal(await starts(log), 0);
  const deferredTools = await adapter.listTools();

  await adapter.connectServer("live", base);
  assert.equal(await starts(log), 1);
  const liveTools = (await adapter.listTools()).filter((tool) => tool.serverName === "live");
  const strip = (tool: (typeof deferredTools)[number], name: string) =>
    JSON.parse(JSON.stringify({ ...tool, serverName: name, name: `mcp__${name}__js` }));
  assert.deepEqual(strip(deferredTools[0]!, "x"), strip(liveTools[0]!, "x"), "identical descriptors");
});

test("first call starts the process once, concurrent first calls share it, later calls reuse it", async (t) => {
  const { adapter, log } = await setup(t);
  await adapter.connectServer("deferred", {
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE, log],
    protocolVersion: "legacy",
    deferredTools: STATIC_TOOLS,
  });
  const calls = await Promise.all(
    [1, 2, 3].map((n) => adapter.callTool({ serverName: "deferred", toolName: "js", arguments: { code: `c${n}` } })),
  );
  assert.deepEqual(
    calls.map((call) => (call.content[0] as { text: string }).text),
    ["ran c1", "ran c2", "ran c3"],
  );
  assert.equal(await starts(log), 1, "three concurrent first calls spawn once");
  await adapter.callTool({ serverName: "deferred", toolName: "js", arguments: { code: "later" } });
  assert.equal(await starts(log), 1, "a later call reuses the process");
  assert.equal((await adapter.listTools()).length, 1);
  assert.equal((await adapter.status())["deferred"]?.status, "connected");
});

test("a start failure surfaces as the call error and the next call tries again", async (t) => {
  const { adapter, dir } = await setup(t);
  const missing = join(dir, "no-such-binary");
  const config = {
    type: "stdio" as const,
    command: missing,
    args: [] as string[],
    deferredTools: STATIC_TOOLS,
  };
  await adapter.connectServer("deferred", config);
  await assert.rejects(
    adapter.callTool({ serverName: "deferred", toolName: "js", arguments: { code: "x" } }),
    /failed to start/,
  );
  assert.equal((await adapter.listTools()).length, 1, "the tool is still offered");
  await assert.rejects(
    adapter.callTool({ serverName: "deferred", toolName: "js", arguments: { code: "y" } }),
    /failed to start/,
    "a second call tries to start it again",
  );
});

test("idle release stops the process, keeps the tool offered, and the next call starts it again", async (t) => {
  const { adapter, log } = await setup(t, { deferredIdleReleaseMs: 200 });
  await adapter.connectServer("deferred", {
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE, log],
    protocolVersion: "legacy",
    deferredTools: STATIC_TOOLS,
  });
  await adapter.callTool({ serverName: "deferred", toolName: "js", arguments: { code: "one" } });
  assert.equal(await starts(log), 1);
  const pid = await lastPid(log);
  assert.ok(alive(pid), "the helper runs after the first call");

  // A call inside the idle window reuses the process and restarts the wait.
  await sleep(100);
  await adapter.callTool({ serverName: "deferred", toolName: "js", arguments: { code: "two" } });
  await sleep(100);
  assert.equal(await starts(log), 1);
  assert.ok(alive(pid), "still running inside the restarted idle window");

  // After the idle time the whole process is released; the tool stays listed. The released state
  // is reached when a ping answers true again (a deferred listing has no process to ask).
  const deadline = Date.now() + 5_000;
  let released = false;
  while (Date.now() < deadline) {
    if (!alive(pid) && ((await adapter.pingServer?.("deferred")) ?? true)) {
      released = true;
      break;
    }
    await sleep(25);
  }
  assert.ok(released, "the helper was released after the idle time");
  assert.equal(alive(pid), false);
  assert.equal((await adapter.listTools()).length, 1, "the tool is still offered");
  assert.equal((await adapter.status())["deferred"]?.status, "connected");
  assert.equal(await starts(log), 1, "the ping did not restart it");

  const again = await adapter.callTool({ serverName: "deferred", toolName: "js", arguments: { code: "three" } });
  assert.equal((again.content[0] as { text: string }).text, "ran three");
  assert.equal(await starts(log), 2, "the next call starts the helper again");
});

test("a server connected live (never deferred) is never idle-released", async (t) => {
  const { adapter, log } = await setup(t, { deferredIdleReleaseMs: 100 });
  await adapter.connectServer("live", {
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE, log],
    protocolVersion: "legacy",
  });
  assert.equal(await starts(log), 1);
  const pid = await lastPid(log);
  await sleep(300);
  assert.ok(alive(pid), "a plain live connection keeps running");
  assert.equal((await adapter.status())["live"]?.status, "connected");
});
