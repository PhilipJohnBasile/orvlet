// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-always-load-row1678.test.ts
// specs/mcp-always-loaded-tools.md (row 1678): a real app, a real stdio MCP server with 40 tools and
// a scripted model with a 32K window (tool search on). A tool flagged by the server and one marked
// by the user are in the first request; the others stay deferred; the user's `false` wins.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { PermissionBrokerResult } from "@orvlet/contracts";
import { convertToOrvletAgentMcpServer } from "../../../../../packages/shared/src/mcp.ts";
import { orvletProtocolMcpServerSchema } from "../../../../../packages/shared/src/orvlet-protocol/index.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { protocolMcpServersToRuntimeMcpConfig } from "../src/orvlet-protocol/protocol-mcp-config.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-many-tools-row1678.mjs");

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 32_768 } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

const allow = {
  requestPermission: async (): Promise<PermissionBrokerResult> => ({ decision: "allow", reason: "Approved once" }),
};

async function firstRequestTools(alwaysLoadTools?: Record<string, boolean>) {
  await writeFile(
    join(home.home, ".orvlet", "cli", "config.json"),
    JSON.stringify({
      mcp: {
        servers: {
          many: { type: "stdio", command: process.execPath, args: [FIXTURE], ...(alwaysLoadTools ? { alwaysLoadTools } : {}) },
        },
      },
    }),
  );
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: allow,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
  try {
    model.script.push({ text: ["Ready."] });
    await app.submitPrompt({ text: "hello" });
    const body = model.turnRequests.at(-1)!;
    return ((body.tools ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name ?? "");
  } finally {
    await app.close();
  }
}

test("the server-flagged and user-marked tools are in the first request; the rest stay deferred", { timeout: 90_000 }, async () => {
  const tools = await firstRequestTools({ tool_17: true });
  assert.ok(tools.includes("ToolSearch"), `tool search is on: ${tools.join(", ")}`);
  assert.ok(tools.includes("mcp__many__tool_03"), "the server's _meta.alwaysLoad tool is loaded");
  assert.ok(tools.includes("mcp__many__tool_17"), "the user's always-load tool is loaded");
  const mcp = tools.filter((name) => name.startsWith("mcp__many__"));
  assert.deepEqual(mcp, ["mcp__many__tool_03", "mcp__many__tool_17"], "the other 38 stay deferred");
  assert.ok(tools.indexOf("ToolSearch") < tools.indexOf("mcp__many__tool_03"));
});

test("the user's false keeps a server-flagged tool deferred", { timeout: 90_000 }, async () => {
  const tools = await firstRequestTools({ tool_03: false });
  assert.ok(tools.includes("ToolSearch"));
  assert.deepEqual(tools.filter((name) => name.startsWith("mcp__many__")), []);
});

test("the desktop's settings entry carries the choice through the protocol to the runtime", () => {
  const converted = convertToOrvletAgentMcpServer("many", {
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    alwaysLoadTools: { tool_17: true, bad: "yes" },
  } as never);
  assert.ok(converted);
  const parsed = orvletProtocolMcpServerSchema.parse(converted);
  const runtime = protocolMcpServersToRuntimeMcpConfig([parsed] as never);
  assert.deepEqual((runtime as { servers: Record<string, { alwaysLoadTools?: unknown }> }).servers.many?.alwaysLoadTools, { tool_17: true });
});
