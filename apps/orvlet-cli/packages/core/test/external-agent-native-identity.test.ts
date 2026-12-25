// Actual runtime turn + ACP adapter, with capturing native connection and deferred session store.
import assert from "node:assert/strict";
import test from "node:test";
import type { ExternalAgentBindingData, ExternalAgentPort, SessionEntryInfo } from "@orvlet/contracts";
import { AcpExternalAgent } from "../../adapters/src/external-agent/acp-external-agent.ts";
import { AcpAgentConnection } from "../../adapters/src/external-agent/acp-connection.ts";
import { resolveExternalAgentForApp } from "../../bootstrap/src/app/external-agent-binding.ts";
import { executeExternalAgentTurnCommand } from "../src/runtime/methods/external-agent-turn.ts";
import { createExternalAgentSessionReady } from "../src/runtime/methods/external-agent-session-ready.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(t: test.TestContext, save?: (entry: SessionEntryInfo) => Promise<void>) {
  const prompted: string[] = [];
  const saved: SessionEntryInfo[] = [];
  const logged: unknown[][] = [];
  const connection = {
    isAlive: true,
    capabilities: { loadSession: true },
    newSession: async () => "native-session-1",
    loadSession: async () => {},
    prompt: async (input: { sessionId: string }) => {
      prompted.push(input.sessionId);
      return { stopReason: "end_turn" as const };
    },
    close: async () => { connection.isAlive = false; },
  };
  const port = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake agent", useWorktree: false },
    workspacePath: "/tmp/fictional-acp-workspace",
    resolveLaunch: async () => ({ command: "unused", args: [], env: {}, installHint: "unused" }),
    directoryExists: async () => true,
    clientVersion: "test",
    startConnection: (async () => connection) as unknown as typeof AcpAgentConnection.start,
  });
  t.after(() => port.close());
  const runtime = {
    sessionId: "fictional-task",
    rootTraceContext: { traceId: "fictional-trace", sessionId: "fictional-task" },
    branchGeneration: 0,
    turnNumber: 0,
    getPlanEnabled: () => false,
    getMode: () => "build",
    externalAgent: port as ExternalAgentPort,
    externalAgentBindingGeneration: 1,
    externalAgentCommandsPublish: Promise.resolve(),
    sessionPersisted: false,
    activeTurn: undefined as AgentRuntimeInternal["activeTurn"],
    shuttingDown: false,
    workingDirectory: "/tmp/fictional-acp-workspace",
    sessionStore: {
      saveSessionEntry: async (entry: SessionEntryInfo) => {
        saved.push(entry);
        await save?.(entry);
      },
    },
    logger: { warn: (...args: unknown[]) => logged.push(args), error: (...args: unknown[]) => logged.push(args) },
    reserveTurnStart: () => {}, releaseTurnStart: () => {},
    beginActiveTurn: (turnId: string, traceContext: unknown) => {
      runtime.activeTurn = { turnId, traceContext } as AgentRuntimeInternal["activeTurn"];
      return runtime.activeTurn;
    },
    finishActiveTurn: () => { runtime.activeTurn = undefined; },
    ensureSessionPersisted: async () => { runtime.sessionPersisted = true; },
    config: {},
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async () => {},
    persistUserPrompt: async () => {},
    persistAssistantMessage: async () => {}, persistPart: async () => {},
    rebuildProjection: async () => ({}),
  };
  const controller = new AbortController();
  const run = () => executeExternalAgentTurnCommand.call(runtime as unknown as AgentRuntimeInternal,
    port, "fictional request", undefined, { abortSignal: controller.signal }, undefined);
  return { runtime, port, saved, prompted, logged, controller, run };
}

function nativeEntries(entries: SessionEntryInfo[]) {
  return entries.filter((entry) => (entry.data as ExternalAgentBindingData).acpSessionId !== undefined);
}

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  while (current instanceof Error && !chain.includes(current)) { chain.push(current); current = current.cause; }
  return chain;
}

test("the actual runtime/adapter prompt awaits the canonical native ID write", async (t) => {
  const entered = deferred<SessionEntryInfo>();
  const stored = deferred<void>();
  const f = fixture(t, async (entry) => {
    if ((entry.data as ExternalAgentBindingData).acpSessionId) { entered.resolve(entry); await stored.promise; }
  });
  const running = f.run();
  const entry = await entered.promise;
  assert.equal(entry.id, "fictional-task:external_agent");
  assert.equal(entry.sessionID, "fictional-task");
  assert.equal((entry.data as ExternalAgentBindingData).acpSessionId, "native-session-1");
  assert.deepEqual(f.prompted, []);
  stored.resolve();
  await running;
  assert.deepEqual(f.prompted, ["native-session-1"]);
});

test("a rejected canonical native ID save stops the prompt without a settlement retry", async (t) => {
  const cause = new Error("fictional private store diagnostic");
  const f = fixture(t, async (entry) => { if ((entry.data as ExternalAgentBindingData).acpSessionId) throw cause; });
  await assert.rejects(f.run(), (error: unknown) => causeChain(error).includes(cause));
  assert.deepEqual(f.prompted, []);
  assert.equal(nativeEntries(f.saved).length, 1, "the rejected strict save was not retried");
  assert.equal(JSON.stringify(f.logged).includes(cause.message), false, "private persistence causes are not logged");
});

test("missing native binding storage refuses the actual prompt", async (t) => {
  const f = fixture(t);
  f.runtime.sessionStore = {} as typeof f.runtime.sessionStore;
  await assert.rejects(f.run(), (error: unknown) =>
    causeChain(error).some((cause) => cause instanceof Error && /identity cannot be saved/u.test(cause.message)));
  assert.deepEqual(f.prompted, []);
});

test("the actual resume lookup returns the native ID saved by the runtime before prompting", async (t) => {
  const f = fixture(t);
  await f.run();
  const restored = await resolveExternalAgentForApp({
    resume: true,
    sessionId: f.runtime.sessionId as never,
    sessionStore: { sessionEntries: async (query: { sessionID: string; type?: string }) => {
      assert.deepEqual(query, { sessionID: "fictional-task", type: "external_agent" });
      return f.saved.filter((entry) => entry.type === query.type);
    } } as never,
    workspacePath: "/tmp/fictional-acp-workspace",
    env: { PATH: "", HOME: "/tmp/fictional-acp-home" },
    clientVersion: "test",
  });
  assert.ok(restored);
  t.after(() => restored.close());
  assert.equal(restored.binding().acpSessionId, "native-session-1");
  assert.equal(restored.binding().cwd, "/tmp/fictional-acp-workspace");
});

for (const change of ["cancel", "port", "turn", "session", "store", "branch", "shutdown"] as const) {
  test(`${change} during the native ID write refuses the actual prompt`, async (t) => {
    const entered = deferred<void>();
    const stored = deferred<void>();
    const f = fixture(t, async (entry) => {
      if ((entry.data as ExternalAgentBindingData).acpSessionId) { entered.resolve(); await stored.promise; }
    });
    const running = f.run();
    await entered.promise;
    if (change === "cancel") f.controller.abort();
    if (change === "port") f.runtime.externalAgent = { ...f.port } as ExternalAgentPort;
    if (change === "turn") f.runtime.activeTurn = { turnId: "replacement" } as AgentRuntimeInternal["activeTurn"];
    if (change === "session") f.runtime.sessionId = "replacement-task";
    if (change === "store") f.runtime.sessionStore = { saveSessionEntry: async () => assert.fail("replacement store untouched") };
    if (change === "branch") f.runtime.branchGeneration += 1;
    if (change === "shutdown") f.runtime.shuttingDown = true;
    stored.resolve();
    await assert.rejects(running);
    assert.deepEqual(f.prompted, []);
    assert.equal(nativeEntries(f.saved).length, 1, "no settlement retry after stale ready save");
  });
}

test("stale ownership before readiness cannot write a native identity", async (t) => {
  const f = fixture(t);
  f.runtime.sessionPersisted = true;
  const active = { turnId: "old-turn" } as NonNullable<AgentRuntimeInternal["activeTurn"]>;
  f.runtime.activeTurn = active;
  const ready = createExternalAgentSessionReady(f.runtime as unknown as AgentRuntimeInternal, f.port,
    active, "/tmp/fictional-acp-workspace", f.controller.signal);
  f.runtime.branchGeneration += 1;
  await assert.rejects(ready({ ...f.port.binding(), acpSessionId: "native-session-1", cwd: "/tmp/fictional-acp-workspace" }), /owner changed/u);
  assert.equal(f.saved.length, 0);
});

test("invalid or mismatched native identity is refused before a canonical write", async (t) => {
  const f = fixture(t);
  f.runtime.sessionPersisted = true;
  const active = { turnId: "active-turn" } as NonNullable<AgentRuntimeInternal["activeTurn"]>;
  f.runtime.activeTurn = active;
  const ready = createExternalAgentSessionReady(f.runtime as unknown as AgentRuntimeInternal, f.port,
    active, "/tmp/fictional-acp-workspace", f.controller.signal);
  for (const binding of [
    { ...f.port.binding(), acpSessionId: "" },
    { ...f.port.binding(), acpSessionId: "native-session-1", agentId: "another-agent" },
    { ...f.port.binding(), acpSessionId: "native-session-1", cwd: "/tmp/another-fictional-workspace" },
  ]) await assert.rejects(ready(binding), /invalid session binding/u);
  assert.equal(f.saved.length, 0);
});
