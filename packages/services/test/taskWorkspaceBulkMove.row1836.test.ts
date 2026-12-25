import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertLocalProjectBulkMoveDestination,
  assertLocalProjectBulkMoveItems,
  taskWorkspaceBulkMoveParamsSchema,
} from "@orvlet/shared/task-workspace-move";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

type AdapterOptions = Parameters<typeof createOrvletTaskServiceAdapter>[0];

test("row 1836 shared validation refuses remote, cross-environment, invalid destination, and colliding task ids", () => {
  assert.throws(
    () => assertLocalProjectBulkMoveDestination({ workspacePath: "relative/folder" }),
    /valid local project/u,
  );
  assert.throws(
    () =>
      assertLocalProjectBulkMoveDestination({
        workspacePath: "/work/b",
        workspaceIdentity: "remote:ssh:host:22:u:/work/b",
      }),
    /remote or cross-environment project/u,
  );
  assert.throws(
    () =>
      assertLocalProjectBulkMoveDestination({
        workspacePath: "/work/b",
        remoteSessionId: "sess-b",
      }),
    /remote or cross-environment project/u,
  );

  // Remote source with identical filesystem path to destination must still be refused.
  assert.throws(
    () =>
      assertLocalProjectBulkMoveItems(
        [
          {
            taskId: "t-remote",
            source: {
              workspacePath: "/work/a",
              workspaceIdentity: "remote:ssh:host:22:u:/work/a",
              remoteSessionId: "sess-a",
            },
          },
        ],
        { workspacePath: "/work/a" },
      ),
    /Remote and cross-environment tasks cannot be moved/u,
  );

  // Mixed batch with one local and one remote task refuses upfront before any write.
  assert.throws(
    () =>
      assertLocalProjectBulkMoveItems(
        [
          { taskId: "t-local", source: { workspacePath: "/work/a" } },
          {
            taskId: "t-remote",
            source: {
              workspacePath: "/work/a",
              workspaceIdentity: "remote:docker:box:/work/a",
            },
          },
        ],
        { workspacePath: "/work/b" },
      ),
    /Remote and cross-environment tasks cannot be moved/u,
  );

  // Two distinct source projects carrying the same taskId cannot collide into one destination.
  assert.throws(
    () =>
      assertLocalProjectBulkMoveItems(
        [
          { taskId: "shared-id", source: { workspacePath: "/work/a" } },
          { taskId: "shared-id", source: { workspacePath: "/work/c" } },
        ],
        { workspacePath: "/work/b" },
      ),
    /share the same task ID/u,
  );

  // Deduplicates exact source+taskId duplicates and skips items already in destination.
  const validated = assertLocalProjectBulkMoveItems(
    [
      { taskId: "t1", source: { workspacePath: "/work/a" } },
      { taskId: "t1", source: { workspacePath: "/work/a" } },
      { taskId: "t2", source: { workspacePath: "/work/b" } },
    ],
    { workspacePath: "/work/b" },
  );
  assert.deepEqual(
    validated.actionable.map((item) => item.taskId),
    ["t1"],
  );
  assert.deepEqual(
    validated.skipped.map((item) => item.taskId),
    ["t2"],
  );

  assert.throws(() =>
    taskWorkspaceBulkMoveParamsSchema.parse({
      items: [],
      destination: { workspacePath: "/work/b" },
    }),
  );
});

test("row 1836 moves 1 and multiple tasks across projects, keeps folders untouched, preserves metadata/artifacts across reload, and coalesces events", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-bulk-move-1836-"));
  const projA = join(root, "project-a");
  const projB = join(root, "project-b");
  const projC = join(root, "project-c");
  const indexDbPath = join(root, "tasks-index.sqlite");
  const artifactsRoot = join(root, "artifacts");
  await mkdir(projA, { recursive: true });
  await mkdir(projB, { recursive: true });
  await mkdir(projC, { recursive: true });
  await writeFile(join(projA, "keep-a.txt"), "folder A stays in place\n", "utf8");
  await writeFile(join(projB, "keep-b.txt"), "folder B stays in place\n", "utf8");
  await writeFile(join(projC, "keep-c.txt"), "folder C stays in place\n", "utf8");

  setDataBaseDir(root);
  const repo = new TaskIndexRepo(indexDbPath);
  const artifactStore = createArtifactStore({ rootDir: artifactsRoot });
  const events: Array<{ target: any; meta: any; reason: string }> = [];
  const refreshCalls: Array<{ workspacePath: string; sessionIds?: string[]; refreshIndex?: boolean }> = [];
  const durableWorkspaceByTaskId = new Map<string, string>();
  const openLeases = new Map<string, object>([
    [projA, {}],
    [projB, {}],
    [projC, {}],
  ]);

  const seedTask = async (
    taskId: string,
    workspacePath: string,
    title: string,
    extra: { pinned?: boolean; tags?: string[]; unreadAt?: number; completedAt?: number } = {},
  ) => {
    durableWorkspaceByTaskId.set(taskId, workspacePath);
    await repo.syncTaskMeta({
      meta: {
        taskId,
        traceId: `trace-${taskId}`,
        title,
        workspacePath,
        createdAt: 100,
        updatedAt: 200,
        mode: "build",
        provider: "orvlet",
        ...(extra.tags ? { tags: extra.tags } : {}),
        ...(extra.unreadAt ? { unreadAt: extra.unreadAt } : {}),
        ...(extra.completedAt ? { completedAt: extra.completedAt } : {}),
      },
      titleOverridden: true,
    });
    if (extra.pinned || extra.completedAt) {
      await repo.updateTaskState({
        workspacePath,
        taskId,
        patch: {
          ...(extra.pinned ? { pinned: true } : {}),
          ...(extra.completedAt ? { completedAt: extra.completedAt } : {}),
        },
      });
    }
  };

  let service: ReturnType<typeof createOrvletTaskServiceAdapter> | undefined;
  try {
    await seedTask("t1", projA, "Single moved task", { pinned: true, tags: ["alpha"], unreadAt: 555 });
    await seedTask("t2", projA, "Bulk task from A", { tags: ["beta"], completedAt: 777 });
    await seedTask("t3", projC, "Bulk task from C", { tags: ["gamma"] });
    const group = await repo.createTaskGroup({ title: "Launch" });
    await repo.setTaskGroupMembership({ workspacePath: projA, taskId: "t1", groupId: group.id });
    await repo.setTaskGroupMembership({ workspacePath: projA, taskId: "t2", groupId: group.id });
    await repo.setChapterPin({ workspacePath: projA, taskId: "t1", rowKey: "r1", title: "Chapter 1" });
    const notePath = join(projA, "note.md");
    await writeFile(notePath, "# Preserved Artifact\n", "utf8");
    await artifactStore.captureVersion({ taskId: "t1", path: notePath });

    const disposable = () => ({ dispose() {} });
    service = createOrvletTaskServiceAdapter({
      taskIndexRepo: repo,
      getImportWorkspaceLease: (target) => openLeases.get(target.workspacePath) ?? null,
      orvletAgentService: {
        moveSessionWorkspace: async ({ move }: { move: any }) => {
          durableWorkspaceByTaskId.set(move.taskId, move.destination.workspacePath);
          return { taskId: move.taskId, ...move.destination };
        },
        listSessions: async (request: any) => {
          refreshCalls.push({
            workspacePath: request.workspacePath,
            sessionIds: request.sessionIds,
            refreshIndex: request.refreshIndex,
          });
          return [...durableWorkspaceByTaskId.entries()]
            .filter(
              ([id, dir]) =>
                dir === request.workspacePath && (!request.sessionIds || request.sessionIds.includes(id)),
            )
            .map(([id, dir]) => ({
              sessionId: id,
              workspace: { workspacePath: dir, workspaceKey: dir },
              traceId: `trace-${id}`,
              createdAt: 100,
            }));
        },
        disposeAll() {},
      } as unknown as AdapterOptions["orvletAgentService"],
      taskIndexSyncer: {
        onSessionTerminalEvent: disposable,
        onSessionReadyEvent: disposable,
        ensureSessionSubscription() {},
        emitWorkspaceTaskListChanged: (target: unknown, meta: unknown, reason: string) =>
          events.push({ target, meta, reason }),
        disposeAll() {},
      } as unknown as AdapterOptions["taskIndexSyncer"],
    });

    // 1) Move 1 task from projA -> projB.
    const single = await service.moveTasksWorkspace({
      items: [{ taskId: "t1", source: { workspacePath: projA } }],
      destination: { workspacePath: projB },
    });
    assert.equal(single.moved.length, 1);
    assert.equal(single.failed.length, 0);
    assert.equal(single.skipped.length, 0);
    assert.equal(single.moved[0]?.meta.workspacePath, projB);
    assert.deepEqual(single.moved[0]?.meta.tags, ["alpha"]);
    assert.equal(events.length, 2, "single move emits once for source and once for destination");
    assert.equal(events[0]?.target.workspacePath, projA);
    assert.equal(events[1]?.target.workspacePath, projB);

    // 2) Move 2 tasks from distinct projects (projA, projC) + 1 already in projB in one bulk call.
    events.length = 0;
    refreshCalls.length = 0;
    const bulk = await service.moveTasksWorkspace({
      items: [
        { taskId: "t2", source: { workspacePath: projA } },
        { taskId: "t3", source: { workspacePath: projC } },
        { taskId: "t1", source: { workspacePath: projB } },
      ],
      destination: { workspacePath: projB },
    });
    assert.deepEqual(
      bulk.moved.map((entry) => entry.taskId),
      ["t2", "t3"],
    );
    assert.deepEqual(
      bulk.skipped.map((entry) => entry.taskId),
      ["t1"],
    );
    assert.equal(bulk.failed.length, 0);
    assert.equal(refreshCalls.length, 1, "destination live index refreshes once for the whole batch");
    assert.deepEqual(refreshCalls[0]?.sessionIds, ["t2", "t3"]);
    assert.equal(events.length, 3, "coalesced events: once per distinct source (A, C) + once for destination (B)");
    assert.deepEqual(
      events.map((event) => [event.target.workspacePath, event.reason]),
      [
        [projA, "task_meta_changed"],
        [projC, "task_meta_changed"],
        [projB, "task_created"],
      ],
    );

    // Verify directories and files on disk stayed completely untouched in place.
    assert.ok((await stat(projA)).isDirectory());
    assert.ok((await stat(projB)).isDirectory());
    assert.ok((await stat(projC)).isDirectory());
    assert.equal(await readFile(join(projA, "keep-a.txt"), "utf8"), "folder A stays in place\n");
    assert.equal(await readFile(join(projB, "keep-b.txt"), "utf8"), "folder B stays in place\n");
    assert.equal(await readFile(join(projC, "keep-c.txt"), "utf8"), "folder C stays in place\n");

    // 3) Simulate full restart: close SQLite database and reopen fresh instances.
    service.disposeAll();
    service = undefined;
    repo.close();

    const reopenedRepo = new TaskIndexRepo(indexDbPath);
    const reopenedArtifactStore = createArtifactStore({ rootDir: artifactsRoot });
    try {
      assert.deepEqual(await reopenedRepo.listTaskMetas({ workspacePath: projA }), []);
      assert.deepEqual(await reopenedRepo.listTaskMetas({ workspacePath: projC }), []);
      const inB = await reopenedRepo.listTaskMetas({ workspacePath: projB });
      assert.deepEqual(inB.map((meta) => meta.taskId).sort(), ["t1", "t2", "t3"]);
      const t1Meta = inB.find((meta) => meta.taskId === "t1")!;
      const t2Meta = inB.find((meta) => meta.taskId === "t2")!;
      assert.equal(t1Meta.title, "Single moved task");
      assert.deepEqual(t1Meta.tags, ["alpha"]);
      assert.equal(t1Meta.unreadAt, 555);
      assert.equal(t2Meta.completedAt, 777);
      assert.deepEqual(
        (await reopenedRepo.listTaskMetas({ workspacePath: projB, pinned: true })).map((meta) => meta.taskId),
        ["t1"],
      );
      assert.deepEqual(
        (await reopenedRepo.listTaskAnnotations({ workspacePath: projB, taskId: "t1" })).chapterPins.map((pin) => pin.title),
        ["Chapter 1"],
      );
      const grouped = await reopenedRepo.queryGroupedTaskViewStructure({ workspaceScopes: [{ workspacePath: projB }] });
      assert.deepEqual(
        grouped.members.filter((member) => member.groupId === group.id).map((member) => member.taskId).sort(),
        ["t1", "t2"],
      );

      // Artifacts (keyed by taskId) remain readable after reload.
      const artifacts = await reopenedArtifactStore.listArtifacts({ taskId: "t1" });
      assert.equal(artifacts.length, 1);
      assert.equal(artifacts[0]?.title, "note.md");
    } finally {
      reopenedRepo.close();
    }
  } finally {
    service?.disposeAll();
    setDataBaseDir(null);
    await rm(root, { recursive: true, force: true });
  }
});

test("row 1836 TaskIndexRepo.moveTasksWorkspace rolls back atomically when one item fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bulk-atomic-"));
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  try {
    await repo.syncTaskMeta({
      meta: {
        taskId: "ok-task",
        traceId: "trace-1",
        title: "Good",
        workspacePath: "/work/a",
        createdAt: 1,
        updatedAt: 2,
        mode: "build",
        provider: "orvlet",
      },
    });
    await repo.syncTaskMeta({
      meta: {
        taskId: "cron-task",
        traceId: "trace-2",
        title: "Scheduled",
        workspacePath: "/work/a",
        createdAt: 1,
        updatedAt: 2,
        mode: "build",
        provider: "orvlet",
        cronAutomationId: "auto-1",
      },
    });
    await assert.rejects(
      repo.moveTasksWorkspace({
        items: [
          { taskId: "ok-task", source: { workspacePath: "/work/a" } },
          { taskId: "cron-task", source: { workspacePath: "/work/a" } },
        ],
        destination: { workspacePath: "/work/b" },
      }),
      /linked or scheduled/u,
    );
    assert.ok(await repo.getTaskMeta({ workspacePath: "/work/a", taskId: "ok-task" }));
    assert.equal(await repo.getTaskMeta({ workspacePath: "/work/b", taskId: "ok-task" }), null);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("row 1836 adapter refuses missing/unopened target, remote/cross-environment tasks, and isolates per-item runtime failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bulk-refusal-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const moveCalls: string[] = [];
  const events: unknown[] = [];
  let destinationLease: object | null = {};
  const disposable = () => ({ dispose() {} });

  const makeService = (ownsRemoteWorkspaces: boolean) =>
    createOrvletTaskServiceAdapter({
      taskIndexRepo: repo,
      ownsRemoteWorkspaces,
      getImportWorkspaceLease: (target) => (target.workspacePath === "/work/b" ? destinationLease : null),
      orvletAgentService: {
        moveSessionWorkspace: async ({ move }: { move: any }) => {
          moveCalls.push(move.taskId);
          if (move.taskId === "busy-task") {
            throw new Error("The task is still working; wait until it finishes before moving it.");
          }
          return { taskId: move.taskId, ...move.destination };
        },
        listSessions: async () => [],
        disposeAll() {},
      } as unknown as AdapterOptions["orvletAgentService"],
      taskIndexSyncer: {
        onSessionTerminalEvent: disposable,
        onSessionReadyEvent: disposable,
        ensureSessionSubscription() {},
        emitWorkspaceTaskListChanged: (...args: unknown[]) => events.push(args),
        disposeAll() {},
      } as unknown as AdapterOptions["taskIndexSyncer"],
    });

  const localService = makeService(false);
  const remoteService = makeService(true);
  try {
    for (const taskId of ["idle-task", "busy-task"]) {
      await repo.syncTaskMeta({
        meta: {
          taskId,
          traceId: `trace-${taskId}`,
          title: taskId,
          workspacePath: "/work/a",
          createdAt: 1,
          updatedAt: 2,
          mode: "build",
          provider: "orvlet",
        },
      });
    }

    // 1) Unopened/missing target project is refused upfront.
    await assert.rejects(
      localService.moveTasksWorkspace({
        items: [{ taskId: "idle-task", source: { workspacePath: "/work/a" } }],
        destination: { workspacePath: "/work/not-open" },
      }),
      /Open the destination project/u,
    );
    assert.equal(moveCalls.length, 0);
    assert.equal(events.length, 0);

    // 2) Remote source identity or remote Host refuses upfront with zero writes.
    await assert.rejects(
      localService.moveTasksWorkspace({
        items: [
          {
            taskId: "idle-task",
            source: { workspacePath: "/work/a", workspaceIdentity: "remote:ssh:prod:22:u:/work/a" },
          },
        ],
        destination: { workspacePath: "/work/b" },
      }),
      /Remote and cross-environment tasks cannot be moved/u,
    );
    await assert.rejects(
      remoteService.moveTasksWorkspace({
        items: [{ taskId: "idle-task", source: { workspacePath: "/work/a" } }],
        destination: { workspacePath: "/work/b" },
      }),
      /Remote and cross-environment tasks cannot be moved/u,
    );
    assert.equal(moveCalls.length, 0);

    // 3) Per-item runtime failure (busy task) fails cleanly while eligible task succeeds.
    const partial = await localService.moveTasksWorkspace({
      items: [
        { taskId: "idle-task", source: { workspacePath: "/work/a" } },
        { taskId: "busy-task", source: { workspacePath: "/work/a" } },
      ],
      destination: { workspacePath: "/work/b" },
    });
    assert.deepEqual(
      partial.moved.map((entry) => entry.taskId),
      ["idle-task"],
    );
    assert.equal(partial.failed.length, 1);
    assert.equal(partial.failed[0]?.taskId, "busy-task");
    assert.match(partial.failed[0]?.error ?? "", /still working/u);
    assert.ok(await repo.getTaskMeta({ workspacePath: "/work/b", taskId: "idle-task" }));
    assert.ok(await repo.getTaskMeta({ workspacePath: "/work/a", taskId: "busy-task" }));
    assert.equal(events.length, 2);

    // 4) Dropped destination lease refuses cleanly.
    destinationLease = null;
    await assert.rejects(
      localService.moveTasksWorkspace({
        items: [{ taskId: "busy-task", source: { workspacePath: "/work/a" } }],
        destination: { workspacePath: "/work/b" },
      }),
      /Open the destination project/u,
    );
  } finally {
    localService.disposeAll();
    remoteService.disposeAll();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
});
