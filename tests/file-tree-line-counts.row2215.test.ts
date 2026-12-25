// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/file-tree-line-counts.row2215.test.ts
// Row 2215: the Files pane's Changed mode shows each changed file's +/− line counts. Counts are
// summed over the staged and unstaged records of the same file, keyed by the same normalized
// path the status map uses, and are loaded from the same git refresh the tree already performs
// against a real repository.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitService } from "../packages/services/src/git/gitService.ts";
import { loadWorkspaceFileTreeGitStatus } from "../packages/ui/src/workspace-file-tree/gitStatus.ts";
import {
  buildWorkspaceFileLineCountsByPath,
  getWorkspaceFileLineCounts,
} from "../packages/ui/src/workspace-file-tree/model.ts";

const exec = promisify(execFile);

test("line counts sum the staged and unstaged records of one file", () => {
  const counts = buildWorkspaceFileLineCountsByPath([
    { path: "/repo/a.ts", added: 3, removed: 1 },
    { path: "/repo/a.ts", added: 2, removed: 4 },
    { path: "/repo/b.ts", added: 7, removed: 0 },
  ]);
  assert.deepEqual(getWorkspaceFileLineCounts(counts, "/repo/a.ts"), { added: 5, removed: 5 });
  assert.deepEqual(getWorkspaceFileLineCounts(counts, "/repo/b.ts"), { added: 7, removed: 0 });
  assert.equal(getWorkspaceFileLineCounts(counts, "/repo/clean.ts"), null);
});

test("a backslash-spelled path resolves to the same counts", () => {
  const counts = buildWorkspaceFileLineCountsByPath([
    { path: "/repo/src/a.ts", added: 1, removed: 0 },
  ]);
  assert.deepEqual(getWorkspaceFileLineCounts(counts, "/repo\\src\\a.ts"), {
    added: 1,
    removed: 0,
  });
});

test("the tree's git loader reports real-repository line counts", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row2215-")));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await exec("git", ["init", "-q"], { cwd: root });
  await exec("git", ["config", "user.email", "test@orvlet.invalid"], { cwd: root });
  await exec("git", ["config", "user.name", "Orvlet Test"], { cwd: root });
  const file = join(root, "note.txt");
  await writeFile(file, "one\ntwo\nthree\n");
  await exec("git", ["add", "-A"], { cwd: root });
  await exec("git", ["commit", "-qm", "base"], { cwd: root });
  await writeFile(file, "one\nTWO\nthree\nfour\n");

  const state = await loadWorkspaceFileTreeGitStatus({
    gitService: createGitService(),
    workspacePath: root,
  });
  assert.equal(state.available, true);
  assert.deepEqual(getWorkspaceFileLineCounts(state.lineCountsByPath, file), {
    added: 2,
    removed: 1,
  });
});
