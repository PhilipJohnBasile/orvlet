// Run with: pnpm exec tsx --test packages/services/test/taskScratchRpc.row1681.test.ts
// Row 1681 (specs/task-scratch.md, "The agent's scratch folder" and "RPC and the Scratch section"):
// the CLI names the same folder as the Host, file tools may write there without the outside-the-
// project ask, and the task output service lists and promotes scratch files.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { taskScratchDirectory, taskScratchTaskKey, taskScratchWorkspaceHash } from "@orvlet/shared/task-scratch-node";
import { buildEnvInfoSection } from "../../../apps/orvlet-cli/packages/core/src/context/sections/env-info.ts";
import {
  ensureRuntimeTaskScratchDirectory,
  isInsideTaskScratchDirectory,
  resolveRuntimeTaskScratchDirectory,
  withTaskScratchExemption,
} from "../../../apps/orvlet-cli/packages/core/src/runtime/helpers/task-scratch.ts";
import { resolveExternalDirectoryTargets } from "../../../apps/orvlet-cli/packages/core/src/tool/executor/external-directory-permission.ts";
import { resolveArtifactTaskKey } from "../src/artifacts/artifactStore.ts";
import { createTaskOutputStore, workspaceOutputsKey } from "../src/task-outputs/taskOutputStore.ts";
import { taskScratchDir } from "../src/task-scratch/taskScratch.ts";
import { withTaskScratch } from "../src/task-scratch/taskScratchService.ts";

test("scratch writes stay out of the turn's change summary; project writes stay in it", async () => {
  const scratch = "/data/.orvlet/task-scratch/v1/abc/ses_1";
  assert.equal(isInsideTaskScratchDirectory(join(scratch, "notes.md"), scratch), true);
  assert.equal(isInsideTaskScratchDirectory(join(scratch, "deep", "a.json"), scratch), true);
  assert.equal(isInsideTaskScratchDirectory(`${scratch}-other/notes.md`, scratch), false);
  assert.equal(isInsideTaskScratchDirectory(join(scratch, "..", "ses_2", "x"), scratch), false);
  assert.equal(isInsideTaskScratchDirectory("/work/project/src/a.ts", scratch), false);
  assert.equal(isInsideTaskScratchDirectory("/work/project/src/a.ts", undefined), false);
  // The checkpoint loop in runtime/methods/tools.ts skips exactly these paths before recordTurnFileChange.
  const source = await readFile(new URL("../../../apps/orvlet-cli/packages/core/src/runtime/methods/tools.ts", import.meta.url), "utf8");
  assert.match(source, /if \(isInsideTaskScratchDirectory\(candidate\.filePath, scratchDirectory\)\) continue;\s*recordTurnFileChange/u);
});

test("the CLI's scratch keys are the Host's keys", () => {
  for (const key of ["/Users/me/project", "remote:box:/srv/app", " /padded/path "]) {
    assert.equal(taskScratchWorkspaceHash(key), workspaceOutputsKey(key));
  }
  for (const id of ["ses_01HZX", "a/b:c", "x".repeat(200)]) assert.equal(taskScratchTaskKey(id), resolveArtifactTaskKey(id));
  const root = "/data/.orvlet/task-scratch/v1";
  assert.equal(taskScratchDirectory(root, "/Users/me/project", "ses_1"), taskScratchDir({ rootDir: root, workspaceKey: "/Users/me/project", taskId: "ses_1" }));
});

test("main tasks get a scratch folder; child sessions and temporary chats do not", () => {
  const base = { workspaceRoot: "/w", sessionId: "ses_1", config: { taskScratchRoot: "/d/task-scratch/v1" } };
  assert.equal(resolveRuntimeTaskScratchDirectory(base), taskScratchDirectory("/d/task-scratch/v1", "/w", "ses_1"));
  assert.equal(resolveRuntimeTaskScratchDirectory({ ...base, config: { ...base.config, taskType: "subagent_child" } }), undefined);
  assert.equal(resolveRuntimeTaskScratchDirectory({ ...base, config: { ...base.config, ephemeral: true } }), undefined);
  assert.equal(resolveRuntimeTaskScratchDirectory({ ...base, config: {} }), undefined);
  // A workspace identity keys the folder, not the path.
  assert.equal(
    resolveRuntimeTaskScratchDirectory({ ...base, config: { ...base.config, workspaceIdentity: "remote:box" } }),
    taskScratchDirectory("/d/task-scratch/v1", "remote:box", "ses_1"),
  );
});

test("the environment section names the folder and its rule", () => {
  const section = buildEnvInfoSection({ cwd: "/w", platform: "darwin", shell: "zsh", osVersion: "x", nodeVersion: "v", scratchDirectory: "/d/scratch/ses_1" });
  assert.match(section.content, /Scratch folder for this task: \/d\/scratch\/ses_1/u);
  assert.match(section.content, /not deliverables/u);
  const without = buildEnvInfoSection({ cwd: "/w", platform: "darwin", shell: "zsh", osVersion: "x", nodeVersion: "v" });
  assert.doesNotMatch(without.content, /Scratch folder/u);
});

test("file tools write in the scratch folder without the outside-the-project ask", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-scratch-perm-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "project");
  await mkdir(workspace);
  const scratch = await ensureRuntimeTaskScratchDirectory(join(base, "data", "task-scratch", "v1", "w", "ses_1"));
  assert.ok(scratch);
  assert.equal(((await stat(scratch)).mode & 0o777).toString(8), "700");
  const elsewhere = join(base, "elsewhere");
  await mkdir(elsewhere);
  const fileSystemPort = {
    stat: async ({ path }: { path: string }) => ({ kind: (await stat(path)).isDirectory() ? "directory" : "file" }),
    realpath: async ({ path }: { path: string }) => path,
  };
  const deps = {
    fileSystemPort: fileSystemPort as never,
    getWorkingDirectory: () => workspace,
    getWorkspaceRoot: () => workspace,
    externalDirectoryExemptions: withTaskScratchExemption({ readWrite: [], readOnly: [] }, () => scratch),
  };
  assert.equal(await resolveExternalDirectoryTargets(deps, "Write", { file_path: join(scratch, "notes.md") }), undefined);
  const outside = await resolveExternalDirectoryTargets(deps, "Write", { file_path: join(elsewhere, "x.md") });
  assert.deepEqual(outside?.directories, [elsewhere]);
  // Without a scratch folder the same write asks.
  const noScratch = { ...deps, externalDirectoryExemptions: withTaskScratchExemption({ readWrite: [], readOnly: [] }, () => undefined) };
  assert.ok(await resolveExternalDirectoryTargets(noScratch, "Write", { file_path: join(scratch, "notes.md") }));
});

test("the task output service lists and promotes scratch files", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-scratch-rpc-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "project");
  await mkdir(workspace);
  const rootDir = join(base, "data", "task-scratch", "v1");
  const service = withTaskScratch(createTaskOutputStore({ rootDir: join(base, "data", "task-outputs", "v1") }), () => rootDir);
  const empty = await service.listTaskScratch({ workspaceKey: workspace, taskId: "ses_1" });
  assert.deepEqual(empty.files, []);
  const folder = taskScratchDirectory(rootDir, workspace, "ses_1");
  await mkdir(join(folder, "data"), { recursive: true });
  await writeFile(join(folder, "notes.md"), "# notes\n");
  await writeFile(join(folder, "data", "rows.csv"), "a,b\n");
  const listed = await service.listTaskScratch({ workspaceKey: workspace, taskId: "ses_1" });
  assert.equal(listed.folder, folder);
  assert.deepEqual(listed.files.map((file) => file.path).sort(), ["data/rows.csv", "notes.md"]);
  const promoted = await service.promoteTaskScratchFile({ workspaceKey: workspace, taskId: "ses_1", workspacePath: workspace, file: "notes.md" });
  assert.equal(promoted.path, "notes.md");
  assert.equal(await readFile(join(workspace, "notes.md"), "utf8"), "# notes\n");
  const again = await service.promoteTaskScratchFile({ workspaceKey: workspace, taskId: "ses_1", workspacePath: workspace, file: "notes.md" });
  assert.equal(again.path, "notes-2.md");
  await assert.rejects(() => service.promoteTaskScratchFile({ workspaceKey: workspace, taskId: "ses_1", workspacePath: workspace, file: "../../../../etc/hosts" }));
  // Another task's folder is not this task's.
  assert.deepEqual((await service.listTaskScratch({ workspaceKey: workspace, taskId: "ses_2" })).files, []);
});
