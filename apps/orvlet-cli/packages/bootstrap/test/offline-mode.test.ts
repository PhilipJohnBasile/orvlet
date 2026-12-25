// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/offline-mode.test.ts
// specs/offline-mode.md: this test process plays an agent that installed the offline guard against
// a desktop settings file with `offlineMode: true`. A real app with a scripted loopback model (local
// models keep working offline) and real sandbox-exec: fetch, an MCP HTTP server, WebFetch, an
// unsandboxed curl and a sandboxed curl all fail, and nothing is retried: the outside server gets no
// request and each refused connection is attempted once.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { createNodeExecutionAdapter } from "@orvlet/adapters/exec";
import { createMcpAdapter } from "@orvlet/adapters/mcp";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { PermissionBrokerRequest, PermissionBrokerResult } from "@orvlet/contracts";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { installOfflineGuardForProcess, type OfflineModeState } from "@orvlet/shared/offline-guard";
import { parseNetworkAuditLines } from "@orvlet/shared/offline-mode";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
const skip =
  process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") || !lanAddress
    ? "needs macOS sandbox-exec and a non-loopback IPv4 address"
    : false;

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let outside: Server;
let outsidePort: number;
let outsideHits = 0;
let state: OfflineModeState;
const attempts = new Map<string, number>();

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  process.env[MANAGED_REQUIREMENTS_FILE_ENV] = join(home.home, "absent.json");
  process.env.ORVLET_DESKTOP_HOME_DIR = home.home;
  await mkdir(join(home.home, ".orvlet", "v2"), { recursive: true });
  await writeFile(join(home.home, ".orvlet", "v2", "setting.json"), JSON.stringify({ offlineMode: true }));
  state = await installOfflineGuardForProcess("agent");
  // Counts every connection attempt the guard sees (it runs before the guard).
  const guarded = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function counted(this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const host = typeof first === "object" && first ? String((first as { host?: unknown }).host ?? "") : "";
    if (host) attempts.set(host, (attempts.get(host) ?? 0) + 1);
    return (guarded as (...rest: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  outside = createServer((_request, response) => {
    outsideHits += 1;
    response.end("outside");
  });
  await new Promise<void>((done) => outside.listen(0, "0.0.0.0", done));
  outsidePort = (outside.address() as { port: number }).port;
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  if (skip) return;
  outside.close();
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

test("the guard follows the settings file", { skip }, () => {
  assert.equal(state.isOffline(), true);
});

test("fetch outside this Mac fails once with EOFFLINE; loopback works", { skip }, async () => {
  const url = `http://${lanAddress}:${outsidePort}/`;
  await assert.rejects(fetch(url), (error: { cause?: { code?: string } }) => error.cause?.code === "EOFFLINE");
  assert.equal(outsideHits, 0);
  assert.equal(attempts.get(lanAddress!), 1, "one attempt, no retry");
  const local = await fetch(`http://127.0.0.1:${outsidePort}/`);
  assert.equal(await local.text(), "outside");
  outsideHits = 0;
});

test("an MCP HTTP server outside this Mac fails without being contacted or retried", { skip }, async () => {
  attempts.delete(lanAddress!);
  const mcp = createMcpAdapter({ clientVersion: "test", env: home.env, workingDirectory: home.workspace });
  try {
    const status = await mcp.connectServer("remote-http", {
      type: "http",
      url: `http://${lanAddress}:${outsidePort}/mcp`,
      protocolVersion: "legacy",
    });
    assert.equal(status.status, "failed", JSON.stringify(status));
  } finally {
    await mcp.close();
  }
  assert.equal(outsideHits, 0);
  assert.ok((attempts.get(lanAddress!) ?? 0) <= 1, `attempts: ${attempts.get(lanAddress!)}`);
});

function broker() {
  return {
    requestPermission: async (_request: PermissionBrokerRequest): Promise<PermissionBrokerResult> => ({
      decision: "allow",
      reason: "Approved once",
    }),
  };
}

test("WebFetch, an unsandboxed curl and a sandboxed curl fail while a loopback model keeps working", { skip, timeout: 120_000 }, async () => {
  const settingsPath = join(home.home, "command-sandbox.json");
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      projects: Object.fromEntries(
        [home.workspace, await realpath(home.workspace)].map((key) => [key, { mode: "workspace-write", network: "on", autoApprove: true }]),
      ),
    }),
  );
  model.script.push(
    { toolCall: { id: "call_web", name: "WebFetch", arguments: { url: "http://orvlet-offline-probe.invalid/", prompt: "Read it" } } },
    // RFC 5737 documentation address: Seatbelt refuses it before any packet leaves.
    { toolCall: { id: "call_curl_free", name: "Bash", arguments: { command: "curl -s --max-time 5 http://192.0.2.1:9/; echo \" exit=$?\"", description: "Fetch", dangerouslyDisableSandbox: true } } },
    { toolCall: { id: "call_curl_sandboxed", name: "Bash", arguments: { command: `curl -s --max-time 5 http://${lanAddress}:${outsidePort}/; echo " exit=$?"`, description: "Fetch" } } },
    { text: ["Done."] },
  );
  const instance = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: broker(),
    executionPort: createNodeExecutionAdapter({
      commandSandbox: { settingsPath, enforcement: "seatbelt" },
      workspaceScope: { workspaceRoot: home.workspace },
      outputRootDir: join(home.home, "exec"),
    }),
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" },
  });
  const startedAt = Date.now();
  try {
    const result = await instance.submitPrompt({ text: "fetch things" });
    assert.equal(result.response, "Done.", "the loopback model works offline");
  } finally {
    await instance.close();
  }
  const messages = (model.turnRequests.at(-1) as { messages: { tool_call_id?: string; content?: unknown }[] }).messages;
  const resultOf = (id: string) => JSON.stringify(messages.find((message) => message.tool_call_id === id)?.content ?? "");
  assert.match(resultOf("call_web"), /offline|EOFFLINE/iu);
  assert.match(resultOf("call_curl_free"), /exit=7/u, "the unsandboxed command ran in the offline profile");
  assert.match(resultOf("call_curl_sandboxed"), /exit=7/u, `the sandboxed command had its network turned off: ${resultOf("call_curl_sandboxed")}`);
  assert.equal(outsideHits, 0);
  assert.ok(Date.now() - startedAt < 60_000, "refusals are immediate, not timeouts");

  const audit = parseNetworkAuditLines(await readFile(join(home.home, ".orvlet", "v2", "network-audit.jsonl"), "utf8"));
  assert.ok(audit.some((entry) => entry.host === lanAddress && entry.decision === "blocked"));
  assert.ok(audit.some((entry) => entry.host === "orvlet-offline-probe.invalid" && entry.decision === "blocked"));
});
