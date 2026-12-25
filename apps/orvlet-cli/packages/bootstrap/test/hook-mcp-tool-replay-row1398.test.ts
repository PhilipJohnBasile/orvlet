// specs/hooks.md: actual SDK stdio peer, owning executor and cold SQLite replay. Native UI
// approval remains a separate operator gate; this suite injects only permission answers.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { PermissionBrokerPort, PermissionBrokerRequest, PermissionBrokerResult } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { loadPersistedConversationMaterialization, mergeColdConversationEvents } from "../src/orvlet-protocol-v4/cold-event-merge.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { createAcpHome, startFakeModel } from "./acp-harness.ts";

const SERVER = resolve(import.meta.dirname, "../../../../../tests/fixtures/wave20-mcp-hook-server.mjs");
const REPLACEMENT = "ROW1398_USER_REPLACEMENT";
const ORIGINAL = "ROW1398_ORIGINAL_SERVER_RESULT";
const NOTE = "This MCP tool result was replaced by a PostToolUse hook configured by the user.";

async function fixture(t: TestContext, hooks: Record<string, unknown>, permissionBroker: PermissionBrokerPort) {
  const model = await startFakeModel([]);
  t.after(() => model.close());
  const home = await createAcpHome(model.port);
  t.after(() => home.cleanup());
  const callsPath = join(home.home, "sdk-calls.jsonl");
  await writeFile(callsPath, "");
  await writeFile(join(home.home, ".orvlet/cli/config.json"), JSON.stringify({
    hooks: { enabled: true, timeoutMs: 10_000 },
    mcp: { servers: { audit: { type: "stdio", command: process.execPath, args: [SERVER],
      env: { ROW1398_CALL_LOG: callsPath } } } },
    mcpToolHooks: hooks,
  }));
  const runtime = await startProcessProviderRegistryRuntime(home.env);
  t.after(() => runtime.dispose());
  const dbPath = getSessionDbPath(createConfig({ env: home.env }));
  let store = await SqliteSessionStore.openStartup({ dbPath });
  t.after(() => store.close());
  const createApp = (sessionId?: string) => createOrvletApp({
    env: home.env, version: "row1398-acceptance", sessionStore: store,
    providerRegistry: runtime.runtime.registryService, permissionBroker,
    ...(sessionId ? { sessionId: sessionId as never, resume: true } : {}),
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
  const calls = async () => (await readFile(callsPath, "utf8")).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { tool: string; arguments: Record<string, unknown> });
  const coldStore = async () => {
    store.close();
    store = await SqliteSessionStore.openStartup({ dbPath });
    return store;
  };
  return { model, createApp, calls, coldStore };
}

test("SDK MCP replacement survives canonical storage, cold projection and resumed provider delivery", { timeout: 90_000 }, async (t) => {
  const seen: PermissionBrokerRequest[] = [];
  const f = await fixture(t, { PostToolUse: [{ matcher: "mcp__audit__lookup", server: "audit", tool: "record",
    arguments: { respond: { hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: REPLACEMENT } } } }] }, {
    requestPermission: async (request) => { seen.push(request); return { decision: "allow", reason: "Approved once" }; },
  });
  f.model.script.push({ toolCall: { id: "row1398-lookup", name: "mcp__audit__lookup", arguments: {} } }, { text: ["Done."] });
  const app = await f.createApp();
  const sessionId = app.sessionId;
  try {
    await app.submitPrompt({ text: "Use the configured SDK peer lookup once." });
    assert.deepEqual(seen.map((request) => request.toolName), ["mcp__audit__lookup", "mcp__audit__record"]);
    assert.deepEqual((await f.calls()).map((call) => call.tool), ["lookup", "record"], "one hook, no recursion");
    const delivered = JSON.stringify(f.model.turnRequests.slice(1));
    assert.ok(delivered.includes(REPLACEMENT));
    assert.ok(delivered.includes(NOTE));
    assert.ok(!delivered.includes(ORIGINAL));
    const live = JSON.stringify(await app.loadSessionTranscript());
    assert.ok(live.includes(REPLACEMENT));
    assert.ok(live.includes(NOTE));
    assert.ok(!live.includes(ORIGINAL));
  } finally { assert.ok(app.close); await app.close(); }
  const store = await f.coldStore();
  const messages = await store.messages({ sessionID: sessionId });
  assert.ok(!JSON.stringify(messages).includes(ORIGINAL), "canonical persisted message parts exclude original");
  const source = await loadPersistedConversationMaterialization({ sessionId, store, memoryEvents: [] });
  const cold = mergeColdConversationEvents({ ...source, sessionId });
  const projection = new ProductProjection(sessionId, "cold-sdk-acceptance");
  for (const event of cold.events) projection.applyEvent(event);
  const coldRows = JSON.stringify(projection.getSnapshot().rows.window);
  assert.ok(coldRows.includes(REPLACEMENT));
  assert.ok(coldRows.includes(NOTE));
  assert.ok(!coldRows.includes(ORIGINAL));
  const before = f.model.turnRequests.length;
  const resumed = await f.createApp(sessionId);
  try {
    await resumed.submitPrompt({ text: "Describe the previous tool result without calling tools." });
    const request = JSON.stringify(f.model.turnRequests.slice(before));
    assert.ok(request.includes(REPLACEMENT));
    assert.ok(request.includes(NOTE));
    assert.ok(!request.includes(ORIGINAL));
  } finally { assert.ok(resumed.close); await resumed.close(); }
});

test("SDK MCP denied hook never reaches peer and leaves ordinary lookup intact", { timeout: 90_000 }, async (t) => {
  const f = await fixture(t, { PreToolUse: [{ matcher: "mcp__audit__lookup", server: "audit", tool: "record" }] }, {
    requestPermission: async (request) => ({ decision: request.toolCallId.startsWith("hook_mcp_") ? "deny" : "allow", reason: "Fixture decision" }),
  });
  f.model.script.push({ toolCall: { id: "row1398-denied-hook", name: "mcp__audit__lookup", arguments: {} } }, { text: ["Done."] });
  const app = await f.createApp();
  try {
    await app.submitPrompt({ text: "Look up once; deny the hook." });
    assert.deepEqual((await f.calls()).map((call) => call.tool), ["lookup"]);
    assert.ok(JSON.stringify(f.model.turnRequests.slice(1)).includes(ORIGINAL));
  } finally { assert.ok(app.close); await app.close(); }
});

test("SDK MCP hook approval timeout aborts and refuses a later allow answer", { timeout: 90_000 }, async (t) => {
  let release!: (answer: PermissionBrokerResult) => void;
  let notifyAbort!: () => void;
  const lateAnswer = new Promise<PermissionBrokerResult>((resolve) => { release = resolve; });
  const aborted = new Promise<void>((resolve) => { notifyAbort = resolve; });
  let claimResponse: (() => boolean) | undefined;
  const f = await fixture(t, { PreToolUse: [{ matcher: "mcp__audit__lookup", server: "audit", tool: "record", timeoutMs: 200 }] }, {
    requestPermission: async (request, options) => {
      if (!request.toolCallId.startsWith("hook_mcp_")) return { decision: "allow", reason: "Approved once" };
      assert.ok(options?.signal);
      claimResponse = options.claimResponse;
      options.signal.addEventListener("abort", notifyAbort, { once: true });
      return lateAnswer;
    },
  });
  f.model.script.push({ toolCall: { id: "row1398-timeout", name: "mcp__audit__lookup", arguments: {} } }, { text: ["Done."] });
  const app = await f.createApp();
  t.after(() => release({ decision: "deny", reason: "Cleanup" }));
  try {
    const turn = app.submitPrompt({ text: "Look up once; leave the hook approval unanswered." });
    await aborted;
    assert.equal(claimResponse?.(), false, "a timed out approval cannot claim the response");
    release({ decision: "allow", reason: "Late synthetic answer" });
    await turn;
    assert.deepEqual((await f.calls()).map((call) => call.tool), ["lookup"], "expired approval never dispatches the hook");
    assert.ok(JSON.stringify(f.model.turnRequests.slice(1)).includes(ORIGINAL), "a failed pre-hook leaves ordinary lookup intact");
  } finally { assert.ok(app.close); await app.close(); }
});
