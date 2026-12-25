import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { setDataBaseDir } from "../src/paths.js";
import type { TaskWorkspaceMoveParams } from "@orvlet/shared/task-workspace-move";

type Options = Parameters<typeof createOrvletTaskServiceAdapter>[0];
async function fixture(remote: boolean, run: (h: { service: ReturnType<typeof createOrvletTaskServiceAdapter>; repo: TaskIndexRepo; params: TaskWorkspaceMoveParams; calls: any[]; events: any[]; setLease(fn: () => object | null): void }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-move-adapter-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const calls: any[] = [], events: any[] = [];
  const source = { workspacePath: "/work/a", ...(remote ? { workspaceIdentity: "remote:docker:one:/work/a", remoteSessionId: "remote-lease" } : {}) };
  const destination = { workspacePath: "/work/b", ...(remote ? { workspaceIdentity: "remote:docker:one:/work/b", remoteSessionId: "remote-lease" } : {}) };
  await repo.syncTaskMeta({ meta: { taskId: "a", traceId: "trace-a", title: "Retained", ...source, mode: "build", provider: "orvlet", createdAt: 1, updatedAt: 2, tags: ["tag"] } });
  const token = {};
  let lease = () => token as object | null;
  const disposable = () => ({ dispose() {} });
  let durable = source;
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo: repo, ownsRemoteWorkspaces: remote,
    getImportWorkspaceLease: () => lease(),
    orvletAgentService: { moveSessionWorkspace: async (params: unknown) => { calls.push(params); durable = destination; return { taskId: "a", ...destination }; }, listSessions: async (request: any) => request.workspacePath === durable.workspacePath ? [{ sessionId: "a", workspace: { ...durable, workspaceKey: durable.workspaceIdentity ?? durable.workspacePath }, traceId: "trace-a", createdAt: 1 }] : [], disposeAll() {} } as unknown as Options["orvletAgentService"],
    taskIndexSyncer: { onSessionTerminalEvent: disposable, onSessionReadyEvent: disposable, ensureSessionSubscription() {}, emitWorkspaceTaskListChanged: (...args: unknown[]) => events.push(args), disposeAll() {} } as unknown as Options["taskIndexSyncer"],
  });
  try { await run({ service, repo, calls, events, params: { taskId: "a", source, destination }, setLease: (fn) => { lease = fn; } }); }
  finally { service.disposeAll(); setDataBaseDir(null); await rm(dir, { recursive: true, force: true }); }
}

test("task-service owner forwards exact move, preserves remote identities and invalidates both workspace projections", async () => {
  for (const remote of [false, true]) await fixture(remote, async ({ service, repo, params, calls, events }) => {
    const moved = await service.moveTaskWorkspace(params);
    assert.equal(moved.workspacePath, params.destination.workspacePath);
    assert.deepEqual(moved.tags, ["tag"]);
    assert.equal(await repo.getTaskMeta({ ...params.source, taskId: "a" }), null);
    assert.deepEqual(calls, [{ workspacePath: params.source.workspacePath, workspaceIdentity: params.source.workspaceIdentity, move: params }]);
    assert.equal(events.length, 2);
    assert.equal(events[0][0].workspaceIdentity, params.source.workspaceIdentity);
    assert.equal(events[1][0].workspaceIdentity, params.destination.workspaceIdentity);
  });
});

test("a replaced destination lease refuses before runtime or index writes", async () => {
  await fixture(false, async ({ service, repo, params, calls, setLease }) => {
    setLease(() => ({}));
    await assert.rejects(service.moveTaskWorkspace(params), /lease changed/u);
    assert.equal(calls.length, 0);
    assert.ok(await repo.getTaskMeta({ ...params.source, taskId: "a" }));
    assert.equal(await repo.getTaskMeta({ ...params.destination, taskId: "a" }), null);
  });
});

test("projection failure reports the durable move and an exact retry repairs it", async () => {
  await fixture(false, async ({ service, repo, params, calls }) => {
    const original = repo.moveTaskWorkspace.bind(repo);
    let fail = true;
    repo.moveTaskWorkspace = async (request) => { if (fail) { fail = false; throw new Error("fixture disk failure"); } return original(request); };
    await assert.rejects(service.moveTaskWorkspace(params), /saved task moved.*Retry/u);
    assert.ok(await repo.getTaskMeta({ ...params.source, taskId: "a" }));
    assert.equal((await service.moveTaskWorkspace(params)).workspacePath, params.destination.workspacePath);
    assert.equal(calls.length, 2);
  });
});

test("review: retry reconciles a matching destination populated by runtime sync after index failure", async () => {
  await fixture(false, async ({ service, repo, params, calls }) => {
    const original = repo.moveTaskWorkspace.bind(repo); let fail = true;
    repo.moveTaskWorkspace = async (request) => { if (fail) { fail = false; throw new Error("injected index failure"); } return original(request); };
    await repo.updateTaskState({ ...params.source, taskId: "a", patch: { pinned: true } });
    const group = await repo.createTaskGroup({ title: "Preserved collection" });
    await repo.setTaskGroupMembership({ ...params.source, taskId: "a", groupId: group.id });
    await repo.setChapterPin({ ...params.source, taskId: "a", rowKey: "source-row", title: "Source chapter" });
    await assert.rejects(service.moveTaskWorkspace(params), /saved task moved/u);
    const source = (await repo.getTaskMeta({ ...params.source, taskId: "a" }))!;
    await repo.syncTaskMeta({ meta: { ...source, ...params.destination, tags: undefined, title: "Runtime title", updatedAt: source.updatedAt + 1 } });
    await repo.setChapterPin({ ...params.destination, taskId: "a", rowKey: "destination-row", title: "Destination chapter" });
    const moved = await service.moveTaskWorkspace(params);
    assert.deepEqual(moved.tags, ["tag"]);
    assert.deepEqual((await repo.listTaskAnnotations({ ...params.destination, taskId: "a" })).chapterPins.map((pin) => pin.title).sort(), ["Destination chapter", "Source chapter"]);
    assert.equal((await repo.queryGroupedTaskViewStructure({ workspaceScopes: [params.destination] })).members.find((member) => member.taskId === "a")?.groupId, group.id);
    assert.equal(await repo.getTaskMeta({ ...params.source, taskId: "a" }), null);
    assert.equal((await repo.listTaskMetas({ ...params.destination, pinned: true })).length, 1);
    assert.equal(calls.length, 1, "retry confirms the durable binding instead of moving again");
  });
});

test("review: an unrelated destination projection cannot authorize a move while runtime still owns the source", async () => {
  await fixture(false, async ({ service, repo, params, calls }) => {
    const source = (await repo.getTaskMeta({ ...params.source, taskId: "a" }))!;
    await repo.syncTaskMeta({ meta: { ...source, ...params.destination } });
    await assert.rejects(service.moveTaskWorkspace(params), /actual durable binding/u);
    assert.equal(calls.length, 0);
    assert.ok(await repo.getTaskMeta({ ...params.source, taskId: "a" }));
    assert.ok(await repo.getTaskMeta({ ...params.destination, taskId: "a" }));
  });
});
