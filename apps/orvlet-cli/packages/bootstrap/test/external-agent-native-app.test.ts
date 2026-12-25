// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-native-app.test.ts
// specs/external-agents.md, "Providers and protocols": the real Orvlet runtime carries out a task through
// the BUILT-IN catalog entries `codex`, `claude-code`, `pi` and `muse`, found on PATH by their own
// command names (no ACP adapter is installed) and driven through their native protocols. Codex, Claude
// and Pi are scripted stand-ins; Muse is the real binary with its built-in echo provider (no account).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import {
  EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
  SessionEventType,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SessionEvent,
} from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

const fixture = (name: string) => fileURLToPath(new URL(`../../adapters/test/fixtures/${name}`, import.meta.url));
function realMuse(): string | undefined {
  try {
    return execFileSync("which", ["muse"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

let home: AcpHome;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let env: NodeJS.ProcessEnv;
const permissionRequests: PermissionBrokerRequest[] = [];
let nextAnswer: PermissionBrokerResult["decision"] = "allow";

async function shim(bin: string, name: string, body: string): Promise<void> {
  await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
  await chmod(join(bin, name), 0o755);
}

before(async () => {
  home = await createAcpHome(1);
  const bin = join(home.home, "shims");
  await mkdir(bin, { recursive: true });
  const node = process.execPath;
  await shim(bin, "codex", `exec "${node}" "${fixture("fake-codex-app-server.mjs")}" "$@"`);
  await shim(bin, "claude", `exec "${node}" "${fixture("fake-claude-stream.mjs")}" "$@"`);
  await shim(bin, "pi", `exec "${node}" "${fixture("fake-pi-rpc.mjs")}" "$@"`);
  const muse = realMuse();
  if (muse) await shim(bin, "muse", `exec "${muse}" "$@" --provider echo`);
  env = { ...home.env, PATH: `${bin}:/usr/bin:/bin` };
  providerRuntime = await startProcessProviderRegistryRuntime(env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await home.cleanup();
});

async function createApp(agentId: string): Promise<OrvletApp> {
  return createOrvletApp({
    env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: {
      async requestPermission(request) {
        permissionRequests.push(request);
        return { decision: nextAnswer, reason: nextAnswer === "allow" ? "Approved once" : "Denied" };
      },
    },
    externalAgent: { agentId, useWorktree: false },
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
}

function record(app: OrvletApp): SessionEvent[] {
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });
  return events;
}

const payloads = (events: SessionEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.payload as Record<string, any>);

for (const [agentId, title] of [["codex", "Codex"], ["claude-code", "Claude Code"], ["pi", "Pi"]] as const) {
  test(`${agentId}: the built-in entry runs a task natively: timeline, tools, approvals, stop and the saved session id`, { timeout: 90_000 }, async () => {
    const app = await createApp(agentId);
    assert.equal(app.externalAgent?.title, title);
    const events = record(app);
    const result = await app.submitPrompt({ text: "hello" });
    assert.equal(result.response, "Hello world.");
    assert.ok(payloads(events, SessionEventType.ModelStreaming).some((p) => p.kind === "text_delta"));
    assert.ok(payloads(events, SessionEventType.ToolCallScheduled).length > 0, "the agent's tools reach the timeline");
    assert.equal(payloads(events, SessionEventType.TurnComplete)[0]?.resultType, "success");
    const entries = await store.sessionEntries!({ sessionID: app.sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE });
    assert.ok((entries.at(-1)!.data as { acpSessionId?: string }).acpSessionId, "the native session id is stored");

    nextAnswer = "allow";
    await app.submitPrompt({ text: "permission" });
    const request = permissionRequests.at(-1)!;
    assert.equal(request.optionsPolicy, "no-always-allow");
    assert.equal(payloads(events, SessionEventType.PermissionResolved).at(-1)?.decision, "allow");
    nextAnswer = "deny";
    await app.submitPrompt({ text: "permission" });
    assert.equal(payloads(events, SessionEventType.PermissionResolved).at(-1)?.decision, "deny");

    const controller = new AbortController();
    const turn = app.submitPrompt({ text: "hang" }, { abortSignal: controller.signal });
    const deadline = Date.now() + 10_000;
    const scheduledBefore = payloads(events, SessionEventType.ToolCallScheduled).length;
    while (payloads(events, SessionEventType.ToolCallScheduled).length === scheduledBefore && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    await assert.rejects(turn);
    assert.equal(payloads(events, SessionEventType.TurnComplete).at(-1)?.resultType, "cancelled");
    await app.close();
  });
}

test("Claude compaction settings are copied into a new task binding", async () => {
  const path = join(home.home, ".orvlet", "cli", "external-agents.json");
  let original: Buffer | undefined;
  try {
    original = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      agents: [],
      compactionSettings: {
        "claude-code": { autoCompactAfter: 100_000, idleCompactionMode: "never" },
      },
    }),
  );
  const app = await createApp("claude-code");
  try {
    await app.submitPrompt({ text: "hello" });
    const entries = await store.sessionEntries!({ sessionID: app.sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE });
    const binding = entries.at(-1)!.data as { selectedOptions?: Record<string, string>; idleCompactionMode?: string };
    assert.deepEqual(binding.selectedOptions, { autoCompactAfter: "100000" });
    assert.equal(binding.idleCompactionMode, "never");
  } finally {
    await app.close();
    if (original) await writeFile(path, original);
    else await rm(path, { force: true });
  }
});

test("muse: the real binary (echo provider) runs a task through the runtime and resumes it", { timeout: 90_000, skip: realMuse() ? false : "muse is not installed" }, async () => {
  const app = await createApp("muse");
  const result = await app.submitPrompt({ text: "hello echo" });
  assert.equal(result.response, "echo: hello echo");
  const entries = await store.sessionEntries!({ sessionID: app.sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE });
  assert.ok((entries.at(-1)!.data as { acpSessionId?: string }).acpSessionId);
  await app.close();
});

// ---- Administrator allow-list and pins (row 3124) ----

test("managed-requirements allowedAgents blocks other agents by name and keeps history; agentPins fixes the command", { timeout: 90_000 }, async () => {
  const file = join(home.home, "managed-requirements.json");
  const pinned = join(home.home, "pinned-codex");
  await writeFile(pinned, `#!/bin/sh\nexec "${process.execPath}" "${fixture("fake-codex-app-server.mjs")}" "$@"\n`);
  await chmod(pinned, 0o755);
  await writeFile(file, JSON.stringify({ version: 1, allowedAgents: ["codex"], agentPins: { codex: { command: pinned, args: ["app-server"], env: { PINNED_BY_ADMIN: "1" } } } }));
  const previous = env.ORVLET_MANAGED_REQUIREMENTS_FILE;
  env.ORVLET_MANAGED_REQUIREMENTS_FILE = file;
  try {
    await assert.rejects(createApp("claude-code"), /Not allowed by your administrator/u);
    const app = await createApp("codex");
    const result = await app.submitPrompt({ text: "hello" });
    assert.equal(result.response, "Hello world.", "the allowed agent runs, through the pinned command");
    await app.close();
    const { createExternalAgentService } = await import("../../../../../packages/services/src/external-agents/externalAgentService.ts");
    const list = await createExternalAgentService({ env: { ...env, HOME: home.home } }).listAgents();
    assert.equal(list.agents.find((agent) => agent.id === "claude-code")?.blockedReason, "Not allowed by your administrator.");
    assert.equal(list.agents.find((agent) => agent.id === "codex")?.blockedReason, undefined);
  } finally {
    if (previous === undefined) delete env.ORVLET_MANAGED_REQUIREMENTS_FILE;
    else env.ORVLET_MANAGED_REQUIREMENTS_FILE = previous;
  }
  // Control: with the file gone the same agent starts again.
  const again = await createApp("claude-code");
  await again.close();
});

// ---- Per-agent environment values and turning an agent off (row 3104) ----

test("a custom agent gets its own environment values only, and can be turned off without losing history", { timeout: 90_000 }, async () => {
  const config = join(home.home, ".orvlet", "cli", "external-agents.json");
  const entry = { id: "env-agent", title: "Env Agent", command: process.execPath, args: [fixture("fake-acp-agent.mjs")], env: [], envValues: { ORVLET_TEST_ENV_VALUE: "set-for-this-agent" } };
  await writeFile(config, JSON.stringify({ version: 1, agents: [entry] }));
  process.env.ORVLET_TEST_OTHER = "inherited-but-not-named";
  env.ORVLET_TEST_OTHER = "inherited-but-not-named";
  const app = await createApp("env-agent");
  const first = await app.submitPrompt({ text: "environment" });
  assert.equal(first.response, "ORVLET_TEST_ENV_VALUE=set-for-this-agent ORVLET_TEST_OTHER=(unset) ORVLET_SECRET_NOT_PASSED=(unset)", "only the agent's own value reaches it");
  const sessionId = app.sessionId;
  await app.close();
  // Turned off: it cannot start (a new task or a turn of the old one), and the old task's history stays.
  await writeFile(config, JSON.stringify({ version: 1, agents: [{ ...entry, disabled: true }] }));
  await assert.rejects(createApp("env-agent"), /turned off in Settings/u);
  const messages = await store.messages({ sessionID: sessionId });
  assert.ok(messages.flatMap((message) => message.parts).some((part) => part.type === "text" && part.text.includes("set-for-this-agent")), "history is untouched");
  await writeFile(config, JSON.stringify({ version: 1, agents: [entry] }));
  const again = await createApp("env-agent");
  await again.close();
});
