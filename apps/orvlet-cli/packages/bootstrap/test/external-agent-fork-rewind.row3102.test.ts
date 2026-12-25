// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-fork-rewind.row3102.test.ts
// Row 3102 on the real Orvlet runtime with a fake ACP agent that announces session/fork:
// - a fork that keeps every turn is bound to the agent's OWN forked session (session/fork), not to the parent's session id;
// - a fork that drops later turns starts a fresh agent session (no acpSessionId): the agent's session would still remember the dropped turns;
// - a rewind of the conversation rolls the agent back: it opens a fresh session on the next turn and the timeline says it forgot earlier turns.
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

const FAKE_AGENT = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));
let home: AcpHome;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let log: string;

before(async () => {
  home = await createAcpHome(1);
  log = join(home.home, "agent.log");
  process.env.FAKE_ACP_LOG = log;
  process.env.FAKE_ACP_SESSIONS = "1";
  await writeFile(join(home.home, ".orvlet", "cli", "external-agents.json"), JSON.stringify({ version: 1, agents: [{ id: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], env: ["FAKE_ACP_LOG", "FAKE_ACP_SESSIONS"] }] }));
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});
after(async () => {
  delete process.env.FAKE_ACP_SESSIONS;
  store.close();
  providerRuntime.dispose();
  await home.cleanup();
});

async function createApp(): Promise<OrvletApp> {
  return createOrvletApp({
    env: { ...home.env, FAKE_ACP_LOG: log, FAKE_ACP_SESSIONS: "1" },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { async requestPermission() { return { decision: "allow", reason: "ok" }; } },
    externalAgent: { agentId: "fake", useWorktree: false },
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
}
const bindingOf = async (sessionId: string) =>
  ((await store.sessionEntries!({ sessionID: sessionId as SessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE })).at(-1)?.data ?? {}) as { acpSessionId?: string };
const methods = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

test("a fork that keeps every turn uses the agent's own session/fork; a fork that drops turns starts fresh", async () => {
  const app = await createApp();
  await app.submitPrompt({ text: "first" });
  await app.submitPrompt({ text: "second" });
  const parent = (await bindingOf(app.sessionId)).acpSessionId;
  assert.ok(parent, "the parent task is bound to an agent session");
  const turns = await app.runtime.listSessionTurns();
  assert.ok(turns.length >= 2);
  // Keep everything: the whole conversation is copied, nothing is dropped.
  const whole = await app.runtime.forkSessionAtMessageGuarded({ throughTurn: turns.at(-1)!.turnId, expectDrop: { turnIds: [] }, sourceCommandId: "cmd-whole" });
  assert.equal((await bindingOf(whole.forkedSessionId)).acpSessionId, `${parent}-fork`, `the fork is bound to the agent's own forked session; agent saw: ${(await methods()).map((entry) => entry.method).join(",")}`);
  assert.ok((await methods()).some((entry) => entry.method === "session/fork" && entry.params?.sessionId === parent), "the agent was asked to fork its session");
  assert.equal((await bindingOf(app.sessionId)).acpSessionId, parent, "the parent keeps its own session");
  // Drop the second turn: the agent's session would still remember it, so the fork must not share it.
  const partial = await app.runtime.forkSessionAtMessageGuarded({ throughTurn: turns[0]!.turnId, expectDrop: { turnIds: [turns.at(-1)!.turnId] }, sourceCommandId: "cmd-partial" });
  assert.equal((await bindingOf(partial.forkedSessionId)).acpSessionId, undefined, "a fork that drops turns is not bound to the parent's session");
  await app.close();
});

test("rewinding the conversation rolls the external agent back: fresh session next turn and a timeline notice", async () => {
  const app = await createApp();
  try {
    const events: SessionEvent[] = [];
    app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });
    await app.submitPrompt({ text: "alpha" });
    await app.submitPrompt({ text: "beta" });
    const before = (await methods()).filter((entry) => entry.method === "session/new").length;
    const messages = await store.messages({ sessionID: app.sessionId });
    const firstUser = messages.find((message) => message.info.role === "user")!;
    await app.runtime.rewindConversationToMessage({ events, targetMessageId: firstUser.info.id as never, traceContext: app.runtime.rootTraceContext as never });
    const notice = events.filter((event) => event.type === SessionEventType.ContextReloaded).map((event) => (event.payload as { summary?: string }).summary).at(-1);
    assert.match(notice ?? "", /does not support native rewind; it starts a fresh session\./u);
    assert.equal((await bindingOf(app.sessionId)).acpSessionId, undefined, "the stored binding forgot the native session");
    await app.submitPrompt({ text: "gamma" });
    assert.equal((await methods()).filter((entry) => entry.method === "session/new").length, before + 1, "the next turn opened a fresh agent session");
  } finally {
    await app.close();
  }
});
