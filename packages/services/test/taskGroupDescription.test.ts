// Collection descriptions (specs/project-classification.md): the tasks database migration, setting
// and clearing a description, Scheduled refused, and the description in the grouped structure.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CRON_DEFAULT_GROUP_ID } from "@orvlet/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

test("a collection keeps a trimmed one-line description; empty clears it; Scheduled is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-group-description-"));
  const path = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(path);
  try {
    await repo.ensureReady();
    const group = await repo.createTaskGroup({ title: "Parser work" });
    assert.equal(group.description, undefined);
    const described = await repo.setTaskGroupDescription({
      groupId: group.id,
      description: `  Everything about the\n parser and its ${"tests ".repeat(60)}`,
    });
    assert.equal(described.description?.startsWith("Everything about the parser and its tests"), true);
    assert.equal(described.description?.length, 200);
    const structure = await repo.queryGroupedTaskViewStructure({ workspaceScopes: [{ workspacePath: "/example/alpha" }] });
    assert.equal(structure.groups.find((entry) => entry.id === group.id)?.description, described.description);
    const cleared = await repo.setTaskGroupDescription({ groupId: group.id, description: "   " });
    assert.equal(cleared.description, undefined);
    await assert.rejects(repo.setTaskGroupDescription({ groupId: CRON_DEFAULT_GROUP_ID, description: "x" }));
    await assert.rejects(repo.setTaskGroupDescription({ groupId: "task-group-missing", description: "x" }), /does not exist/);
    // Renaming keeps the description.
    await repo.setTaskGroupDescription({ groupId: group.id, description: "Kept" });
    const renamed = await repo.renameTaskGroup({ groupId: group.id, title: "Parser" });
    assert.equal(renamed.description, "Kept");
  } finally {
    repo.close();
  }
  const database = new DatabaseSync(path);
  try {
    const applied = database.prepare("SELECT id FROM tasks_schema_migration WHERE id = '0012_task_group_description'").get();
    assert.ok(applied, "the migration is recorded");
    const columns = database.prepare("PRAGMA table_info(task_groups)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "description"));
  } finally {
    database.close();
    await rm(dir, { recursive: true, force: true });
  }
});
