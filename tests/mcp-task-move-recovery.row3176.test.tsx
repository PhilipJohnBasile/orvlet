import { testDom } from "../packages/ui/test/domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.js";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.js";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.js";
import { callMcpBridge } from "../packages/shared/src/mcp-bridge-client.js";
import { buildAgentManagerGroups } from "../packages/ui/src/agent-manager/agentManagerModel.js";
import { buildMcpBridgeTasks } from "../packages/ui/src/mcp-bridge/mcpBridgeProjection.js";
import { createOrvletTaskServiceAdapter } from "../packages/services/src/orvlet-agent/orvletTaskServiceAdapter.js";
import { TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.js";
import { setDataBaseDir } from "../packages/services/src/paths.js";

let service: any;
const resolved: string[] = [];
mock.module(new URL("../packages/ui/src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: { useWorkspaceServicesResolution: (workspace: string) => { resolved.push(workspace); return { rpcReady: true, services: { orvletTaskService: service } }; } },
});
const { McpBridgeTaskMove } = await import("../packages/ui/src/mcp-bridge/McpBridgeTaskMove.js");
const A = "/work/a", B = "/work/b", C = "/work/c";
const source = { workspacePath: A }, destination = { workspacePath: B };
const entry = (workspacePath: string, createdAt = 123) => ({ taskId: "task", key: workspacePath, projectKey: workspacePath, workspacePath, createdAt, title: "Retained task", status: "done", since: 123, lastActivityAt: 123, subagents: [], subagentsRunning: 0, subagentsEnded: 0, workflowRuns: [] });
const project = (workspacePath: string) => ({ workspacePath, label: workspacePath, isNoProject: false });
const groups = (entries: any[]) => entries.map(e => ({ key: e.workspacePath, label: e.workspacePath, isRemote: false, entries: [e] }));

async function fixture(run: (h: any) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-mcp-recovery-")); setDataBaseDir(home);
  const repo = new TaskIndexRepo(join(home, "tasks.sqlite"));
  const meta = { taskId: "task", traceId: "trace-task", title: "Retained task", ...source, mode: "build", provider: "orvlet", createdAt: 123, updatedAt: 124, tags: ["retained"] } as any;
  await repo.syncTaskMeta({ meta }); await repo.updateTaskState({ ...source, taskId: "task", patch: { pinned: true } });
  await repo.setChapterPin({ ...source, taskId: "task", rowKey: "source", title: "Source chapter" });
  const collection = await repo.createTaskGroup({ title: "Retained collection" });
  await repo.setTaskGroupMembership({ ...source, taskId: "task", groupId: collection.id });
  let binding = A, moves = 0, reads = 0;
  const token = {}, disposable = () => ({ dispose() {} });
  service = createOrvletTaskServiceAdapter({ taskIndexRepo: repo, getImportWorkspaceLease: () => token,
    orvletAgentService: { moveSessionWorkspace: async () => { moves++; binding = B; return { taskId: "task", ...destination }; }, listSessions: async (request: any) => { assert.equal(request.refreshIndex, true, "the existing destination owner refreshes its live index"); reads++; return request.workspacePath === binding ? [{ sessionId: "task", traceId: "trace-task", createdAt: 123, workspace: { workspacePath: binding, workspaceKey: binding } }] : []; }, disposeAll() {} } as any,
    taskIndexSyncer: { onSessionTerminalEvent: disposable, onSessionReadyEvent: disposable, ensureSessionSubscription() {}, emitWorkspaceTaskListChanged() {}, disposeAll() {} } as any,
  });
  const populate = async () => { await repo.syncTaskMeta({ meta: { ...meta, ...destination, tags: undefined } }); await repo.setChapterPin({ ...destination, taskId: "task", rowKey: "destination", title: "Destination chapter" }); };
  const failAfterMove = async () => {
    const original = repo.moveTaskWorkspace.bind(repo); repo.moveTaskWorkspace = async () => { throw new Error("Injected index failure"); };
    await assert.rejects(service.moveTaskWorkspace({ taskId: "task", source, destination }), /saved task moved/u); repo.moveTaskWorkspace = original;
    await populate();
  };
  resolved.length = 0;
  try { await run({ home, repo, meta, collection, populate, failAfterMove, counters: () => ({ moves, reads }) }); }
  finally { service.disposeAll(); setDataBaseDir(null); await rm(home, { recursive: true, force: true }); }
}

async function worker(params: any, entries: any[], during?: (render: (next: any[]) => Promise<void>) => Promise<void>) {
  const container = testDom.window.document.createElement("div"); testDom.window.document.body.append(container); const root = createRoot(container);
  let outcome: any; let responses = 0;
  const render = async (entries: any[]) => act(async () => { root.render(React.createElement(McpBridgeTaskMove, { request: { requestId: "worker", method: "tasks.move", params }, entry: entries[0], projects: [project(A), project(B), project(C)], taskEntries: entries, respond: (result: any) => { responses++; outcome ??= result; } } as any)); });
  try {
    await render(entries);
    if (during) await during(render);
    for (let i = 0; !outcome && i < 100; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    assert.ok(outcome, "the production worker answers"); assert.equal(responses, 1, "the worker answers exactly once"); return outcome;
  } finally { await act(async () => root.unmount()); container.remove(); }
}

async function bridge(home: string, entries: any[], accept = true, sameWindow = false) {
  const sheets: any[] = [], writes: any[] = [];
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({ windowOrder: () => sameWindow ? [1] : [1, 2], send: (windowId, request) => {
    void (async () => {
      if (request.method === "tasks.list") { relay.resolve(windowId, { requestId: request.requestId, ok: true, result: { tasks: buildMcpBridgeTasks(groups(sameWindow ? entries : entries.filter((_, i) => i % 2 === windowId - 1)) as any, "Untitled") } } as any); return; }
      assert.equal(request.method, "tasks.move"); writes.push({ windowId, params: request.params });
      relay.resolve(windowId, { requestId: request.requestId, ...await worker(request.params, entries) } as any);
    })().catch(error => relay.resolve(windowId, { requestId: request.requestId, ok: false, error: { code: "refused", message: String(error) } } as any));
    return true;
  }, timeoutMs: 5000 });
  const paths = resolveMcpBridgePaths(join(home, "profile"), tmpdir());
  const controller = new McpBridgeController({ storePath: join(home, "mcp-settings.json"), hostInfo: () => ({ name: "Orvlet", version: "test" }), onStateChanged() {}, resolveSnippet: async () => ({ error: "none" }), paths, relay, logger: { info() {}, warn() {}, error() {}, debug() {} } as any, windowOrder: () => [1, 2], confirmTaskControl: async (_window: number, request: any) => { sheets.push(request); assert.equal(writes.length, 0); return accept; }, confirmStart: async () => false } as any);
  await controller.initialize(); await controller.configure({ enabled: true });
  return { sheets, writes, call: () => callMcpBridge("tasks.move", { taskId: "task", workspace: B }, { bridgeFilePath: paths.bridgeFile, client: { name: "Recovery fixture", version: "1" } }), close: () => controller.shutdown() };
}

test("production controller and React worker route matching A/B recovery to authoritative reconciliation across windows", async () => {
  await fixture(async ({ home, repo, collection, failAfterMove, counters }: any) => {
    await failAfterMove(); const h = await bridge(home, [entry(B), entry(A)]);
    try {
      assert.equal((await h.call()).workspacePath, B);
      assert.equal(h.sheets[0].sourceWorkspace, A); assert.equal(h.sheets[0].destinationWorkspace, B);
      assert.equal(h.writes[0].windowId, 2); assert.equal(h.writes[0].params.sourceWorkspace, A);
      assert.deepEqual(counters(), { moves: 1, reads: 1 }); assert.ok(resolved.every(scope => scope === A));
      assert.equal(await repo.getTaskMeta({ ...source, taskId: "task" }), null);
      assert.deepEqual((await repo.getTaskMeta({ ...destination, taskId: "task" })).tags, ["retained"]);
      assert.equal((await repo.listTaskMetas({ ...destination, pinned: true })).length, 1);
      assert.equal((await repo.queryGroupedTaskViewStructure({ workspaceScopes: [destination] })).members.find((member: any) => member.taskId === "task").groupId, collection.id);
      assert.deepEqual((await repo.listTaskAnnotations({ ...destination, taskId: "task" })).chapterPins.map((pin: any) => pin.title).sort(), ["Destination chapter", "Source chapter"]);
    } finally { await h.close(); }
  });
});

test("production worker picks approved A even when the id-keyed map selected B", async () => {
  await fixture(async ({ failAfterMove, counters }: any) => { await failAfterMove(); const outcome = await worker({ taskId: "task", workspace: B, sourceWorkspace: A, recoveryIdentity: { createdAt: 123 } }, [entry(B), entry(A)]); assert.equal(outcome.ok, true, JSON.stringify(outcome)); assert.deepEqual(counters(), { moves: 1, reads: 1 }); });
});

test("unrelated, unproven or third-scope duplicate ids refuse before confirmation", async () => {
  for (const entries of [[entry(A), entry(B, 999)], [entry(A, 0), entry(B, 0)], [entry(A), entry(C)], [entry(A), entry(B), entry(C)]]) await fixture(async ({ home, counters }: any) => {
    const h = await bridge(home, entries);
    try { await assert.rejects(h.call(), /ambiguous/u); assert.equal(h.sheets.length, 0); assert.equal(h.writes.length, 0); assert.deepEqual(counters(), { moves: 0, reads: 0 }); } finally { await h.close(); }
  });
});

test("declined matching recovery never dispatches the worker", async () => {
  await fixture(async ({ home, failAfterMove, counters }: any) => { await failAfterMove(); const h = await bridge(home, [entry(A), entry(B)], false);
    try { await assert.rejects(h.call(), /did not allow/u); assert.equal(h.sheets.length, 1); assert.equal(h.writes.length, 0); assert.deepEqual(counters(), { moves: 1, reads: 0 }); } finally { await h.close(); }
  });
});


test("same-window projection listing retains both scopes and the source entry comes from its runtime timestamp", () => {
  const rows = buildMcpBridgeTasks(groups([entry(B), entry(A)]) as any, "Untitled");
  assert.deepEqual(rows.map(row => [row.workspace, row.createdAt]), [[B, 123], [A, 123]]);
});

test("recovery forwarded by Main accepts a locally absent B only after the authoritative owner confirms it", async () => {
  await fixture(async ({ failAfterMove, counters }: any) => { await failAfterMove(); const outcome = await worker({ taskId: "task", workspace: B, sourceWorkspace: A, recoveryIdentity: { createdAt: 123 } }, [entry(A)]); assert.equal(outcome.ok, true, JSON.stringify(outcome)); assert.deepEqual(counters(), { moves: 1, reads: 1 }); });
});

test("matching projection timestamps cannot authorize reconciliation while the durable runtime still binds A", async () => {
  await fixture(async ({ populate, counters, repo }: any) => { await populate(); const outcome = await worker({ taskId: "task", workspace: B, sourceWorkspace: A, recoveryIdentity: { createdAt: 123 } }, [entry(A), entry(B)]); assert.equal(outcome.ok, false); assert.match(outcome.error.message, /actual durable binding/u); assert.deepEqual(counters(), { moves: 0, reads: 1 }); assert.ok(await repo.getTaskMeta({ ...source, taskId: "task" })); assert.ok(await repo.getTaskMeta({ ...destination, taskId: "task" })); });
});

test("a disappeared destination index projection never converts approved recovery into another durable move", async () => {
  await fixture(async ({ counters, repo }: any) => { const outcome = await worker({ taskId: "task", workspace: B, sourceWorkspace: A, recoveryIdentity: { createdAt: 123 } }, [entry(A)]); assert.equal(outcome.ok, false); assert.match(outcome.error.message, /no durable move/u); assert.deepEqual(counters(), { moves: 0, reads: 0 }); assert.ok(await repo.getTaskMeta({ ...source, taskId: "task" })); });
});


test("expected source projection removal during an admitted recovery does not replace the owner result", async () => {
  await fixture(async ({ failAfterMove, counters }: any) => {
    await failAfterMove();
    const original = service.moveTaskWorkspace.bind(service); let release: (() => void) | undefined;
    service.moveTaskWorkspace = async (request: any) => { const result = await original(request); await new Promise<void>(resolve => { release = resolve; }); return result; };
    const outcome = await worker({ taskId: "task", workspace: B, sourceWorkspace: A, recoveryIdentity: { createdAt: 123 } }, [entry(A), entry(B)], async render => {
      for (let i = 0; !release && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(release); await render([entry(B)]); release();
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome)); assert.deepEqual(counters(), { moves: 1, reads: 1 });
  });
});


test("runtime summaries supply immutable creation identity rather than activity time to both scoped MCP rows", () => {
  const projects = [project(A), project(B)];
  const built = buildAgentManagerGroups({ projects, indexes: projects.map(p => ({ ...p, sessions: [{ sessionId: "task", workspaceId: p.workspacePath, title: "Task", phase: "completedSuccess", sessionEnded: true, hasBackgroundWork: false, lastActivityAt: 999, createdAt: 123 }] })), lookupTask: () => ({ listed: true, archived: false }), now: 1000 });
  const rows = buildMcpBridgeTasks(built, "Untitled");
  assert.deepEqual(rows.map(row => [row.workspace, row.createdAt]), [[A, 123], [B, 123]]);
  assert.ok(rows.every(row => row.since !== row.createdAt));
});

test("the actual same-window task listing carries both projections through Main and worker recovery", async () => {
  await fixture(async ({ home, failAfterMove, counters }: any) => { await failAfterMove(); const h = await bridge(home, [entry(B), entry(A)], true, true);
    try { assert.equal((await h.call()).workspacePath, B); assert.equal(h.writes[0].windowId, 1); assert.equal(h.writes[0].params.sourceWorkspace, A); assert.deepEqual(counters(), { moves: 1, reads: 1 }); } finally { await h.close(); }
  });
});
