// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-app.test.ts
// specs/external-agents.md: the real Orvlet runtime carries out a task through a fake ACP agent over
// stdio (a Node script): streamed timeline events and persisted parts, approvals through the broker
// with Allow once / Deny only, stop, a crash, resume with session/load, and no agent left behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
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
  type SessionId,
} from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

const FAKE_AGENT = fileURLToPath(
  new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url),
);

let home: AcpHome;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let agentLog: string;
const permissionRequests: PermissionBrokerRequest[] = [];
let nextAnswer: PermissionBrokerResult["decision"] = "allow";

before(async () => {
  home = await createAcpHome(1);
  agentLog = join(home.home, "agent.log");
  process.env.FAKE_ACP_LOG = agentLog;
  await writeFile(
    join(home.home, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        { id: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], env: ["FAKE_ACP_LOG"] },
        { id: "missing", title: "Missing Agent", command: "/nonexistent/fake-agent", args: [] },
      ],
    }),
  );
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await home.cleanup();
});

async function createApp(options: { sessionId?: SessionId; agentId?: string } = {}): Promise<OrvletApp> {
  return createOrvletApp({
    env: { ...home.env, FAKE_ACP_LOG: agentLog },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: {
      async requestPermission(request) {
        permissionRequests.push(request);
        return { decision: nextAnswer, reason: nextAnswer === "allow" ? "Approved once" : "Denied" };
      },
    },
    ...(options.sessionId ? { sessionId: options.sessionId, resume: true } : {}),
    ...(options.agentId ? { externalAgent: { agentId: options.agentId, useWorktree: false } } : {}),
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
}

function record(app: OrvletApp): SessionEvent[] {
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => void events.push(event) });
  return events;
}

function payloads(events: SessionEvent[], type: string): Record<string, any>[] {
  return events.filter((event) => event.type === type).map((event) => event.payload as Record<string, any>);
}

function agentProcesses(): number {
  return execFileSync("ps", ["-axo", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter((line) => line.startsWith(process.execPath) && line.includes(FAKE_AGENT)).length;
}

let sessionId: SessionId;

test("an external task streams text, reasoning, tools, plan and usage into the timeline and the store", { timeout: 60_000 }, async () => {
  const app = await createApp({ agentId: "fake" });
  sessionId = app.sessionId;
  assert.equal(app.externalAgent?.title, "Fake Agent");
  const events = record(app);
  const result = await app.submitPrompt({ text: "hello" });
  assert.equal(result.response, "Hello world.");

  const streamed = payloads(events, SessionEventType.ModelStreaming);
  assert.equal(streamed.filter((p) => p.kind === "text_delta").map((p) => p.delta).join(""), "Hello world.");
  assert.equal(streamed.filter((p) => p.kind === "reasoning_delta").map((p) => p.delta).join(""), "Thinking hard.");
  const scheduled = payloads(events, SessionEventType.ToolCallScheduled);
  assert.deepEqual(scheduled.map((p) => p.toolName), ["TodoWrite", "Write", "Bash"]);
  assert.deepEqual(scheduled[2]?.input, { command: "ls", description: "Run ls" });
  const results = payloads(events, SessionEventType.ToolCallResult);
  const written = results.find((p) => String(p.toolCallId).endsWith("_t1"));
  assert.equal(written?.result.success, true);
  assert.equal(written?.result.display.kind, "file_diff");
  assert.equal(written?.result.display.additions, 1);
  const complete = payloads(events, SessionEventType.ModelComplete)[0];
  assert.equal(complete?.contextWindow, 200000);
  assert.equal(complete?.usage.totalTokens, 1200);
  assert.equal(payloads(events, SessionEventType.TurnComplete)[0]?.resultType, "success");
  assert.equal(permissionRequests.length, 0, "nothing asked, nothing approved");

  const messages = await store.messages({ sessionID: sessionId });
  const parts = messages.flatMap((message) => message.parts);
  assert.ok(parts.some((part) => part.type === "text" && part.text === "Hello world."));
  assert.ok(parts.some((part) => part.type === "reasoning" && part.text === "Thinking hard."));
  const writePart = parts.find((part) => part.type === "tool" && part.tool === "Write");
  assert.equal(writePart?.type === "tool" && writePart.state.status, "completed");
  assert.equal(
    writePart?.type === "tool" && writePart.state.status === "completed" && (writePart.state.metadata.display as { kind: string }).kind,
    "file_diff",
  );
  const entries = await store.sessionEntries!({ sessionID: sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE });
  assert.equal((entries.at(-1)!.data as { acpSessionId?: string }).acpSessionId, "fake-session-1");
  await app.close();
});

test("approvals go through the broker with agent-allow-always when the agent offers allow_always and reach the agent", { timeout: 60_000 }, async () => {
  const app = await createApp({ agentId: "fake" });
  try {
    const events = record(app);
    nextAnswer = "allow";
    const allowed = await app.submitPrompt({ text: "permission" });
    assert.match(allowed.response, /verdict yes-once/u);
    const request = permissionRequests.at(-1)!;
    assert.equal(request.optionsPolicy, "agent-allow-always");
    assert.equal(request.toolName, "Edit");
    const requested = payloads(events, SessionEventType.PermissionRequested).at(-1);
    assert.equal(requested?.optionsPolicy, "agent-allow-always");
    assert.equal(requested?.fullAccessSupported, undefined, "Full access is never offered");
    assert.equal(requested?.feedbackSupported, false, "written feedback would never reach the agent");
    assert.equal(payloads(events, SessionEventType.PermissionResolved).at(-1)?.decision, "allow");

    nextAnswer = "deny";
    const denied = await app.submitPrompt({ text: "permission" });
    assert.match(denied.response, /verdict no$/u);
    assert.equal(payloads(events, SessionEventType.PermissionResolved).at(-1)?.decision, "deny");
    const failed = payloads(events, SessionEventType.ToolCallResult).at(-1);
    assert.equal(failed?.result.success, false);
  } finally {
    await app.close();
  }
});

test("stop cancels the agent's prompt and ends the turn as cancelled", { timeout: 60_000 }, async () => {
  const app = await createApp({ agentId: "fake" });
  const events = record(app);
  const controller = new AbortController();
  const turn = app.submitPrompt({ text: "hang" }, { abortSignal: controller.signal });
  const deadline = Date.now() + 10_000;
  while (!payloads(events, SessionEventType.ToolCallScheduled).length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  controller.abort();
  await assert.rejects(turn);
  assert.equal(payloads(events, SessionEventType.TurnComplete).at(-1)?.resultType, "cancelled");
  const cancelledTool = payloads(events, SessionEventType.ToolCallError).at(-1);
  assert.equal(cancelledTool?.error.code, "TOOL_CANCELLED");
  const log = await readFile(agentLog, "utf8");
  assert.match(log, /"method":"session\/cancel"/u);
  await app.close();
});

test("a crash ends the turn with a clear error naming the agent", { timeout: 60_000 }, async () => {
  const app = await createApp({ agentId: "fake" });
  const events = record(app);
  await assert.rejects(app.submitPrompt({ text: "crash" }));
  const error = payloads(events, SessionEventType.TurnError).at(-1);
  assert.match(JSON.stringify(error), /Fake Agent stopped unexpectedly \(exit code 3\)/u);
  await app.close();
});

test("a resumed task restores its agent and loads the ACP session", { timeout: 60_000 }, async () => {
  const app = await createApp({ sessionId });
  assert.equal(app.externalAgent?.binding().acpSessionId, "fake-session-1");
  await writeFile(agentLog, "");
  const result = await app.submitPrompt({ text: "hello again" });
  assert.equal(result.response, "Hello world.");
  const log = await readFile(agentLog, "utf8");
  assert.match(log, /"method":"session\/load".*"sessionId":"fake-session-1"/u);
  assert.doesNotMatch(log, /"method":"session\/new"/u);
  await app.close();
});

test("an agent that is not installed is refused before a session exists", { timeout: 60_000 }, async () => {
  await assert.rejects(createApp({ agentId: "missing" }), /Missing Agent is not installed on this computer/u);
  await assert.rejects(createApp({ agentId: "nope" }), /There is no agent named nope/u);
});

test("a private !! command is refused locally and never reaches the external agent", { timeout: 60_000 }, async () => {
  const app = await createApp({ agentId: "fake" });
  const before = await readFile(agentLog, "utf8").catch(() => "");
  const result = await app.submitPrompt({ text: "!!printf PRIVATE-EXTERNAL" });
  assert.equal(
    result.response,
    "Private shell commands (!!) are not available in a task run by an external agent. Nothing was sent.",
  );
  const after = await readFile(agentLog, "utf8").catch(() => "");
  assert.doesNotMatch(after.slice(before.length), /PRIVATE-EXTERNAL/u, "the agent never saw it");
  const session = await store.getSession(app.sessionId);
  assert.doesNotMatch(String(session?.title ?? ""), /PRIVATE-EXTERNAL/u);
  await app.close();
});

test("the agent's session notices are shown in the timeline", { timeout: 60_000 }, async () => {
  const app = await createApp({ agentId: "fake" });
  const sessionId = app.sessionId;
  const result = await app.submitPrompt({ text: "notice" });
  assert.match(result.response, /noticed$/u);
  const parts = (await store.messages({ sessionID: sessionId })).flatMap((message) => message.parts);
  const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  assert.match(text, /_Fake Agent notice: Session title: Renamed by the agent_/u);
  assert.match(text, /_Fake Agent warning: The agent reached 80% of its context\._/u);
  assert.match(text, /_Fake Agent notice: Agent mode: plan_/u);
  assert.match(text, /_Fake Agent error: The agent could not read a file\._/u);
  await app.close();
});

test("the task menu's compaction asks the running agent and records its answer", { timeout: 60_000 }, async () => {
  const app = await createApp({ agentId: "fake" });
  await app.submitPrompt({ text: "hello" });
  const events = record(app);
  await app.compactExternalAgent!();
  const notice = payloads(events, SessionEventType.ContextReloaded).at(-1);
  assert.equal(notice?.summary, "Fake Agent compacted its context: Earlier turns were summarized.");
  const log = (await readFile(agentLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(log.at(-1)?.method, "session/compact");
  assert.equal(log.at(-1)?.params.sessionId, "fake-session-1");
  await app.close();
});

test("closing the tasks leaves no agent process behind", { timeout: 30_000 }, async () => {
  const deadline = Date.now() + 10_000;
  while (agentProcesses() > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(agentProcesses(), 0);
});
