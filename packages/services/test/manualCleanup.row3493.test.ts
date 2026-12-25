// Disposable worktrees and the same Host service as the Git pane. No user checkout participates.
import assert from "node:assert/strict";
import { cp, lstat, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitWorktreeService, type GitWorktreeServiceOptions } from "../src/git/worktreeService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

async function setup(t: test.TestContext, options: GitWorktreeServiceOptions = {}) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-reviewed-cleanup-");
  t.after(async () => { restore(); await temp.cleanup(); });
  const repo = await initRepo(join(temp.path, "source"));
  await commitFiles(repo, "initial", { "data.txt": "saved\n", ".gitignore": "*.bin\n" });
  const service = createGitWorktreeService({ managedRoot: () => join(temp.path, "managed"), ...options });
  const create = async (taskId: string) => (await service.create({ workspacePath: repo, title: taskId, taskId })).worktreePath;
  const args = { workspacePath: repo, olderThanDays: 1, ignoreAge: true };
  const list = () => service.listCleanupCandidates(args);
  return { repo, create, list, service, args };
}

test("cleanup cannot follow a selected path onto an unselected checkout", async (t) => {
  const { create, list, service, args } = await setup(t);
  const original = await create("original");
  const other = await create("unselected");
  const { candidates } = await list();
  assert.deepEqual(candidates.map((entry) => entry.path).sort(), [original, other].sort());
  await rename(original, original + ".saved");
  await symlink(other, original);
  const result = await service.cleanup({ ...args, worktreePaths: [original] });
  assert.deepEqual(result.removed, []);
  assert.equal(result.skipped[0]?.path, original);
  assert.ok((await lstat(original)).isSymbolicLink());
  for (const path of [original + ".saved", other]) assert.equal(await readFile(join(path, "data.txt"), "utf8"), "saved\n");
});

test("an eligible checkout with changed identity needs a new review", async (t) => {
  const { create, list, service, args } = await setup(t);
  const path = await create("reviewed");
  const { candidates } = await list();
  assert.equal(candidates.length, 1);
  await git(path, "switch", "-c", "replacement");
  assert.equal((await list()).candidates.length, 1);
  const result = await service.cleanup({ ...args, worktreePaths: [path], reviewed: candidates });
  assert.deepEqual(result.removed, []);
  assert.equal(result.skipped[0]?.path, path);
  assert.equal((await git(path, "branch", "--show-current")).trim(), "replacement");
});

test("a live owner or unavailable activity reader protects a previously idle checkout", async (t) => {
  let busy = false;
  let missing = false;
  const { create, list, service, args } = await setup(t, {
    liveWorktreePaths: async (paths) => {
      if (missing) throw new Error("Activity unavailable");
      return busy ? paths : [];
    },
  });
  const path = await create("now-active");
  const { candidates } = await list();
  assert.equal(candidates.length, 1);
  busy = true;
  for (const failed of [false, true]) {
    missing = failed;
    assert.equal((await list()).candidates.length, 0);
    const result = await service.cleanup({ ...args, worktreePaths: [path], reviewed: candidates });
    assert.deepEqual(result.removed, []);
    assert.equal(result.skipped[0]?.path, path);
  }
  assert.equal(await readFile(join(path, "data.txt"), "utf8"), "saved\n");
});

test("a cleanup hook creating ignored user data or starting a task stops the removal", async (t) => {
  const active = new Set<string>();
  let mode = "file";
  let attempts = 0;
  const { create, list, service, args } = await setup(t, {
    liveWorktreePaths: async (paths) => paths.filter((path) => active.has(path)),
    environmentHooks: {
      runWorktreeSetup: async () => ({ status: "not-configured" }),
      runWorktreeCleanup: async ({ worktreePath }) => {
        attempts++;
        if (mode === "file") await writeFile(join(worktreePath, "preserve.bin"), "important");
        else active.add(worktreePath);
        return { status: "not-configured" };
      },
      waitForRun: async () => { throw new Error("Unexpected run"); },
    },
  });
  for (mode of ["file", "task"]) {
    const path = await create(mode);
    const { candidates } = await list();
    assert.equal(candidates.length, 1);
    const result = await service.cleanup({ ...args, worktreePaths: [path], reviewed: candidates });
    assert.deepEqual(result.removed, []);
    assert.equal(await readFile(join(path, "data.txt"), "utf8"), "saved\n");
    if (mode === "file") assert.equal(await readFile(join(path, "preserve.bin"), "utf8"), "important");
  }
  assert.equal(attempts, 2);
});

test("a copied folder at the same Git path and commit cannot inherit a prior selection", async (t) => {
  const { create, list, service, args } = await setup(t);
  const path = await create("replaced");
  const { candidates } = await list();
  const reviewed = candidates[0]!;
  assert.match(reviewed.reviewStamp ?? "", /^[0-9a-f]{64}$/u);
  await rename(path, path + ".previous");
  await cp(path + ".previous", path, { recursive: true });
  const current = (await list()).candidates[0]!;
  assert.equal(reviewed.headSha, current.headSha);
  assert.equal(reviewed.branch, current.branch);
  assert.notEqual(reviewed.reviewStamp, current.reviewStamp);
  for (const selection of [[reviewed], [], [current, current], [{ path }]]) {
    const result = await service.cleanup({ ...args, worktreePaths: [path], reviewed: selection });
    assert.equal(result.skipped[0]?.path, path);
    assert.deepEqual(result.removed, []);
  }
  assert.equal(await readFile(join(path, "data.txt"), "utf8"), "saved\n");
});

test("a reviewed removal keeps unrelated prunable registrations and branch tips", async (t) => {
  const { repo, create, list, service, args } = await setup(t);
  const path = await create("selected");
  const missing = await create("missing");
  const { candidates } = await list();
  const confirmed = candidates.find((item) => item.path === path)!;
  await rename(missing, missing + ".moved");
  const result = await service.cleanup({ ...args, worktreePaths: [path, path], reviewed: [confirmed] });
  assert.deepEqual(result, { removed: [path], skipped: [], failed: [] });
  assert.ok((await git(repo, "worktree", "list", "--porcelain")).includes("worktree " + missing));
  assert.equal((await git(repo, "rev-parse", "refs/heads/" + confirmed.branch)).trim(), confirmed.headSha);
});
