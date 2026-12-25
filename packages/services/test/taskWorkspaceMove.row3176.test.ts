import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createAppControlHost, type AppControlTaskService } from "../src/session/appControlHost.js";
import { appControlOperationSchema, orvletWorkspaceRefSchema } from "@orvlet/shared";
import { assertTaskMoveRoutes, taskWorkspaceMoveParamsSchema } from "@orvlet/shared/task-workspace-move";

const source = { workspacePath: "/work/a" };
const destination = { workspacePath: "/work/b" };
const meta = {
  traceId: "trace-a",
  taskId: "a",
  title: "Task a",
  ...source,
  createdAt: 1,
  updatedAt: 2,
  mode: "build",
  provider: "orvlet",
  tags: ["retained"],
} as const;

test("index relocation preserves metadata and pin state, removes source and repairs replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-index-move-"));
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  try {
    await repo.syncTaskMeta({ meta: { ...meta, tags: [...meta.tags] } });
    await repo.updateTaskState({ ...source, taskId: "a", patch: { pinned: true } });
    const params = { taskId: "a", source, destination };
    const moved = await repo.moveTaskWorkspace(params);
    assert.deepEqual(moved.tags, ["retained"]);
    assert.equal(moved.title, "Task a");
    assert.equal(await repo.getTaskMeta({ ...source, taskId: "a" }), null);
    assert.equal((await repo.listTaskMetas({ ...destination, pinned: true }))[0]?.taskId, "a");
    assert.equal((await repo.moveTaskWorkspace({ ...params, confirmedDestination: true })).workspacePath, destination.workspacePath);
    await assert.rejects(
      repo.moveTaskWorkspace({ ...params, destination: { workspacePath: "/work/c" } }),
      /binding/u,
    );
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Host routes live queue commands by exact workspace and validates returned task id", async () => {
  const events: any[] = [];
  const service = {
    listTasks: async () => [{ ...meta }],
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [],
  } as unknown as AppControlTaskService;
  const host = createAppControlHost({
    tasks: () => service,
    emit: (event) => {
      events.push(event);
      assert.equal(
        host.completeCommand({
          ...source,
          workspaceIdentity: "remote:docker:other:/work/a",
          commandId: event.commandId,
          ok: true,
          message: "wrong owner",
        }),
        false,
      );
      assert.equal(
        host.completeCommand({
          ...source,
          commandId: event.commandId,
          ok: true,
          message: "Live queue",
          taskQueue: {
            taskId: event.command.taskId,
            action: "list",
            total: 1,
            messages: [{ queueItemId: "q", text: "live", kind: "sendText" }],
          },
        }),
        true,
      );
    },
  });
  const read = await host.handle({
    workspace: { ...source, workspaceKey: source.workspacePath },
    sessionId: "caller",
    operation: { kind: "read_task_queue", taskId: "a" },
  });
  assert.ok(read.ok);
  assert.equal(read.taskQueue?.messages?.[0]?.text, "live");
  assert.equal(events.length, 1);
  const remote = await host.handle({
    workspace: {
      ...source,
      workspaceIdentity: "remote:docker:one:/work/a",
      workspaceKey: "remote:docker:one:/work/a",
    },
    sessionId: "caller",
    operation: { kind: "read_task_queue", taskId: "a" },
  });
  assert.equal(remote.ok, false);
  assert.equal(events.length, 1);
  const selfMove = await host.handle({
    workspace: { ...source, workspaceKey: source.workspacePath },
    sessionId: "a",
    operation: { kind: "move_task", taskId: "a", workspace: "/work/b" },
  });
  assert.equal(selfMove.ok, false);
  assert.equal(events.length, 1);
  host.dispose();
});

test("route admission refuses same key, cross-host and malformed remote route without path inference", () => {
  assert.doesNotThrow(() => assertTaskMoveRoutes({ taskId: "a", source, destination }));
  for (const routes of [
    { source, destination: source },
    { source, destination: { ...destination, remoteSessionId: "remote" } },
    {
      source: { ...source, workspaceIdentity: "remote:docker:one:/work/a" },
      destination: { ...destination, workspaceIdentity: "remote:docker:two:/work/b" },
    },
    { source, destination: { ...destination, workspaceIdentity: "remote:invalid" } },
  ])
    assert.throws(() => assertTaskMoveRoutes({ taskId: "a", ...routes }));
});


test("workspace identity normalization uses trimmed identity or the exact untrimmed filesystem path", () => {
  const params = taskWorkspaceMoveParamsSchema.parse({ taskId: "a", source: { workspacePath: "/work/a ", workspaceIdentity: "  " }, destination: { workspacePath: "/work/b", workspaceIdentity: " remote:docker:one:/work/b " } });
  assert.equal(params.source.workspacePath, "/work/a ");
  const operation = appControlOperationSchema.parse({ kind: "move_task", taskId: "a", workspace: "/work/b " });
  assert.equal(operation.kind === "move_task" ? operation.workspace : undefined, "/work/b ");
  const ref = orvletWorkspaceRefSchema.parse({ workspacePath: "/work/b ", workspaceKey: "/work/b " });
  assert.equal(ref.workspacePath, "/work/b "); assert.equal(ref.workspaceKey, "/work/b ");
  assert.equal(params.source.workspaceIdentity, undefined);
  assert.equal(params.destination.workspaceIdentity, "remote:docker:one:/work/b");
});

test("review: same production SSH authority permits independent logical workspace session ids", () => {
  assert.doesNotThrow(() => assertTaskMoveRoutes({ taskId: "a", source: { workspacePath: "/srv/a", workspaceIdentity: "remote:ssh:builder.example:22:dev:/srv/a", remoteSessionId: "566bed08-b08c-4f8e-b2b4-01073cdb0765" }, destination: { workspacePath: "/srv/b", workspaceIdentity: "remote:ssh:builder.example:22:dev:/srv/b", remoteSessionId: "31473840-e957-48dc-aae9-ffcb05368470" } }));
});
