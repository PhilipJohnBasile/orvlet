// specs/nested-collections.md: a collection inside another collection, one level, stored in the task index.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CRON_DEFAULT_GROUP_ID } from "@orvlet/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const scope = [{ workspacePath: "/work/project" }];

async function withRepo(run: (repo: TaskIndexRepo, path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-group-parents-"));
  const path = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(path);
  try {
    await run(repo, path);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a collection can be put inside another and taken out; the structure lists the nesting", async () => {
  await withRepo(async (repo) => {
    const work = await repo.createTaskGroup({ title: "Work" });
    const client = await repo.createTaskGroup({ title: "Client A" });
    assert.deepEqual((await repo.queryGroupedTaskViewStructure({ workspaceScopes: scope })).groupParents, []);
    assert.deepEqual(await repo.setTaskGroupParent({ groupId: client.id, parentGroupId: work.id }), { groupId: client.id, parentGroupId: work.id });
    assert.deepEqual((await repo.queryGroupedTaskViewStructure({ workspaceScopes: scope })).groupParents, [{ groupId: client.id, parentGroupId: work.id }]);
    await repo.setTaskGroupParent({ groupId: client.id, parentGroupId: null });
    assert.deepEqual((await repo.queryGroupedTaskViewStructure({ workspaceScopes: scope })).groupParents, []);
  });
});

test("one level only: no self, no grandchildren, no parent that has a parent, no system collection", async () => {
  await withRepo(async (repo) => {
    const a = await repo.createTaskGroup({ title: "A" });
    const b = await repo.createTaskGroup({ title: "B" });
    const c = await repo.createTaskGroup({ title: "C" });
    await assert.rejects(repo.setTaskGroupParent({ groupId: a.id, parentGroupId: a.id }), /inside itself/u);
    await repo.setTaskGroupParent({ groupId: b.id, parentGroupId: a.id });
    await assert.rejects(repo.setTaskGroupParent({ groupId: c.id, parentGroupId: b.id }), /already inside another one/u);
    await assert.rejects(repo.setTaskGroupParent({ groupId: a.id, parentGroupId: c.id }), /already holds other collections/u);
    await assert.rejects(repo.setTaskGroupParent({ groupId: c.id, parentGroupId: CRON_DEFAULT_GROUP_ID }), /Scheduled|cannot/iu);
    await assert.rejects(repo.setTaskGroupParent({ groupId: "task-group-missing", parentGroupId: a.id }), /no longer exists/u);
    await assert.rejects(repo.setTaskGroupParent({ groupId: c.id, parentGroupId: "task-group-missing" }), /no longer exists/u);
    // Moving a child to another parent replaces its parent.
    await repo.setTaskGroupParent({ groupId: b.id, parentGroupId: c.id });
    assert.deepEqual((await repo.queryGroupedTaskViewStructure({ workspaceScopes: scope })).groupParents, [{ groupId: b.id, parentGroupId: c.id }]);
  });
});

test("deleting a parent frees its children; deleting a child drops its row; the nesting survives reopening", async () => {
  await withRepo(async (repo, path) => {
    const parent = await repo.createTaskGroup({ title: "Parent" });
    const keep = await repo.createTaskGroup({ title: "Keep" });
    const gone = await repo.createTaskGroup({ title: "Gone" });
    await repo.setTaskGroupParent({ groupId: keep.id, parentGroupId: parent.id });
    await repo.setTaskGroupParent({ groupId: gone.id, parentGroupId: parent.id });
    repo.close();
    const reopened = new TaskIndexRepo(path);
    try {
      assert.equal((await reopened.queryGroupedTaskViewStructure({ workspaceScopes: scope })).groupParents.length, 2, "the nesting survives reopening");
      await reopened.deleteTaskGroup({ groupId: gone.id });
      assert.deepEqual((await reopened.queryGroupedTaskViewStructure({ workspaceScopes: scope })).groupParents, [{ groupId: keep.id, parentGroupId: parent.id }]);
      await reopened.deleteTaskGroup({ groupId: parent.id });
      const after = await reopened.queryGroupedTaskViewStructure({ workspaceScopes: scope });
      assert.deepEqual(after.groupParents, []);
      assert.ok(after.groups.some((group) => group.id === keep.id), "the child collection survives as a top-level one");
    } finally {
      reopened.close();
    }
  });
});
