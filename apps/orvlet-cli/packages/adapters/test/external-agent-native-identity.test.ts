// Source-only ACP boundary tests: capturing connection, no external CLI or process execution.
import assert from "node:assert/strict";
import test from "node:test";
import type { ExternalAgentBindingData, ExternalAgentTurnHandlers } from "@orvlet/contracts";
import { AcpExternalAgent } from "../src/external-agent/acp-external-agent.ts";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class CapturingConnection {
  isAlive = true;
  capabilities = { loadSession: true };
  created = 0;
  loaded: string[] = [];
  prompted: string[] = [];
  open = async () => "native-first";
  load = async () => {};
  async newSession() { this.created += 1; return this.open(); }
  async loadSession(sessionId: string) { this.loaded.push(sessionId); await this.load(); }
  async prompt(input: { sessionId: string }) {
    this.prompted.push(input.sessionId);
    return { stopReason: "end_turn" as const };
  }
  async close() { this.isAlive = false; }
}

const handlers: ExternalAgentTurnHandlers = {
  onUpdate: () => {}, onNotice: () => {}, requestPermission: async () => "reject",
};

function agent(t: test.TestContext, connections: CapturingConnection[], binding?: ExternalAgentBindingData) {
  const port = new AcpExternalAgent({
    binding: binding ?? { version: 1, agentId: "fake", title: "Fake agent", useWorktree: false },
    workspacePath: "/tmp/fictional-acp-workspace",
    resolveLaunch: async () => ({ command: "unused", args: [], env: {}, installHint: "unused" }),
    directoryExists: async () => true,
    clientVersion: "test",
    startConnection: (async () => {
      const connection = connections.shift();
      assert.ok(connection, "the test supplied the next connection");
      return connection;
    }) as unknown as typeof AcpAgentConnection.start,
  });
  t.after(() => port.close());
  return port;
}

function turn(port: AcpExternalAgent, signal: AbortSignal, onSessionReady?: (binding: ExternalAgentBindingData) => Promise<void>) {
  return port.runTurn({
    cwd: "/tmp/fictional-acp-workspace", prompt: [{ type: "text", text: "fictional prompt" }],
    signal, handlers, ...(onSessionReady ? { onSessionReady } : {}),
  });
}

test("the first native prompt waits for the caller's durable binding save", async (t) => {
  const connection = new CapturingConnection();
  const port = agent(t, [connection]);
  const saving = deferred<ExternalAgentBindingData>();
  const saved = deferred<void>();
  const running = turn(port, new AbortController().signal, async (binding) => {
    saving.resolve(binding);
    await saved.promise;
  });
  const binding = await saving.promise;
  assert.equal(binding.acpSessionId, "native-first");
  assert.equal(binding.cwd, "/tmp/fictional-acp-workspace");
  assert.deepEqual(connection.prompted, []);
  saved.resolve();
  assert.deepEqual(await running, { stopReason: "end_turn" });
  assert.deepEqual(connection.prompted, ["native-first"]);
});

test("a rejected binding save prevents the prompt and keeps its original cause", async (t) => {
  const connection = new CapturingConnection();
  const port = agent(t, [connection]);
  const cause = new Error("fictional store write rejected");
  await assert.rejects(turn(port, new AbortController().signal, async () => { throw cause; }),
    (error: unknown) => error instanceof Error && error.cause === cause);
  assert.deepEqual(connection.prompted, []);
  assert.equal(connection.created, 1);
});

test("Stop while the ready save is pending prevents the prompt when the write settles", async (t) => {
  const connection = new CapturingConnection();
  const port = agent(t, [connection]);
  const entered = deferred<void>();
  const saved = deferred<void>();
  const controller = new AbortController();
  const running = turn(port, controller.signal, async () => { entered.resolve(); await saved.promise; });
  await entered.promise;
  controller.abort();
  saved.resolve();
  assert.deepEqual(await running, { stopReason: "cancelled" });
  assert.deepEqual(connection.prompted, []);
});

for (const reason of ["port closed", "connection died"] as const) {
  test(`${reason} while the ready save is pending prevents the prompt`, async (t) => {
    const connection = new CapturingConnection();
    const port = agent(t, [connection]);
    const entered = deferred<void>();
    const saved = deferred<void>();
    const running = turn(port, new AbortController().signal, async () => { entered.resolve(); await saved.promise; });
    await entered.promise;
    if (reason === "port closed") await port.close();
    else connection.isAlive = false;
    saved.resolve();
    await assert.rejects(running, /no longer owns this session/u);
    assert.deepEqual(connection.prompted, []);
  });
}

test("a late session/new response after Stop cannot replace a newer connection's identity", async (t) => {
  const old = new CapturingConnection();
  const fresh = new CapturingConnection();
  const waiting = deferred<string>();
  const entered = deferred<void>();
  old.open = async () => { entered.resolve(); return waiting.promise; };
  fresh.open = async () => "native-fresh";
  const port = agent(t, [old, fresh]);
  const controller = new AbortController();
  let callbacks = 0;
  const running = turn(port, controller.signal, async () => { callbacks += 1; });
  await entered.promise;
  controller.abort();
  assert.deepEqual(await running, { stopReason: "cancelled" });
  assert.equal(port.binding().acpSessionId, undefined);
  await turn(port, new AbortController().signal, async () => { callbacks += 1; });
  waiting.resolve("native-stale");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(port.binding().acpSessionId, "native-fresh");
  assert.deepEqual(old.prompted, []);
  assert.deepEqual(fresh.prompted, ["native-fresh"]);
  assert.equal(callbacks, 1);
});

test("a late session/load after Stop does not fall back to a new native session", async (t) => {
  const connection = new CapturingConnection();
  const entered = deferred<void>();
  const waiting = deferred<void>();
  connection.load = async () => { entered.resolve(); await waiting.promise; };
  const port = agent(t, [connection], {
    version: 1, agentId: "fake", title: "Fake agent", useWorktree: false,
    acpSessionId: "native-stored", cwd: "/tmp/fictional-acp-workspace",
  });
  const controller = new AbortController();
  const running = turn(port, controller.signal, async () => assert.fail("no ready callback after Stop"));
  await entered.promise;
  controller.abort();
  assert.deepEqual(await running, { stopReason: "cancelled" });
  waiting.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(port.binding().acpSessionId, "native-stored");
  assert.equal(connection.created, 0);
  assert.deepEqual(connection.prompted, []);
});

test("a fresh adapter reconstructed from the saved binding loads the same native ID", async (t) => {
  const first = new CapturingConnection();
  const initial = agent(t, [first]);
  let saved: ExternalAgentBindingData | undefined;
  await turn(initial, new AbortController().signal, async (binding) => { saved = binding; });
  await initial.close();
  assert.ok(saved);
  const second = new CapturingConnection();
  const resumed = agent(t, [second], saved);
  await resumed.prepareWorkingDirectory(new AbortController().signal);
  await turn(resumed, new AbortController().signal, async (binding) => assert.equal(binding.acpSessionId, saved?.acpSessionId));
  assert.deepEqual(second.loaded, ["native-first"]);
  assert.equal(second.created, 0);
  assert.deepEqual(second.prompted, ["native-first"]);
});

test("load fallback publishes the replacement ID before prompting", async (t) => {
  const connection = new CapturingConnection();
  connection.load = async () => { throw new Error("fictional missing native session"); };
  const port = agent(t, [connection], {
    version: 1, agentId: "fake", title: "Fake agent", useWorktree: false,
    acpSessionId: "native-old", cwd: "/tmp/fictional-acp-workspace",
  });
  await turn(port, new AbortController().signal, async (binding) => {
    assert.equal(binding.acpSessionId, "native-first");
    assert.deepEqual(connection.prompted, []);
  });
  assert.deepEqual(connection.loaded, ["native-old"]);
  assert.equal(connection.created, 1);
});

test("standalone callers without the callback retain their existing prompt behavior", async (t) => {
  const connection = new CapturingConnection();
  const port = agent(t, [connection]);
  await turn(port, new AbortController().signal);
  assert.deepEqual(connection.prompted, ["native-first"]);
});
