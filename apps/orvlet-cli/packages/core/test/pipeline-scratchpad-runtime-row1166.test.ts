import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySessionEventStore, type SessionId, type SessionStorePort, type SessionInfo, type SessionEntryInfo } from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

function fixture() {
  const sessions = new Map<string, SessionInfo>();
  const entries = new Map<string, SessionEntryInfo[]>();
  const store = {
    getSession: async (id: SessionId) => sessions.get(String(id)),
    sessionEntries: async ({ sessionID }: { sessionID: SessionId }) => structuredClone(entries.get(String(sessionID)) ?? []),
    saveSessionEntry: async (entry: SessionEntryInfo) => { const list = entries.get(String(entry.sessionID)) ?? []; list.push(structuredClone(entry)); entries.set(String(entry.sessionID), list); },
  } as unknown as SessionStorePort;
  const runtimes: AgentRuntime[] = [];
  function runtime(id: string, options: Record<string, unknown> = {}) {
    const config = { mcp: { enabled: false }, promptProfile: "full", ...options };
    sessions.set(id, { id, parentID: options.parentSessionId, taskType: options.taskType ?? "interactive" } as SessionInfo);
    const instance = new AgentRuntime(id as SessionId, config as never, { eventStore: new InMemorySessionEventStore(), sessionStore: store, modelFactory: () => { throw new Error("No model inference in this source test"); } });
    runtimes.push(instance);
    return instance as unknown as AgentRuntimeInternal;
  }
  async function invoke(runtime: AgentRuntimeInternal, name: string, input: Record<string, unknown>, abortSignal?: AbortSignal) {
    const entry = runtime.registry.get(name);
    assert.ok(entry, `${name} must be registered through the runtime constructor`);
    return await entry.handler(input, { abortSignal } as ToolExecutionContext) as { status: string; text: string };
  }
  return { runtime, invoke, entries, sessions, store, close: () => runtimes.forEach((r) => r.beginShutdown()) };
}

test("normal runtime registration routes main, subagent and nested workflow tools to one owned store", async (t) => {
  const f = fixture(); t.after(f.close);
  const root = f.runtime("root");
  const sub = f.runtime("sub", { parentSessionId: "root", taskType: "subagent_child" });
  const workflow = f.runtime("workflow", { parentSessionId: "sub", taskType: "nested_workflow_child" });
  assert.equal((await f.invoke(sub, "ScratchpadWrite", { action: "set", key: "finding", value: "reviewed" })).status, "success");
  const read = await f.invoke(workflow, "ScratchpadRead", { action: "get", key: "finding" });
  assert.match(read.text, /reviewed/u); assert.match(read.text, /subagent_child:sub/u);
  assert.match((await f.invoke(root, "ScratchpadRead", { action: "list" })).text, /finding/u);
  assert.deepEqual([...f.entries.keys()], ["root"]);
  const checkpoint = await f.invoke(root, "ScratchpadRead", { action: "checkpoint" });
  const reference = JSON.parse(checkpoint.text.split("Checkpoint reference (JSON): ")[1]!);
  await f.invoke(workflow, "ScratchpadWrite", { action: "set", key: "finding", value: "changed" });
  assert.equal((await f.invoke(sub, "ScratchpadWrite", { action: "restore_checkpoint", checkpoint: reference })).status, "failed");
  assert.equal((await f.invoke(root, "ScratchpadWrite", { action: "restore_checkpoint", checkpoint: reference })).status, "success");
  assert.match((await f.invoke(sub, "ScratchpadRead", { action: "get", key: "finding" })).text, /reviewed/u);
});

test("stale branches, changed parent identity, replaced owners and shutdown refuse access", async (t) => {
  const f = fixture(); t.after(f.close);
  const root = f.runtime("root");
  const sub = f.runtime("sub", { parentSessionId: "root", taskType: "subagent_child" });
  root.branchGeneration += 1;
  assert.equal((await f.invoke(sub, "ScratchpadWrite", { action: "set", key: "stale", value: "refuse" })).status, "failed");
  const nested = f.runtime("nested", { parentSessionId: "sub", taskType: "nested_workflow_child" });
  assert.equal(nested.registry.has("ScratchpadWrite"), false);
  const current = f.runtime("current", { parentSessionId: "root", taskType: "workflow_child" });
  f.sessions.get("current")!.parentID = "foreign" as SessionId;
  assert.equal((await f.invoke(current, "ScratchpadRead", { action: "list" })).status, "failed");
  f.runtime("root");
  assert.equal((await f.invoke(root, "ScratchpadWrite", { action: "set", key: "old", value: "refuse" })).status, "failed");
  current.shuttingDown = true;
  assert.equal((await f.invoke(current, "ScratchpadRead", { action: "list" })).status, "failed");
  assert.equal(f.entries.size, 0);
});

test("tool allowlists, read-only profiles, explore toolsets and ephemeral tasks retain their restrictions", async (t) => {
  const f = fixture(); t.after(f.close);
  const root = f.runtime("root", { toolAllowlist: ["ScratchpadRead", "ScratchpadWrite"] });
  const explore = f.runtime("explore", { parentSessionId: "root", taskType: "subagent_child", toolset: "explore" });
  assert.equal(explore.registry.has("ScratchpadWrite"), false);
  const readOnly = f.runtime("readonly", { parentSessionId: "root", taskType: "workflow_child", agentProfile: { readOnly: true } });
  assert.equal((await f.invoke(readOnly, "ScratchpadWrite", { action: "set", key: "bad", value: "refuse" })).status, "failed");
  root.config.toolDisallowlist = ["ScratchpadWrite"];
  const denied = f.runtime("denied", { parentSessionId: "root", taskType: "workflow_child" });
  assert.equal((await f.invoke(denied, "ScratchpadWrite", { action: "set", key: "bad", value: "refuse" })).status, "failed");
  assert.equal(f.runtime("ephemeral", { ephemeral: true }).registry.has("ScratchpadRead"), false);
  assert.equal(f.runtime("orphan", { parentSessionId: "missing", taskType: "subagent_child" }).registry.has("ScratchpadRead"), false);
  assert.equal(f.entries.size, 0);
});


test("a reparented or replaced intermediate ancestor cannot grant a nested actor access", async (t) => {
  const f = fixture(); t.after(f.close);
  f.runtime("root");
  f.runtime("sub", { parentSessionId: "root", taskType: "subagent_child" });
  const nested = f.runtime("nested", { parentSessionId: "sub", taskType: "nested_workflow_child" });
  f.sessions.get("sub")!.parentID = "foreign-root" as SessionId;
  assert.equal((await f.invoke(nested, "ScratchpadWrite", { action: "set", key: "bad", value: "refuse" })).status, "failed");
  f.sessions.get("sub")!.parentID = "root" as SessionId;
  f.sessions.get("sub")!.taskType = "interactive";
  assert.equal((await f.invoke(nested, "ScratchpadRead", { action: "list" })).status, "failed");
  f.runtime("sub", { parentSessionId: "root", taskType: "subagent_child" });
  assert.equal((await f.invoke(nested, "ScratchpadRead", { action: "list" })).status, "failed");
  assert.equal(f.entries.size, 0);
});


test("write-only permission admits internal persistence reads without exposing ScratchpadRead", async (t) => {
  const f = fixture(); t.after(f.close);
  const root = f.runtime("write-only", { toolAllowlist: ["ScratchpadWrite"] });
  assert.equal(root.registry.has("ScratchpadRead"), false);
  assert.equal((await f.invoke(root, "ScratchpadWrite", { action: "set", key: "ok", value: "allowed" })).status, "success");
  assert.equal((await f.invoke(root, "ScratchpadWrite", { action: "delete", key: "ok" })).status, "success");
});

test("root writes capture admission generation across storage awaits; later calls use the new generation", async (t) => {
  const f = fixture(); t.after(f.close);
  const root = f.runtime("root");
  const original = f.store.sessionEntries!;
  let release!: () => void;
  let enter!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { enter = resolve; });
  f.store.sessionEntries = async (query) => { enter(); await blocked; return original(query); };
  const pending = f.invoke(root, "ScratchpadWrite", { action: "set", key: "stale", value: "refuse" });
  await ready; root.branchGeneration += 1; release();
  assert.equal((await pending).status, "failed");
  assert.equal(f.entries.size, 0);
  f.store.sessionEntries = original;
  assert.equal((await f.invoke(root, "ScratchpadWrite", { action: "set", key: "new", value: "allowed" })).status, "success");
});


test("a cancelled storage-waiting root write cannot persist after the executor stop signal", async (t) => {
  const f = fixture(); t.after(f.close);
  const root = f.runtime("root");
  const original = f.store.sessionEntries!;
  let release!: () => void;
  let enter!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { enter = resolve; });
  f.store.sessionEntries = async (query) => { enter(); await blocked; return original(query); };
  const controller = new AbortController();
  const pending = f.invoke(root, "ScratchpadWrite", { action: "set", key: "cancelled", value: "refuse" }, controller.signal);
  await ready; controller.abort(); release();
  const result = await pending;
  assert.equal(result.status, "failed"); assert.match(result.text, /cancelled/u);
  assert.equal(f.entries.size, 0);
  f.store.sessionEntries = original;
  assert.equal((await f.invoke(root, "ScratchpadWrite", { action: "set", key: "new", value: "allowed" })).status, "success");
});
