// Row 3227: returning to an earlier AI resumes its own session with only what changed since it was last active.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-resume.row3227.test.ts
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
import type { SessionEvent, SessionId } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { startScriptedModel, type ModelStep, type ScriptedModel } from "./v4-host-harness.ts";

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
      agents: [
        { id: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], env: ["FAKE_ACP_LOG"] },
        // The same agent, but it announces no session/load: a returning switch cannot resume it.
        { id: "fake-noload", title: "No Load Agent", command: "/usr/bin/env", args: ["FAKE_ACP_NO_LOAD=1", process.execPath, FAKE_AGENT], env: ["FAKE_ACP_LOG"] },
      ],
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

async function methods(): Promise<Array<{ method?: string; params?: { prompt?: Array<{ text?: string }> } }>> {
  const text = await readFile(agentLog, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("returning to an earlier agent resumes its session and sends only the messages since", { timeout: 120_000 }, async () => {
  await writeFile(agentLog, "");
  const app = await createApp();
  script.push({ text: "Noted: the word is PELICAN." });
  await app.submitPrompt({ text: "Remember the word PELICAN." });
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  await app.submitPrompt({ text: "hello" });
  // Away to Orvlet for one exchange the agent did not see.
  await app.switchExternalAgent!(null);
  script.push({ text: "Orvlet answer about ZEBRA." });
  await app.submitPrompt({ text: "Now remember ZEBRA." });
  // Back: the agent's own session is loaded, and its prompt holds only the ZEBRA exchange.
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  await app.submitPrompt({ text: "what is new?" });
  const log = await methods();
  assert.ok(log.some((m) => m.method === "session/load"), "the agent's own session was loaded");
  const prompts = log.filter((m) => m.method === "session/prompt").map((m) => JSON.stringify(m.params?.prompt ?? []));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /since you were last active/);
  assert.match(prompts[1]!, /Now remember ZEBRA\./);
  assert.match(prompts[1]!, /Orvlet answer about ZEBRA\./);
  assert.doesNotMatch(prompts[1]!, /PELICAN/, "messages the agent already saw are not sent again");
  assert.match(prompts[1]!, /\{"type":"text","text":"what is new\?"\}\]$/, "the new message is its own last block");
  await app.close();
});

test("an agent that cannot resume starts fresh with the bounded selection and says so", { timeout: 120_000 }, async () => {
  await writeFile(agentLog, "");
  const app = await createApp();
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });
  script.push({ text: "Noted: the word is PELICAN." });
  await app.submitPrompt({ text: "Remember the word PELICAN." });
  await app.switchExternalAgent!({ agentId: "fake-noload", useWorktree: false });
  await app.submitPrompt({ text: "hello" });
  await app.switchExternalAgent!(null);
  script.push({ text: "Orvlet answer about ZEBRA." });
  await app.submitPrompt({ text: "Now remember ZEBRA." });
  await app.switchExternalAgent!({ agentId: "fake-noload", useWorktree: false });
  await app.submitPrompt({ text: "what is new?" });
  const prompts = (await methods()).filter((m) => m.method === "session/prompt").map((m) => JSON.stringify(m.params?.prompt ?? []));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /Context handed over by Orvlet from this task so far/, "a fresh session gets the bounded selection");
  assert.match(prompts[1]!, /PELICAN/);
  assert.match(prompts[1]!, /ZEBRA/);
  assert.ok(JSON.stringify(events).includes("could not resume its previous session"), "the timeline says so");
  assert.ok(events.some((event) => event.type === "external_agent_resume_fallback"), "a turn-level resume-fallback event is published (rendered as a timeline marker)");
  await app.close();
});

test("a rollback that removed the last message the agent saw starts it fresh", { timeout: 120_000 }, async () => {
  const { aiSessionRefSchema } = await import("@orvlet/shared/ai-participants");
  await writeFile(agentLog, "");
  const app = await createApp();
  script.push({ text: "First answer." });
  await app.submitPrompt({ text: "first" });
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  await app.submitPrompt({ text: "hello" });
  await app.switchExternalAgent!(null);
  // Point the agent's saved reference at a message that is not on the task's branch (as after a rewind or fork).
  const entries = await store.sessionEntries!({ sessionID: app.sessionId, type: "ai_session" });
  const entry = entries.find((candidate) => aiSessionRefSchema.safeParse(candidate.data).success)!;
  await store.saveSessionEntry!({ ...entry, data: { ...(entry.data as object), coveredThroughMessageId: "msg-removed-by-rewind" } } as never);
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  await app.submitPrompt({ text: "what now?" });
  const log = await methods();
  const prompts = log.filter((m) => m.method === "session/prompt").map((m) => JSON.stringify(m.params?.prompt ?? []));
  assert.match(prompts[1]!, /Context handed over by Orvlet from this task so far/);
  assert.equal(log.filter((m) => m.method === "session/load").length, 0, "the stale session is not loaded");
  await app.close();
});
