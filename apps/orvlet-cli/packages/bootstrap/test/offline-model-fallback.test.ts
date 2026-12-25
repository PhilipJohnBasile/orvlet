// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/offline-model-fallback.test.ts
// specs/offline-mode.md "Model requests of the agent" and "Private inference on this Mac";
// specs/provider-neutral-models.md "Model fallback". This test process plays an agent that installed
// the offline guard against a desktop settings file with `offlineMode: true`. Its local model on
// 127.0.0.1 names a model on this Mac's LAN address (outside this Mac for the guard) as its
// fallback. A real app shows that a failing local model never switches the turn to that model (no
// connection to it is even attempted), and that the same model, selected directly, is refused once
// with the offline message and not retried. The outside server counts every request it receives.
// The app loads `@orvlet/adapters` from its built `dist`; the classifier rule for refusals is covered
// at the source in apps/orvlet-cli/packages/adapters/test/offline-model-refusal.test.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { installOfflineGuardForProcess } from "@orvlet/shared/offline-guard";
import { OFFLINE_ERROR_MESSAGE, parseNetworkAuditLines } from "@orvlet/shared/offline-mode";
import { completeModelFlag } from "../src/acp/entrypoint.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { createModelCatalogPort, OFFLINE_MODEL_UNAVAILABLE_REASON } from "../src/app/model-catalog-port.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import type { ProviderRegistryModelSource } from "../src/app/provider-registry-model-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
const skip =
  process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") || !lanAddress
    ? "needs macOS sandbox-exec and a non-loopback IPv4 address"
    : false;

let home: AcpHome;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let local: Server;
let localTurnRequests = 0;
let outside: Server;
let outsidePort: number;
let outsideHits = 0;
const attempts = new Map<string, number>();

async function listen(server: Server, host: string): Promise<number> {
  await new Promise<void>((done) => server.listen(0, host, done));
  return (server.address() as { port: number }).port;
}

before(async () => {
  if (skip) return;
  // The local model is out of quota: a fallback trigger that the adapter does not retry.
  local = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { tools?: unknown[] };
      if (Array.isArray(body.tools) && body.tools.length > 0) localTurnRequests += 1;
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "insufficient_quota", type: "insufficient_quota", message: "You exceeded your current quota." } }));
    });
  });
  const localPort = await listen(local, "127.0.0.1");
  outside = createServer((_request, response) => {
    outsideHits += 1;
    response.writeHead(500);
    response.end("outside");
  });
  outsidePort = await listen(outside, "0.0.0.0");

  home = await createAcpHome(localPort, undefined, {
    modelProperties: { fallbackModels: [{ providerId: "outside", modelId: "outside-model" }] },
  });
  const providerFile = join(home.home, ".orvlet", "v2", "provider_config.json");
  const config = JSON.parse(await readFile(providerFile, "utf8"));
  config.config.providerConfigRules.providerRules.push({
    providerId: "outside",
    templateId: "local-openai-compatible",
    providerName: "Outside",
    enabled: true,
    config: {
      group: "standard-personal",
      access: { type: "api-key" },
      api: { type: "openai-chat-completions", baseUrl: `http://${lanAddress}:${outsidePort}/v1` },
      personalModelIds: ["outside-model"],
    },
  });
  await writeFile(providerFile, JSON.stringify(config));

  process.env[MANAGED_REQUIREMENTS_FILE_ENV] = join(home.home, "absent.json");
  process.env.ORVLET_DESKTOP_HOME_DIR = home.home;
  await mkdir(join(home.home, ".orvlet", "v2"), { recursive: true });
  await writeFile(join(home.home, ".orvlet", "v2", "setting.json"), JSON.stringify({ offlineMode: true }));
  const state = await installOfflineGuardForProcess("agent");
  assert.equal(state.isOffline(), true);
  // Counts every connection attempt the guard sees (it runs before the guard).
  const guarded = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function counted(this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const host = typeof first === "object" && first ? String((first as { host?: unknown }).host ?? "") : "";
    if (host) attempts.set(host, (attempts.get(host) ?? 0) + 1);
    return (guarded as (...rest: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  if (skip) return;
  store.close();
  providerRuntime.dispose();
  local.close();
  outside.close();
  await home.cleanup();
});

async function auditHosts(): Promise<string[]> {
  // The audit writer appends asynchronously.
  await new Promise((done) => setTimeout(done, 300));
  const file = join(home.home, ".orvlet", "v2", "network-audit.jsonl");
  if (!existsSync(file)) return [];
  return parseNetworkAuditLines(await readFile(file, "utf8")).map((entry) => `${entry.decision} ${entry.host}`);
}

function createApp() {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" },
  });
}

function describeOutcome(outcome: unknown): string {
  return outcome instanceof Error ? `${outcome.message} ${String((outcome as { cause?: unknown }).cause ?? "")}` : JSON.stringify(outcome);
}

test("the catalog marks models outside this Mac unavailable while Work offline is on", () => {
  let offline = true;
  const provider = (providerId: string, baseUrl: string) => ({
    providerId,
    config: { api: { baseUrl } },
    models: [{ modelId: `${providerId}-model`, config: { optionSpecs: { reasoningLevel: { values: ["none"] } }, properties: { inputFormat: { supportsImage: false } } } }],
  });
  const registry = {
    getView: () => ({
      revision: 1,
      providers: [
        provider("loopback", "http://127.0.0.1:8080/v1"),
        provider("named", "http://localhost:1234/v1"),
        provider("engine", "http://127.0.0.1:0/v1"),
        provider("unspecified", "http://0.0.0.0:8000/v1"),
        provider("lan", "http://192.168.1.20:11434/v1"),
        provider("cloud", "https://api.example.com/v1"),
      ],
    }),
  } as unknown as ProviderRegistryModelSource;
  const catalog = createModelCatalogPort({ registry, currentSelection: () => undefined, isOffline: () => offline });
  const reasons = () => Object.fromEntries(catalog.listModels().map((entry) => [entry.providerId, entry.disabledReason ?? null]));
  assert.deepEqual(reasons(), {
    loopback: null,
    named: null,
    engine: null,
    unspecified: null,
    lan: OFFLINE_MODEL_UNAVAILABLE_REASON,
    cloud: OFFLINE_MODEL_UNAVAILABLE_REASON,
  });
  offline = false;
  assert.ok(Object.values(reasons()).every((reason) => reason === null), "the catalog follows the switch on every read");
  const withoutSwitch = createModelCatalogPort({ registry, currentSelection: () => undefined });
  assert.ok(withoutSwitch.listModels().every((entry) => entry.disabledReason === undefined), "no guard, no offline facts");
});

test("a failing local model never falls back to a model outside this Mac", { skip, timeout: 60_000 }, async () => {
  const app = await createApp();
  let outcome: unknown;
  try {
    outcome = await app.submitPrompt({ text: "hello" }).catch((error: unknown) => error);
  } finally {
    await app.close();
  }
  assert.equal(localTurnRequests, 1, `the out-of-quota local model was asked once: ${describeOutcome(outcome)}`);
  assert.equal(attempts.get(lanAddress!) ?? 0, 0, "no connection to the fallback model was even attempted");
  assert.equal(outsideHits, 0);
  assert.ok(!(await auditHosts()).some((entry) => entry.endsWith(` ${lanAddress}`)), "nothing outside this Mac in the audit log");
  assert.doesNotMatch(describeOutcome(outcome), /working offline/u, "the turn ended with the local model's failure");
});

test("a model outside this Mac selected directly is refused once with the offline message", { skip, timeout: 60_000 }, async () => {
  const app = await createApp();
  const startedAt = Date.now();
  let outcome: unknown;
  try {
    await app.setModel(completeModelFlag({ providerId: "outside", modelId: "outside-model" }, providerRuntime.runtime.registryService as never));
    outcome = await app.submitPrompt({ text: "hello" }).catch((error: unknown) => error);
  } finally {
    await app.close();
  }
  assert.ok(describeOutcome(outcome).includes(OFFLINE_ERROR_MESSAGE), `the offline message: ${describeOutcome(outcome)}`);
  assert.equal(attempts.get(lanAddress!), 1, "one attempt, no retry");
  assert.equal(outsideHits, 0, "the outside server received nothing");
  assert.ok(Date.now() - startedAt < 20_000, "the refusal ends the turn at once, without retry delays");
  assert.ok((await auditHosts()).includes(`blocked ${lanAddress}`), "the refusal is in the audit log");
});
