import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CRON_DEFAULT_GROUP_ID, OFF_PEAK_DEFAULT_GROUP_ID } from "@orvlet/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const ALPHA = "/example/alpha";
const BETA = "/example/beta";

function taskMeta(workspacePath: string, taskId: string, extra: Record<string, unknown> = {}) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath,
    createdAt: 1,
    updatedAt: 2,
    mode: "build" as const,
    provider: "orvlet" as const,
    ...extra,
  };
}

async function withFixture(
  run: (context: { path: string; repo: TaskIndexRepo }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sidebar-collections-"));
  const path = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(path);
  try {
    await run({ path, repo });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function withDatabase<T>(path: string, run: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    return run(database);
  } finally {
    database.close();
  }
}

/** Writes the older-format collection data a pre-redesign profile can contain. */
function seedLegacyCollections(database: DatabaseSync): void {
  const now = 10;
  const insertGroup = database.prepare(
    `INSERT INTO task_groups (group_id, title, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const insertMember = database.prepare(
    `INSERT INTO task_group_members (
      group_id, workspace_key, workspace_path, workspace_identity, task_id,
      sort_order, added_at, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
  );
  const insertOrder = database.prepare(
    `INSERT INTO task_group_view_node_orders (node_type, node_key, sort_order, created_at, updated_at)
     VALUES ('group', ?, ?, ?, ?)`,
  );
  const insertBootstrap = database.prepare(
    `INSERT INTO task_group_workspace_bootstraps (workspace_key, group_id, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  );
  // Project-mirror collections from the retired bootstrap: alpha mirrors only alpha tasks,
  // beta was later curated with an alpha task and therefore no longer only mirrors a project.
  insertGroup.run("workspace-group-alpha", "alpha", "red", now, now);
  insertGroup.run("workspace-group-beta", "beta", "blue", now, now);
  insertBootstrap.run(ALPHA, "workspace-group-alpha", now, now);
  insertBootstrap.run(BETA, "workspace-group-beta", now, now);
  insertBootstrap.run("__orvlet_internal_grouped_workspace_bootstrap_once__", null, now, now);
  insertMember.run("workspace-group-alpha", ALPHA, ALPHA, "alpha-1", 1000, now, now, now);
  insertMember.run("workspace-group-alpha", ALPHA, ALPHA, "alpha-2", 2000, now, now, now);
  insertMember.run("workspace-group-beta", BETA, BETA, "beta-1", 1000, now, now, now);
  insertMember.run("workspace-group-beta", ALPHA, ALPHA, "alpha-3", 2000, now, now, now);
  // A user collection and the legacy idle-time collection.
  insertGroup.run("task-group-user", "Release", "green", now, now);
  insertMember.run("task-group-user", BETA, BETA, "beta-2", 1000, now, now, now);
  insertGroup.run(OFF_PEAK_DEFAULT_GROUP_ID, "off-peak", "purple", now, now);
  insertMember.run(OFF_PEAK_DEFAULT_GROUP_ID, BETA, BETA, "beta-idle", 1000, now, now, now);
  insertOrder.run("workspace-group-alpha", 1000, now, now);
  insertOrder.run("workspace-group-beta", 2000, now, now);
}

async function seedTasks(repo: TaskIndexRepo): Promise<void> {
  for (const taskId of ["alpha-1", "alpha-2", "alpha-3", "alpha-free"]) {
    await repo.syncTaskMeta({ meta: taskMeta(ALPHA, taskId) });
  }
  for (const taskId of ["beta-1", "beta-2", "beta-idle"]) {
    await repo.syncTaskMeta({ meta: taskMeta(BETA, taskId) });
  }
}

test("opening the database no longer backfills idle-time memberships but keeps existing ones", async () => {
  await withFixture(async ({ path, repo }) => {
    await seedTasks(repo);
    repo.close();
    withDatabase(path, (database) => {
      seedLegacyCollections(database);
      // A legacy idle-time marker table with a task that has no membership yet.
      database
        .prepare(
          `INSERT INTO off_peak_tasks (
            off_peak_task_id, session_id, prompt, permission_mode, workspace_key, workspace_path,
            status, queued_at, created_at, updated_at
          ) VALUES (?, ?, '', 'default', ?, ?, 'completed', 1, 1, 1)`,
        )
        .run("idle-marker", "alpha-free", ALPHA, ALPHA);
      database
        .prepare(`UPDATE tasks SET off_peak_task_id = ? WHERE task_id = ?`)
        .run("idle-marker-existing", "beta-idle");
    });
    await repo.ensureReady();
    repo.close();
    await repo.ensureReady();
    const members = withDatabase(path, (database) =>
      database
        .prepare(`SELECT task_id FROM task_group_members WHERE group_id = ? ORDER BY task_id`)
        .all(OFF_PEAK_DEFAULT_GROUP_ID)
        .map((row) => row.task_id),
    );
    assert.deepEqual(members, ["beta-idle"]);
    const structure = await repo.queryGroupedTaskViewStructure({
      workspaceScopes: [{ workspacePath: BETA }],
    });
    const idle = structure.groups.find((group) => group.id === OFF_PEAK_DEFAULT_GROUP_ID);
    assert.equal(idle?.title, "off-peak");
    // The legacy idle-time collection is an ordinary collection: it can be renamed and deleted.
    await repo.renameTaskGroup({ groupId: OFF_PEAK_DEFAULT_GROUP_ID, title: "Old idle work" });
    await repo.deleteTaskGroup({ groupId: OFF_PEAK_DEFAULT_GROUP_ID });
    const betaIdle = await repo.getTaskMeta({ workspacePath: BETA, taskId: "beta-idle" });
    assert.equal(betaIdle?.taskId, "beta-idle");
  });
});

test("the grouped view no longer creates project-mirror collections for a new profile", async () => {
  await withFixture(async ({ path, repo }) => {
    await seedTasks(repo);
    await repo.queryGroupedTaskView({ workspaceScopes: [{ workspacePath: ALPHA }] });
    const counts = withDatabase(path, (database) => ({
      groups: database.prepare(`SELECT COUNT(*) AS n FROM task_groups`).get()?.n,
      markers: database
        .prepare(`SELECT COUNT(*) AS n FROM task_group_workspace_bootstraps WHERE group_id IS NULL`)
        .get()?.n,
    }));
    assert.equal(counts.groups, 0);
    assert.equal(counts.markers, 1);
  });
});

test("removing project-mirror collections deletes only those collections and keeps every task", async () => {
  await withFixture(async ({ path, repo }) => {
    await seedTasks(repo);
    repo.close();
    withDatabase(path, seedLegacyCollections);
    const preview = await repo.listProjectMirrorTaskGroups();
    assert.equal(preview.collectionCount, 1);
    assert.equal(preview.taskCount, 2);
    assert.deepEqual(
      preview.collections.map((collection) => collection.id),
      ["workspace-group-alpha"],
    );
    const tasksBefore = withDatabase(
      path,
      (database) => database.prepare(`SELECT COUNT(*) AS n FROM tasks`).get()?.n,
    );
    const removed = await repo.removeProjectMirrorTaskGroups();
    assert.equal(removed.collectionCount, 1);
    const after = withDatabase(path, (database) => ({
      tasks: database.prepare(`SELECT COUNT(*) AS n FROM tasks`).get()?.n,
      groups: database
        .prepare(`SELECT group_id FROM task_groups ORDER BY group_id`)
        .all()
        .map((row) => row.group_id),
      betaMembers: database
        .prepare(`SELECT task_id FROM task_group_members WHERE group_id = ? ORDER BY task_id`)
        .all("workspace-group-beta")
        .map((row) => row.task_id),
      alphaOrder: database
        .prepare(`SELECT COUNT(*) AS n FROM task_group_view_node_orders WHERE node_key = ?`)
        .get("workspace-group-alpha")?.n,
      alphaBootstrap: database
        .prepare(`SELECT group_id FROM task_group_workspace_bootstraps WHERE workspace_key = ?`)
        .get(ALPHA)?.group_id,
    }));
    assert.equal(after.tasks, tasksBefore);
    assert.deepEqual(after.groups, [
      OFF_PEAK_DEFAULT_GROUP_ID,
      "task-group-user",
      "workspace-group-beta",
    ]);
    assert.deepEqual(after.betaMembers, ["alpha-3", "beta-1"]);
    assert.equal(after.alphaOrder, 0);
    assert.equal(after.alphaBootstrap, null);
    for (const taskId of ["alpha-1", "alpha-2"]) {
      const meta = await repo.getTaskMeta({ workspacePath: ALPHA, taskId });
      assert.equal(meta?.taskId, taskId);
    }
    assert.equal((await repo.listProjectMirrorTaskGroups()).collectionCount, 0);
  });
});

test("the Scheduled collection is read-only", async () => {
  await withFixture(async ({ path, repo }) => {
    await repo.syncTaskMeta({
      meta: taskMeta(ALPHA, "scheduled-1", { cronAutomationId: "automation-1" }),
    });
    await repo.syncTaskMeta({ meta: taskMeta(ALPHA, "manual-1") });
    await assert.rejects(repo.renameTaskGroup({ groupId: CRON_DEFAULT_GROUP_ID, title: "Mine" }));
    await assert.rejects(repo.deleteTaskGroup({ groupId: CRON_DEFAULT_GROUP_ID }));
    await assert.rejects(
      repo.setTaskGroupMembership({
        workspacePath: ALPHA,
        taskId: "manual-1",
        groupId: CRON_DEFAULT_GROUP_ID,
      }),
    );
    await assert.rejects(
      repo.setTaskGroupMembership({ workspacePath: ALPHA, taskId: "scheduled-1", groupId: null }),
    );
    await repo.applyGroupedTaskViewOrder({
      workspaceScopes: [{ workspacePath: ALPHA }],
      topLevelNodes: [
        { type: "group", groupId: CRON_DEFAULT_GROUP_ID },
        { type: "task", task: { workspacePath: ALPHA, taskId: "scheduled-1" } },
      ],
      groups: [
        {
          groupId: CRON_DEFAULT_GROUP_ID,
          taskRefs: [{ workspacePath: ALPHA, taskId: "manual-1" }],
        },
      ],
    });
    const members = withDatabase(path, (database) =>
      database
        .prepare(`SELECT task_id FROM task_group_members WHERE group_id = ? ORDER BY task_id`)
        .all(CRON_DEFAULT_GROUP_ID)
        .map((row) => row.task_id),
    );
    assert.deepEqual(members, ["scheduled-1"]);
  });
});

test("tasks move into and out of an ordinary collection without other changes", async () => {
  await withFixture(async ({ path, repo }) => {
    await seedTasks(repo);
    const collection = await repo.createTaskGroup({ title: "Release" });
    await repo.setTaskGroupMembership({ workspacePath: ALPHA, taskId: "alpha-1", groupId: collection.id });
    await repo.setTaskGroupMembership({ workspacePath: BETA, taskId: "beta-1", groupId: collection.id });
    const structure = await repo.queryGroupedTaskViewStructure({
      workspaceScopes: [{ workspacePath: ALPHA }, { workspacePath: BETA }],
    });
    assert.deepEqual(structure.members.map((member) => member.taskId).sort(), ["alpha-1", "beta-1"]);
    assert.ok(structure.members.every((member) => member.groupId === collection.id));
    await repo.setTaskGroupMembership({ workspacePath: ALPHA, taskId: "alpha-1", groupId: null });
    const remaining = withDatabase(path, (database) =>
      database
        .prepare(`SELECT task_id FROM task_group_members ORDER BY task_id`)
        .all()
        .map((row) => row.task_id),
    );
    assert.deepEqual(remaining, ["beta-1"]);
    assert.equal(
      (await repo.getTaskMeta({ workspacePath: ALPHA, taskId: "alpha-1" }))?.taskId,
      "alpha-1",
    );
  });
});
