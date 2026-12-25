// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-sensitive-env.row3104.test.ts
// Row 3104: a sensitive environment value supplied by the Host reaches ONLY the agent it belongs to. The Host puts it in the runtime's
// environment (one hashed variable); the runtime captures it and removes it from its environment, so no tool subprocess inherits it;
// the agent launcher hands it to that agent's process. An echo-env fake agent proves who sees it.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { agentSecretEnvKey, buildOrvletToolEnvPassthroughEnv, sanitizeOrvletRuntimeEnvInPlace } from "@orvlet/shared/runtime-env";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

const FAKE_AGENT = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));
const SECRET = "s3cret-3104-value";

let home: AcpHome;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

before(async () => {
  home = await createAcpHome(1);
  const echo = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, command: process.execPath, args: [FAKE_AGENT], env: ["FAKE_ACP_LOG", "FAKE_ACP_ECHO_ENV"], ...extra });
  await writeFile(join(home.home, ".orvlet", "cli", "external-agents.json"), JSON.stringify({ version: 1, agents: [echo("owner", { sensitiveEnv: ["ECHO_TOKEN"] }), echo("bystander")] }));
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await home.cleanup();
});

async function runAgent(agentId: string): Promise<{ values: Record<string, string | null> }> {
  const log = join(home.home, `${agentId}.log`);
  await writeFile(log, "");
  const app = await createOrvletApp({
    env: { ...home.env, FAKE_ACP_LOG: log, FAKE_ACP_ECHO_ENV: "ECHO_TOKEN" },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { async requestPermission() { return { decision: "allow", reason: "ok" }; } },
    externalAgent: { agentId, useWorktree: false },
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
  await app.submitPrompt({ text: "hello" });
  await app.close();
  const entries = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method?: string; values?: Record<string, string | null> });
  return { values: entries.find((entry) => entry.method === "env-echo")?.values ?? {} };
}

test("the hashed carrier hides the agent and the name, and is stable", () => {
  const key = agentSecretEnvKey("owner", "ECHO_TOKEN");
  assert.match(key, /^ORVLET_AGENT_SECRET_[0-9A-F]{24}$/u);
  assert.equal(key, agentSecretEnvKey("owner", "ECHO_TOKEN"));
  assert.notEqual(key, agentSecretEnvKey("bystander", "ECHO_TOKEN"));
  assert.ok(!key.includes("OWNER") && !key.includes("ECHO"));
});

test("only the owning agent's process receives the value; the runtime environment and tool environment never hold it", async () => {
  const key = agentSecretEnvKey("owner", "ECHO_TOKEN");
  process.env[key] = SECRET; // what the Host adds to the runtime's environment at spawn
  try {
    sanitizeOrvletRuntimeEnvInPlace(process.env); // what the runtime does at start
    assert.equal(process.env[key], undefined, "the runtime removed the carrier from its own environment, so Bash and MCP children cannot inherit it");
    assert.deepEqual(buildOrvletToolEnvPassthroughEnv({ [key]: SECRET }), {}, "the tool environment passthrough never restores it");
    const owner = await runAgent("owner");
    assert.equal(owner.values.ECHO_TOKEN, SECRET, "the agent that owns the value receives it under its own variable name");
    const bystander = await runAgent("bystander");
    assert.equal(bystander.values.ECHO_TOKEN, null, "another agent does not receive it");
  } finally {
    delete process.env[key];
  }
});
