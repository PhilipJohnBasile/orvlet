// Run with: pnpm exec tsx --test packages/services/test/taskScratch.row1681.test.ts
// Row 1681 (specs/task-scratch.md): scratch writes are not outputs, a deliverable still is,
// promote copies into the workspace without overwriting, and removal stays in the task's folder.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deriveTaskOutputs } from "../src/task-outputs/deriveTaskOutputs.ts";
import { createTaskOutputStore } from "../src/task-outputs/taskOutputStore.ts";
import {
  ensureTaskScratchDir,
  isTaskScratchPath,
  listTaskScratchFiles,
  promoteTaskScratchFile,
  removeTaskScratchDir,
  taskScratchDir,
} from "../src/task-scratch/taskScratch.ts";

const write = (callId: string, path: string) => ({
  parts: [{ type: "tool", callId, tool: "Write", state: { status: "completed", input: { file_path: path }, completedAt: 1 } }],
});

async function fixture(t: test.TestContext) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-scratch-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "project");
  await mkdir(workspace);
  return { base, workspace, rootDir: join(base, "data", "task-scratch", "v1") };
}

test("the folder is per workspace key and task; two workspaces never share one", () => {
  const a = taskScratchDir({ rootDir: "/data", workspaceKey: "/p", taskId: "t1" });
  assert.notEqual(a, taskScratchDir({ rootDir: "/data", workspaceKey: "ssh:host:/p", taskId: "t1" }));
  assert.notEqual(a, taskScratchDir({ rootDir: "/data", workspaceKey: "/p", taskId: "t2" }));
  assert.equal(isTaskScratchPath(`${a}/notes.md`, a), true);
  assert.equal(isTaskScratchPath(`${a}/../x.md`, a), false);
  assert.equal(isTaskScratchPath(a, a), false);
});

test("a scratch note is not an output while the deliverable is", async (t) => {
  const { workspace, rootDir, base } = await fixture(t);
  const scratch = taskScratchDir({ rootDir, workspaceKey: workspace, taskId: "task-1" });
  const messages = [write("c1", `${scratch}/notes.md`), write("c2", `${workspace}/report.md`)];
  assert.deepEqual(deriveTaskOutputs(messages, workspace, { scratchDir: scratch }).map((o) => o.path), ["report.md"]);
  // Without the folder known, the note would have been listed (the behaviour before this row).
  assert.equal(deriveTaskOutputs(messages, workspace).length, 2);
  const store = createTaskOutputStore({
    rootDir: join(base, "data", "task-outputs", "v1"),
    scratchDirFor: (workspaceKey, taskId) => taskScratchDir({ rootDir, workspaceKey, taskId }),
  });
  await store.syncFromTranscript({ workspaceKey: workspace, workspacePath: workspace, taskId: "task-1", title: "T", messages });
  const record = await store.listTaskOutputs({ workspaceKey: workspace, taskId: "task-1" });
  assert.deepEqual(record?.outputs.map((o) => o.path), ["report.md"]);
});

test("listing, promote without overwrite, refusals, and removal", async (t) => {
  const { workspace, rootDir, base } = await fixture(t);
  const scope = { rootDir, workspaceKey: workspace, taskId: "task-1" };
  const dir = await ensureTaskScratchDir(scope);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  await writeFile(join(dir, "notes.md"), "# notes\n");
  await mkdir(join(dir, "sub"));
  await writeFile(join(dir, "sub", "data.csv"), "a,b\n");
  await writeFile(join(base, "outside.txt"), "secret\n");
  await symlink(join(base, "outside.txt"), join(dir, "link.txt"));
  const listed = (await listTaskScratchFiles(scope)).map((file) => file.path).sort();
  assert.deepEqual(listed, ["notes.md", "sub/data.csv"]);

  assert.deepEqual(await promoteTaskScratchFile({ ...scope, file: "notes.md", workspacePath: workspace }), { path: "notes.md" });
  assert.deepEqual(await promoteTaskScratchFile({ ...scope, file: "notes.md", workspacePath: workspace }), { path: "notes-2.md" });
  assert.equal(await readFile(join(workspace, "notes-2.md"), "utf8"), "# notes\n");
  await assert.rejects(promoteTaskScratchFile({ ...scope, file: "link.txt", workspacePath: workspace }), /regular file/u);
  await assert.rejects(promoteTaskScratchFile({ ...scope, file: "../../../outside.txt", workspacePath: workspace }), /scratch folder/u);
  await assert.rejects(
    promoteTaskScratchFile({ ...scope, file: "notes.md", workspacePath: workspace, destination: "../escape.md" }),
    /outside the workspace/u,
  );

  const other = { ...scope, taskId: "task-2" };
  await ensureTaskScratchDir(other);
  await removeTaskScratchDir(scope);
  await assert.rejects(stat(dir));
  assert.ok(await stat(taskScratchDir(other)));
  assert.equal(await readFile(join(base, "outside.txt"), "utf8"), "secret\n");
});
