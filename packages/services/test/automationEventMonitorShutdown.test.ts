// specs/automation-triggers.md: graceful shutdown fences dispatch and awaits subscription cleanup.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import type { OrvletAutomation } from "@orvlet/shared";
import { createAutomationEventMonitor } from "../src/session/automationEventMonitor.js";
import type { McpEventsClient } from "../src/session/automationMcpEventsClient.js";
import { createMcpEventManager } from "../src/session/automationMcpEventManager.js";
import type { AutomationWebhookServerOptions } from "../src/session/automationWebhookServer.js";

const automation = {
  automationId: "shutdown-mcp",
  workspacePath: "/work",
  eventTrigger: { kind: "mcp-event", serverUrl: "http://127.0.0.1:9/mcp", event: "issue.created", arguments: {} },
} as OrvletAutomation;
const entries = [{ automation, eventState: {}, running: false }];
const subscription = { id: "subscription-1", refreshBefore: null, cursor: null, truncated: false };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

function fixture(client: McpEventsClient, onFire?: () => Promise<void>) {
  const errors: Array<string | null> = [];
  let endpoint!: AutomationWebhookServerOptions;
  let listenerCloses = 0;
  let fires = 0;
  const monitor = createAutomationEventMonitor({
    github: {
      getPullRequest: async () => assert.fail("unexpected GitHub poll"),
      getChecks: async () => assert.fail("unexpected GitHub poll"),
      getReviews: async () => assert.fail("unexpected GitHub poll"),
    },
    state: {
      setEventState: async () => {},
      setEventError: async (_id, error) => { errors.push(error); },
      isRunning: async () => false,
    },
    onFire: async () => { fires += 1; await onFire?.(); return true; },
    readPollIntervalSeconds: async () => 60,
    readWebhookPort: async () => 12345,
    startWebhookServer: async (options) => {
      endpoint = options;
      return { port: 12345, close: async () => { listenerCloses += 1; } };
    },
    createMcpEventsClient: () => client,
    mailSource: null,
  });
  return { monitor, errors, endpoint: () => endpoint, listenerCloses: () => listenerCloses, fires: () => fires };
}

for (const fails of [false, true]) {
  test(`shutdown awaits one unsubscribe and its error report (${fails ? "failure" : "success"})`, async () => {
    const started = deferred();
    const release = deferred();
    let unsubscribes = 0;
    let clientCloses = 0;
    const current = fixture({
      listEvents: async () => [{ name: "issue.created", delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }],
      close: async () => { clientCloses += 1; },
      subscribe: async () => subscription,
      unsubscribe: async () => {
        unsubscribes += 1;
        started.resolve();
        await release.promise;
        if (fails) throw new Error("controlled unsubscribe failure");
      },
    });
    await current.monitor.sync(entries);
    current.errors.length = 0;
    const shutdown = current.monitor.dispose();
    assert.equal(current.monitor.dispose(), shutdown, "all callers await the same cleanup");
    let settled = false;
    void shutdown.then(() => { settled = true; });
    await started.promise;
    assert.equal(settled, false, "storage may not close while unsubscribe is pending");
    assert.equal(current.listenerCloses(), 1);
    assert.equal(current.endpoint().lookupMcpEvent?.(automation.automationId), null);
    assert.equal(await current.endpoint().fire(automation, { context: "late", summary: "late" }), false);
    assert.equal(current.fires(), 0, "late delivery cannot reach scheduler admission");
    await current.monitor.sync(entries);
    assert.equal(unsubscribes, 1);
    assert.equal(clientCloses, 0, "local resources stay open until unsubscribe settles");
    release.resolve();
    await shutdown;
    assert.deepEqual(current.errors, [fails ? "The MCP event unsubscribe failed: controlled unsubscribe failure" : null]);
    assert.equal(settled, true);
    assert.equal(current.monitor.dispose(), shutdown);
    assert.equal(clientCloses, 1, "terminal cleanup closes the client even when remote unsubscribe failed");
  });
}

test("shutdown cleans up a subscription that was still opening", async () => {
  const started = deferred();
  const release = deferred();
  let unsubscribes = 0;
  const current = fixture({
    listEvents: async () => [{ name: "issue.created", delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }],
    close: async () => {},
    subscribe: async () => { started.resolve(); await release.promise; return subscription; },
    unsubscribe: async () => { unsubscribes += 1; },
  });
  const syncing = current.monitor.sync(entries);
  await started.promise;
  const shutdown = current.monitor.dispose();
  assert.equal(await current.endpoint().fire(automation, { context: "late", summary: "late" }), false);
  assert.equal(unsubscribes, 0);
  release.resolve();
  await Promise.all([syncing, shutdown]);
  assert.equal(unsubscribes, 1, "the late subscribe cannot escape shutdown");
  assert.equal(current.endpoint().lookupMcpEvent?.(automation.automationId), null);
  assert.equal(current.fires(), 0);
});

test("shutdown drains an already admitted dispatch and fences later deliveries", async () => {
  const release = deferred();
  const current = fixture({
    listEvents: async () => [{ name: "issue.created", delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }],
    close: async () => {},
    subscribe: async () => subscription,
    unsubscribe: async () => {},
  }, () => release.promise);
  await current.monitor.sync(entries);
  const admitted = current.endpoint().fire(automation, { context: "admitted", summary: "admitted" });
  assert.equal(current.fires(), 1);
  const shutdown = current.monitor.dispose();
  let settled = false;
  void shutdown.then(() => { settled = true; });
  assert.equal(await current.endpoint().fire(automation, { context: "late", summary: "late" }), false);
  assert.equal(settled, false);
  assert.equal(current.fires(), 1);
  release.resolve();
  assert.equal(await admitted, true);
  await shutdown;
  assert.equal(settled, true);
});

test("scheduler disposal awaits the monitor before closing storage and exiting", async () => {
  const source = await readFile(new URL("../../desktop/src/scheduler/index.ts", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("scheduler.ts", source, ts.ScriptTarget.Latest, true);
  const declaration = parsed.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "dispose");
  assert.ok(declaration);
  const body = ts.transpileModule(declaration.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const release = deferred();
  const calls: string[] = [];
  const dispose = new Function("monitor", "repo", "process", "webhookSecretBridge", `
    let disposePromise = null, disposed = false, pollTimer = null, eventMonitor = monitor;
    const inFlight = new Map();
    ${body}
    return dispose;
  `)(
    { dispose: async () => { calls.push("monitor-start"); await release.promise; calls.push("monitor-finished"); } },
    { close: () => calls.push("storage-close") },
    { exit: () => calls.push("process-exit") },
    { dispose: () => calls.push("secrets-close") },
  ) as () => Promise<void>;
  const first = dispose();
  assert.equal(dispose(), first);
  assert.deepEqual(calls, ["secrets-close", "monitor-start"]);
  release.resolve();
  await first;
  assert.deepEqual(calls, ["secrets-close", "monitor-start", "monitor-finished", "storage-close", "process-exit"]);
});

for (const outcome of ["valid", "invalid", "rejected"] as const) {
  test(`shutdown during renewal discovery cleans the existing live handle (${outcome})`, async () => {
    const started = deferred(), release = deferred();
    let clock = 1000, lists = 0, subscribes = 0, unsubscribes = 0, clientCloses = 0;
    const descriptor = { name: "issue.created", delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } };
    const client: McpEventsClient = {
      listEvents: async () => {
        if (++lists === 2) {
          started.resolve(); await release.promise;
          if (outcome === "rejected") throw new Error("discovery failed during shutdown");
          if (outcome === "invalid") return [];
        }
        return [descriptor];
      },
      subscribe: async () => { subscribes += 1; return subscription; },
      unsubscribe: async () => { unsubscribes += 1; },
      close: async () => { clientCloses += 1; },
    };
    const manager = createMcpEventManager({ now: () => clock, createClient: () => client, setEventState: async () => {}, reportError: async () => {}, log() {} });
    await manager.sync(entries, 12345);
    manager.renew(automation.automationId); clock += 30_000;
    const renewing = manager.sync(entries, 12345); await started.promise;
    const closing = manager.close();
    assert.equal(manager.lookup(automation.automationId), null);
    release.resolve(); await Promise.all([renewing, closing]);
    assert.equal(subscribes, 1, "the interrupted renewal sent no replacement subscribe");
    assert.equal(unsubscribes, 1, "the previous live handle is still cleaned up");
    assert.equal(clientCloses, 1, "the previous SDK client is released exactly once");
  });
}

test("terminal disposal closes a pending failed-cleanup client after its last unsubscribe attempt", async () => {
  let unsubscribes = 0, clientCloses = 0;
  const errors: Array<string | null> = [];
  const client: McpEventsClient = {
    listEvents: async () => [{ name: "issue.created", delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }],
    subscribe: async () => subscription,
    unsubscribe: async () => { unsubscribes += 1; throw new Error("unavailable"); },
    close: async () => { clientCloses += 1; },
  };
  const manager = createMcpEventManager({ now: () => 1000, createClient: () => client, setEventState: async () => {}, reportError: async (_id, error) => { errors.push(error); }, log() {} });
  await manager.sync(entries, 12345);
  await manager.sync([], 12345);
  assert.equal(unsubscribes, 1); assert.equal(clientCloses, 0, "the live manager keeps the failed handle retryable");
  await manager.close();
  assert.equal(unsubscribes, 2); assert.equal(clientCloses, 1, "the terminal attempt releases local resources despite remote failure");
  assert.match(errors.at(-1)!, /unsubscribe failed: unavailable/u);
  await manager.close();
  assert.equal(unsubscribes, 2); assert.equal(clientCloses, 1, "terminally removed handles are not retried again");
});
