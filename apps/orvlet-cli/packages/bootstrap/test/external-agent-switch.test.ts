// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-switch.test.ts
// (loads the built @orvlet/core: build it first after changes). Switching agents in a task
// (specs/external-agents.md): the real runtime with a scripted model on 127.0.0.1 and the fake ACP
// agent over stdio. Orvlet turn → switch to the agent (its first prompt carries the hand-over, later
// ones do not) → back to Orvlet (the model sees the agent's reply) → resume stays Orvlet.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { EXTERNAL_AGENT_SESSION_ENTRY_TYPE, SessionEventType, type SessionEvent, type SessionId } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { requestText, startScriptedModel, type ModelStep, type ScriptedModel } from "./v4-host-harness.ts";

const FAKE_AGENT = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));

let home: AcpHome;
let model: ScriptedModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let agentLog: string;
const script: ModelStep[] = [];

before(async () => {
  model = await startScriptedModel(() => script.shift() ?? { text: "Done." });
  home = await createAcpHome(model.port);
  agentLog = join(home.home, "agent.log");
  process.env.FAKE_ACP_LOG = agentLog;
  await writeFile(
    join(home.home, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [{ id: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], env: ["FAKE_ACP_LOG"] }],
    }),
  );
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function createApp(sessionId?: SessionId): Promise<OrvletApp> {
  return createOrvletApp({
    env: { ...home.env, FAKE_ACP_LOG: agentLog },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    ...(sessionId ? { sessionId, resume: true } : {}),
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
}

async function prompts(): Promise<string[]> {
  const text = await readFile(agentLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: Array<{ text?: string }> } })
    .filter((message) => message.method === "session/prompt")
    .map((message) => JSON.stringify(message.params?.prompt ?? []));
}

test("Orvlet → external agent with a hand-over → Orvlet, and resume keeps Orvlet", { timeout: 90_000 }, async () => {
  const app = await createApp();
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });
  assert.equal(app.externalAgent, undefined);

  script.push({ text: "Noted: the password word is PELICAN." });
  const first = await app.submitPrompt({ text: "Remember the word PELICAN." });
  assert.equal(first.response, "Noted: the password word is PELICAN.");

  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  assert.equal(app.externalAgent?.title, "Fake Agent");
  const changed = events.filter((event) => event.type === SessionEventType.ExternalAgentChanged);
  assert.deepEqual((changed.at(-1)!.payload as { externalAgent: { id: string } }).externalAgent.id, "fake");

  const second = await app.submitPrompt({ text: "hello" });
  assert.equal(second.response, "Hello world.");
  const sent = await prompts();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Context handed over by Orvlet from this task so far/);
  assert.match(sent[0]!, /User: Remember the word PELICAN\./);
  assert.match(sent[0]!, /Assistant: Noted: the password word is PELICAN\./);
  assert.match(sent[0]!, /\{"type":"text","text":"hello"\}\]$/, "the new message is its own last block");

  await app.submitPrompt({ text: "hello again" });
  const later = await prompts();
  assert.equal(later.length, 2);
  assert.doesNotMatch(later[1]!, /handed over/, "the hand-over is sent once");

  await app.switchExternalAgent!(null);
  assert.equal(app.externalAgent, undefined);
  const entries = await store.sessionEntries!({ sessionID: app.sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE });
  assert.equal((entries.at(-1)!.data as { active?: boolean }).active, false);

  const before = model.turnRequests.length;
  script.push({ text: "The agent said hello." });
  const back = await app.submitPrompt({ text: "What did the agent answer?" });
  assert.equal(back.response, "The agent said hello.");
  const request = requestText(model.turnRequests[before]!);
  assert.match(request, /Hello world\./, "Orvlet's model sees the agent's reply as history");
  assert.match(request, /PELICAN/);

  await assert.rejects(app.switchExternalAgent!({ agentId: "nope", useWorktree: false }), /no agent named nope/);
  assert.equal(app.externalAgent, undefined, "a refused switch changes nothing");
  const sessionId = app.sessionId;
  await app.close();

  const resumed = await createApp(sessionId);
  assert.equal(resumed.externalAgent, undefined, "a resumed task that switched back is an Orvlet task");
  await resumed.close();
});

test("MCP servers start only after switching from the external agent back to Orvlet", { timeout: 90_000 }, async () => {
  const marker = join(home.home, "mcp-started.txt");
  const app = await createOrvletApp({
    env: { ...home.env, FAKE_ACP_LOG: agentLog },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    externalAgent: { agentId: "fake", useWorktree: false },
    hostBuiltInMcpServers: {
      stub: { type: "stdio", command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`] },
    },
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
  try {
    await app.submitPrompt({ text: "hello" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await readFile(marker, "utf8").catch(() => null), null, "no MCP server starts for the external agent");
    await app.switchExternalAgent!(null);
    script.push({ text: "Orvlet again." });
    const back = await app.submitPrompt({ text: "back to you" });
    assert.equal(back.response, "Orvlet again.");
    const deadline = Date.now() + 10_000;
    while ((await readFile(marker, "utf8").catch(() => null)) === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(await readFile(marker, "utf8"), "started", "the servers start after the switch, without reopening the task");
  } finally {
    await app.close();
  }
});

test("a switch is refused while a turn is running", { timeout: 60_000 }, async () => {
  const app = await createApp();
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });
  const controller = new AbortController();
  const turn = app.submitPrompt({ text: "hang" }, { abortSignal: controller.signal });
  const deadline = Date.now() + 10_000;
  while (!events.some((event) => event.type === SessionEventType.ToolCallScheduled) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await assert.rejects(app.switchExternalAgent!(null), /Stop the running turn before switching agents/);
  assert.equal(app.externalAgent?.title, "Fake Agent");
  controller.abort();
  await assert.rejects(turn);
  await app.switchExternalAgent!(null);
  assert.equal(app.externalAgent, undefined);
  await app.close();
});
