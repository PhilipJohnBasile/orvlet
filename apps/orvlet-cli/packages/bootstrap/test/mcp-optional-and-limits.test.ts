// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-optional-and-limits.test.ts
// specs/mcp-optional-servers-and-output-limits.md: a real app, a real SQLite session store, a
// scripted loopback model and real stdio MCP server fixtures in an isolated home. An optional slow
// server does not hold up the first turn and its tools appear later; a required slow server still
// delays it. Output limits truncate with a marker, apply per tool over the server default, leave
// small results alone, and the stored result is the truncated one.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { PermissionBrokerResult, SessionId } from "@orvlet/contracts";
import { convertToOrvletAgentMcpServer } from "../../../../../packages/shared/src/mcp.ts";
import { orvletProtocolMcpServerSchema } from "../../../../../packages/shared/src/orvlet-protocol/index.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { protocolMcpServersToRuntimeMcpConfig } from "../src/orvlet-protocol/protocol-mcp-config.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-hooks-fixture-server.mjs");

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function server(extra: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  return { type: "stdio", command: process.execPath, args: [FIXTURE], env, ...extra };
}

async function writeServers(servers: Record<string, unknown>): Promise<void> {
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), JSON.stringify({ mcp: { servers } }));
}

const allow = {
  requestPermission: async (): Promise<PermissionBrokerResult> => ({ decision: "allow", reason: "Approved once" }),
};

async function createApp(sessionId?: SessionId) {
  return createOrvletApp({
    env: home.env,
    version: "test",
    ...(sessionId ? { sessionId, resume: true } : {}),
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: allow,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
}

function offeredTools(body: Record<string, unknown> | undefined): string[] {
  const tools = (body?.tools ?? []) as Array<{ function?: { name?: string } }>;
  return tools.map((tool) => tool.function?.name ?? "");
}

test("an optional slow server does not hold up the first turn; its tools appear later", { timeout: 90_000 }, async () => {
  await writeServers({
    quick: server(),
    slowopt: server({ optional: true, startupGraceMs: 300 }, { FIXTURE_INIT_DELAY_MS: "3000" }),
  });
  const startedAt = Date.now();
  const app = await createApp();
  try {
    model.script.push({ text: ["First."] });
    await app.submitPrompt({ text: "first" });
    const first = model.turnRequests.at(-1);
    assert.ok(Date.now() - startedAt < 2_800, `the first turn did not wait for the optional server (${Date.now() - startedAt} ms)`);
    assert.ok(offeredTools(first).includes("mcp__quick__lookup"), "required server tools are offered");
    assert.ok(!offeredTools(first).includes("mcp__slowopt__lookup"), "the optional server is not there yet");

    await new Promise((done) => setTimeout(done, 3_500));
    model.script.push({ text: ["Second."] });
    await app.submitPrompt({ text: "second" });
    assert.ok(offeredTools(model.turnRequests.at(-1)).includes("mcp__slowopt__lookup"), "late tools are offered");
  } finally {
    await app.close();
  }
});

test("a required slow server still delays the first turn", { timeout: 90_000 }, async () => {
  await writeServers({ slowreq: server({}, { FIXTURE_INIT_DELAY_MS: "1500" }) });
  const startedAt = Date.now();
  const app = await createApp();
  try {
    model.script.push({ text: ["Waited."] });
    await app.submitPrompt({ text: "wait for it" });
    assert.ok(Date.now() - startedAt >= 1_400, "the first turn waited for the required server");
    assert.ok(offeredTools(model.turnRequests.at(-1)).includes("mcp__slowreq__lookup"));
  } finally {
    await app.close();
  }
});

test("output limits truncate per tool with a marker and the stored result is the truncated one", { timeout: 90_000 }, async () => {
  await writeServers({ audit: server({ maxOutputTokens: 5_000, toolMaxOutputTokens: { big: 200 } }) });
  const app = await createApp();
  try {
    model.script.push(
      { toolCall: { id: "call_big", name: "mcp__audit__big", arguments: { size: 6_000, blocks: 3 } } },
      { toolCall: { id: "call_lookup", name: "mcp__audit__lookup", arguments: {} } },
      { text: ["Done."] },
    );
    const before = model.turnRequests.length;
    await app.submitPrompt({ text: "get the big one" });
    const afterBig = JSON.stringify(model.turnRequests[before + 1]);
    assert.ok(
      afterBig.includes("Output truncated by Orvlet: the output limit of audit/big is 200 tokens."),
      "the marker is sent",
    );
    // The first block is cut near 200 tokens (three characters a token); later blocks are gone.
    assert.ok(afterBig.includes("a".repeat(300)), "the start of the output is kept");
    assert.ok(!afterBig.includes("a".repeat(700)), "the first block is cut at the budget");
    assert.ok(!afterBig.includes("bbbbbbbbbb"), "later blocks are dropped");
    const afterLookup = JSON.stringify(model.turnRequests[before + 2]);
    assert.ok(afterLookup.includes("original lookup result"), "a small result is unchanged");
    assert.ok(!afterLookup.includes("output limit of audit/lookup"), "no marker under the limit");
    const transcript = JSON.stringify(await app.loadSessionTranscript());
    assert.ok(transcript.includes("Output truncated by Orvlet"), "the stored result is the truncated one");
    assert.ok(!transcript.includes("a".repeat(700)), "the stored result is not the full output");
    await app.close();
    const resumed = await createApp(app.sessionId);
    try {
      model.script.push({ text: ["Resumed."] });
      await resumed.submitPrompt({ text: "continue" });
      const replay = JSON.stringify(model.turnRequests.at(-1));
      assert.ok(replay.includes("Output truncated by Orvlet"), "resume sends the persisted truncated result");
      assert.ok(!replay.includes("a".repeat(700)), "resume never re-expands the result");
    } finally { await resumed.close(); }

  } finally {
    await app.close();
  }
});

test("the desktop settings, the protocol DTO and the runtime config carry the fields", () => {
  const converted = convertToOrvletAgentMcpServer("index", {
    command: "node",
    args: ["server.js"],
    optional: true,
    startupGraceMs: 5_000,
    maxOutputTokens: 8_000,
    toolMaxOutputTokens: { search: 2_000, bad: 5 },
  });
  assert.ok(converted);
  assert.deepEqual(
    { ...converted, env: undefined },
    {
      name: "index",
      command: "node",
      args: ["server.js"],
      env: undefined,
      optional: true,
      startupGraceMs: 5_000,
      maxOutputTokens: 8_000,
      toolMaxOutputTokens: { search: 2_000 },
    },
  );
  // Invalid values are dropped and the server kept.
  const lenient = convertToOrvletAgentMcpServer("x", { command: "node", startupGraceMs: 999_999, maxOutputTokens: 1 });
  assert.equal(lenient?.startupGraceMs, undefined);
  assert.equal(lenient?.maxOutputTokens, undefined);
  const parsed = orvletProtocolMcpServerSchema.parse(converted);
  const runtime = protocolMcpServersToRuntimeMcpConfig([parsed]);
  assert.deepEqual(
    {
      optional: runtime?.servers.index?.optional,
      startupGraceMs: runtime?.servers.index?.startupGraceMs,
      maxOutputTokens: runtime?.servers.index?.maxOutputTokens,
      toolMaxOutputTokens: runtime?.servers.index?.toolMaxOutputTokens,
    },
    { optional: true, startupGraceMs: 5_000, maxOutputTokens: 8_000, toolMaxOutputTokens: { search: 2_000 } },
  );
  // The CLI config file schema rejects out-of-range values with a diagnostic.
  assert.equal(orvletProtocolMcpServerSchema.safeParse({ ...converted, startupGraceMs: 70_000 }).success, false);
});
