// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/ai-runs.test.ts
// (loads the built @orvlet/core: build it first after changes). App-owned conversation across AIs
// (specs/multi-ai-chat.md): the real runtime with a scripted model on 127.0.0.1 and the fake ACP agent
// over stdio. One task holds runs from two AIs, and a switch keeps the earlier agent's session id.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { EXTERNAL_AGENT_SESSION_ENTRY_TYPE, SessionEventType, type SessionEvent, type SessionId } from "@orvlet/contracts";
import {
  AI_HANDOFF_SESSION_ENTRY_TYPE,
  AI_RUN_SESSION_ENTRY_TYPE,
  AI_SESSION_REF_ENTRY_TYPE,
  foldAiSessionRefs,
  parseAiRuns,
  type SessionAi,
} from "@orvlet/shared/ai-participants";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { startScriptedModel, type ModelStep, type ScriptedModel } from "./v4-host-harness.ts";

const FAKE_AGENT = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));

let home: AcpHome;
let model: ScriptedModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const script: ModelStep[] = [];

before(async () => {
  model = await startScriptedModel(() => script.shift() ?? { text: "Done." });
  home = await createAcpHome(model.port);
  await writeFile(
    join(home.home, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        { id: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], env: [] },
        { id: "other", title: "Other Agent", command: process.execPath, args: [FAKE_AGENT], env: [] },
        { id: "fake-work", title: "Fake (work)", instanceOf: "fake", environment: { XDG_CONFIG_HOME: "~/.fake-work" } },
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

function createApp(sessionId?: SessionId, runtimeConfig: Record<string, unknown> = {}): Promise<OrvletApp> {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    ...(sessionId ? { sessionId, resume: true } : {}),
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace, ...runtimeConfig },
  });
}

async function runsOf(sessionId: SessionId) {
  return parseAiRuns(await store.sessionEntries!({ sessionID: sessionId, type: AI_RUN_SESSION_ENTRY_TYPE }));
}

async function refsOf(sessionId: SessionId) {
  return foldAiSessionRefs(
    await store.sessionEntries!({ sessionID: sessionId, type: AI_SESSION_REF_ENTRY_TYPE }),
    await store.sessionEntries!({ sessionID: sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE }),
  );
}

test("row3222: a mixed local then external conversation forks at its latest external completion", async () => {
  const app = await createApp();
  try {
    script.push({ text: "Original model completion." });
    await app.submitPrompt({ text: "Start locally" });
    await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
    await app.submitPrompt({ text: "Continue externally" });
    const turns = await app.runtime.listSessionTurns();
    const fork = await app.runtime.forkSessionAtMessageGuarded({ throughTurn: turns.at(-1)!.turnId, expectDrop: { turnIds: [] }, sourceCommandId: "row3222-mixed-fork" });
    assert.notEqual(fork.forkedSessionId, app.sessionId);
    const messages = await store.messages({ sessionID: fork.forkedSessionId as SessionId });
    assert.ok(messages.some(message => message.info.metadata?.ai?.runner === "external"));
  } finally { await app.close(); }
});

test("one task holds runs from several AIs and keeps every agent's session id", { timeout: 90_000 }, async () => {
  const app = await createApp();
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });
  script.push({ text: "From the model." });
  await app.submitPrompt({ text: "first" });
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  await app.submitPrompt({ text: "second" });
  await app.switchExternalAgent!({ agentId: "other", useWorktree: false });
  await app.submitPrompt({ text: "third" });
  await app.switchExternalAgent!(null);
  script.push({ text: "Back on the model." });
  await app.submitPrompt({ text: "fourth" });

  const sessionId = app.sessionId;
  const runs = await runsOf(sessionId);
  assert.deepEqual(runs.map((run) => run.ai.id), ["orvlet", "fake", "other", "orvlet"]);
  assert.deepEqual(runs.map((run) => run.status), ["completed", "completed", "completed", "completed"]);
  assert.equal(new Set(runs.map((run) => run.runId)).size, 4);
  assert.ok(runs[0]!.ai.modelId, "a built-in run names its model");
  assert.equal(runs[0]!.ai.location, "local", "a loopback model is local");
  assert.ok(runs[0]!.modelsUsed?.length, "the model that served the run is recorded");
  assert.equal(runs[1]!.ai.modelId, undefined, "an external run never takes Orvlet's selected model");
  assert.equal(runs[1]!.ai.location, "agent");
  assert.equal(runs[1]!.session?.kind, "acp");
  assert.notEqual(runs[1]!.session?.id, String(sessionId), "the provider's id is not the task's identity");
  assert.equal(runs[1]!.workspaceKey, runs[0]!.workspaceKey);

  const refs = await refsOf(sessionId);
  assert.deepEqual([...refs.keys()].sort(), ["fake", "other"], "the switch did not lose the first agent's session");
  assert.equal(refs.get("fake")!.nativeId, runs[1]!.session?.id);
  assert.equal(refs.get("fake")!.lastRunId, runs[1]!.runId);
  assert.ok(refs.get("fake")!.coveredThroughMessageId, "the last message the agent saw is known");

  const messages = await store.messages({ sessionID: sessionId });
  const external = messages.filter(
    (message) => message.info.role === "assistant" &&
      (message.info.metadata?.ai as { id?: string } | undefined)?.id === "fake",
  );
  assert.ok(external.length > 0, "the agent's message carries its attribution");
  for (const message of external) {
    assert.equal((message.info as { modelId?: unknown }).modelId, undefined);
    assert.equal((message.info as { providerId?: unknown }).providerId, undefined);
  }
  // A cold reopen rebuilds the same attribution from the stored messages.
  const cold = new ProductProjection(String(sessionId), "epoch");
  for (const event of synthesizeEventsFromMessages(messages, { sessionId: String(sessionId), baseTimestampMs: 1_790_000_000_000 })) cold.applyEvent(event);
  const headers = cold.getSnapshot().rows.window.filter((row) => row.kind === "turnHeader");
  assert.deepEqual(headers.map((row) => row.kind === "turnHeader" ? row.ai?.id : null), ["orvlet", "fake", "other", "orvlet"]);

  const changes = events.filter((event) => event.type === SessionEventType.AiChanged);
  const toAgent = changes.map((event) => event.payload as SessionAi).filter((payload) => payload.ai.id === "fake");
  assert.equal(toAgent.at(-1)?.capabilities.source, "reported", "initialize replaces the assumed description");
  assert.equal(toAgent.at(-1)?.capabilities.approvals.kind, "relayed");
  await app.close();

  const resumed = await createApp(sessionId);
  assert.equal((await runsOf(sessionId)).length, 4, "records survive a restart");
  await resumed.close();
});

test("two instances of one integration keep separate sessions and route by instance", { timeout: 90_000 }, async () => {
  const app = await createApp();
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  await app.submitPrompt({ text: "default instance" });
  await app.switchExternalAgent!({ agentId: "fake-work", useWorktree: false });
  await app.submitPrompt({ text: "named instance" });
  const sessionId = app.sessionId;
  const runs = await runsOf(sessionId);
  assert.deepEqual(runs.map((run) => [run.ai.id, run.ai.integration]), [["fake", "fake"], ["fake-work", "fake"]]);
  const refs = await refsOf(sessionId);
  assert.equal(refs.get("fake-work")!.integration, "fake");
  assert.notEqual(refs.get("fake")!.nativeId, undefined);
  assert.equal(refs.size, 2, "each instance keeps its own session reference");
  await app.close();
  const resumed = await createApp(sessionId);
  assert.equal(resumed.externalAgent?.agentId, "fake-work", "a resumed task routes to the same instance");
  assert.equal(resumed.externalAgent?.binding().integration, "fake");
  await resumed.close();
});

test("a remote workspace identity and session route survive a restart without merging with the local path (row 3232)", { timeout: 90_000 }, async () => {
  const remoteConfig = {
    workspaceIdentity: "remote:ssh:me@example:22:/repo",
    remoteSessionId: "remote-session-row3232",
  };
  const app = await createApp(undefined, remoteConfig);
  script.push({ text: "Remote work." });
  await app.submitPrompt({ text: "work on the remote copy" });
  const sessionId = app.sessionId;
  const before = await runsOf(sessionId);
  assert.equal(before.at(-1)?.workspaceKey, remoteConfig.workspaceIdentity, "the run keeps the remote identity");
  assert.equal(before.at(-1)?.remoteSessionId, remoteConfig.remoteSessionId, "the run keeps the remote session route");
  await app.close();

  const resumed = await createApp(sessionId, remoteConfig);
  assert.deepEqual(await runsOf(sessionId), before, "the remote identity and route survive the restart");
  await resumed.close();

  script.push({ text: "Local work." });
  const local = await createApp();
  await local.submitPrompt({ text: "work on the local copy" });
  const localRuns = await runsOf(local.sessionId);
  assert.notEqual(localRuns.at(-1)?.workspaceKey, before.at(-1)?.workspaceKey,
    "the same filesystem path on a remote Host is a different workspace key");
  assert.equal(localRuns.at(-1)?.remoteSessionId, undefined);
  await local.close();
});

test("a legacy binding reads as a reference and the task keeps working", { timeout: 90_000 }, async () => {
  const app = await createApp();
  script.push({ text: "Fine." });
  await app.submitPrompt({ text: "start" });
  const sessionId = app.sessionId;
  await app.close();
  // A task from before these records has only its legacy binding.
  const now = Date.now();
  await store.saveSessionEntry!({
    id: `${sessionId}:${EXTERNAL_AGENT_SESSION_ENTRY_TYPE}`,
    sessionID: sessionId,
    type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
    touchSession: false,
    time: { created: now, updated: now },
    data: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false, acpSessionId: "legacy-1", active: false },
  });
  const refs = await refsOf(sessionId);
  assert.equal(refs.get("fake")?.nativeId, "legacy-1", "a legacy binding reads as a session reference");
  const resumed = await createApp(sessionId);
  assert.equal(resumed.externalAgent, undefined);
  script.push({ text: "Still here." });
  assert.equal((await resumed.submitPrompt({ text: "more" })).response, "Still here.");
  await resumed.close();
});

test("a pending child wake-up admitted before a restart still wakes the parent after it (row 3232)", { timeout: 90_000 }, async () => {
  const app = await createApp();
  script.push({ text: "Parent work." });
  await app.submitPrompt({ text: "start the parent task" });
  const sessionId = app.sessionId;
  await app.close();
  // A child finished while the app was down: its wake sits admitted in the ledger, never promoted.
  await store.saveSessionInput!({
    id: "cmd_wake-row3232",
    sessionID: sessionId,
    kind: "backgroundNotification",
    delivery: "queue",
    payload: { text: "Background child finished with marker WAKE3232", taskId: "task-wake-row3232" },
  });
  script.push({ text: "Parent woke." });
  const resumed = await createApp(sessionId);
  const wakeStatus = async () =>
    (await store.listSessionInputs!({ sessionID: sessionId })).find((record) => record.id === "cmd_wake-row3232")?.status;
  const allText = async () =>
    (await store.messages({ sessionID: sessionId }))
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  // The restored wake is a task-notification command: it may start its turn on resume, or ride
  // ahead of the next user prompt. Either way the ledger row must end promoted, not discarded.
  let status = await wakeStatus();
  for (let attempt = 0; attempt < 50 && status !== "promoted"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    status = await wakeStatus();
  }
  if (status !== "promoted") {
    script.push({ text: "After wake." });
    await resumed.submitPrompt({ text: "what happened while I was away?" });
    status = await wakeStatus();
  }
  assert.equal(status, "promoted", "the pending wake was delivered after the restart, not discarded");
  assert.match(await allText(), /WAKE3232/u, "the child's result reached the parent's transcript");
  await resumed.close();
});

test("handoff records and run identities survive a restart and are never merged across workspaces (row 3232)", { timeout: 90_000 }, async () => {
  const app = await createApp();
  script.push({ text: "Local work." });
  await app.submitPrompt({ text: "do the first part" });
  await app.switchExternalAgent!({ agentId: "fake", useWorktree: false });
  await app.submitPrompt({ text: "continue with the agent" });
  const sessionId = app.sessionId;
  const handoffs = async () => store.sessionEntries!({ sessionID: sessionId, type: AI_HANDOFF_SESSION_ENTRY_TYPE });
  const before = await handoffs();
  assert.ok(before.length >= 1, "the switch saved a handoff record");
  const record = before.at(-1)!.data as { toAi?: { id?: string }; strategy?: string; includedMessageIds?: string[] };
  assert.equal(record.toAi?.id, "fake", "the record names the AI that received the handoff");
  assert.ok(record.strategy, "the record names the strategy");
  const runsBefore = await runsOf(sessionId);
  await app.close();

  const resumed = await createApp(sessionId);
  const after = await handoffs();
  assert.deepEqual(after.map((entry) => entry.id), before.map((entry) => entry.id), "handoff records survive the restart");
  assert.deepEqual(await runsOf(sessionId), runsBefore, "runs, with their workspace keys and session references, survive the restart");
  assert.ok(runsBefore.every((run) => run.workspaceKey === runsBefore[0]!.workspaceKey), "one workspace identity across the task's runs");
  await resumed.close();
});
