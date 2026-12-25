// Rows 1742, 1766 and 1879 (specs/worktrees.md): `.worktreeinclude` copies only Git-ignored files,
// a new worktree can start from a chosen branch or from the checkout's exact uncommitted state, and
// the "Start new worktrees from" and "Sparse checkout paths" settings. Real temporary repositories;
// the only remote is a local bare repository, so nothing touches the network.
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseWorktreeSparsePaths, validateWorktreeSparsePath, validateWorktreeSparsePaths } from "@orvlet/shared";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import {
  commitFiles,
  git,
  gitFails,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
} from "./fixtures/gitRepoFixture.js";

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

async function fixture(t: test.TestContext) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-wt-base-sparse-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const repo = await initRepo(join(temp.path, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", {
    ".gitignore": ".env.local\nconfig/*.local.json\nlinks/\n",
    "root.txt": "root\n",
    "packages/app/index.ts": "app\n",
    "packages/shared/index.ts": "shared\n",
    "packages/other/index.ts": "other\n",
    "docs/readme.md": "docs\n",
  });
  const managedRoot = join(temp.path, "data", "worktrees");
  return { base: temp.path, repo, managedRoot };
}

test("row 1742: .worktreeinclude copies only ignored regular files and never overwrites", async (t) => {
  const { base, repo, managedRoot } = await fixture(t);
  // A branch that tracks a file the main checkout ignores: its worktree already has that file.
  await git(repo, "switch", "-q", "-c", "tracks-config");
  await mkdir(join(repo, "config"), { recursive: true });
  await writeFile(join(repo, "config", "app.local.json"), '{"from":"branch"}\n');
  await git(repo, "add", "-f", "config/app.local.json");
  await git(repo, "commit", "-q", "-m", "track config");
  await git(repo, "switch", "-q", "main");
  await mkdir(join(repo, "config"), { recursive: true });
  await writeFile(join(repo, "config", "app.local.json"), '{"from":"parent"}\n');
  await writeFile(join(repo, ".env.local"), "TOKEN=local\n");
  await writeFile(join(repo, "notes.local.txt"), "untracked but not ignored\n");
  await mkdir(join(repo, "links"), { recursive: true });
  await writeFile(join(base, "outside.txt"), "outside\n");
  await symlink(join(base, "outside.txt"), join(repo, "links", "outside.txt"));
  await writeFile(join(repo, ".worktreeinclude"), ".env.local\nnotes.local.txt\nlinks/*\nconfig/*.local.json\n");
  const service = createGitWorktreeService({ managedRoot: () => managedRoot });

  const created = await service.create({ workspacePath: repo, taskId: "include", copyIncludedFiles: true });
  assert.deepEqual([...created.copiedFiles].sort(), [".env.local", "config/app.local.json"]);
  assert.equal(await readFile(join(created.worktreePath, ".env.local"), "utf8"), "TOKEN=local\n");
  assert.equal(await exists(join(created.worktreePath, "notes.local.txt")), false, "not ignored: not copied");
  assert.equal(await exists(join(created.worktreePath, "links", "outside.txt")), false, "symlink: not copied");
  assert.deepEqual(
    (created.includeNotices ?? []).map((notice) => notice.entry).sort(),
    ["links/outside.txt", "notes.local.txt"],
  );
  assert.deepEqual(created.skippedIncludes, []);
  assert.equal((await service.getReadiness({ workspacePath: created.worktreePath }))?.phase, "ready");

  // The branch's worktree already has config/app.local.json from Git: it is left as it is.
  const fromBranch = await service.create({
    workspacePath: repo,
    taskId: "include-existing",
    baseRef: "tracks-config",
    copyIncludedFiles: true,
  });
  assert.equal(await readFile(join(fromBranch.worktreePath, "config", "app.local.json"), "utf8"), '{"from":"branch"}\n');
  assert.ok(
    fromBranch.includeNotices?.some(
      (notice) => notice.entry === "config/app.local.json" && /not overwritten/.test(notice.reason),
    ),
  );
  assert.equal(fromBranch.copiedFiles.includes("config/app.local.json"), false);
  assert.equal((await service.getReadiness({ workspacePath: fromBranch.worktreePath }))?.phase, "ready");
});

test("row 1766: start from a chosen branch, or from the current branch with its uncommitted changes", async (t) => {
  const { repo, managedRoot } = await fixture(t);
  const featureCommit = await commitFiles(repo, "feature work", { "feature.txt": "feature\n" });
  await git(repo, "branch", "-q", "feature");
  await git(repo, "reset", "-q", "--hard", "HEAD~1");
  const mainCommit = await git(repo, "rev-parse", "HEAD");
  const service = createGitWorktreeService({ managedRoot: () => managedRoot });

  const fromFeature = await service.create({ workspacePath: repo, taskId: "from-feature", baseRef: "feature" });
  assert.equal(fromFeature.baseCommit, featureCommit);
  assert.equal(await git(fromFeature.worktreePath, "rev-parse", "HEAD"), featureCommit);
  assert.deepEqual(fromFeature.baseSelection, { source: "request", ref: "feature" });

  // Uncommitted state of the current branch: staged, unstaged and untracked.
  await writeFile(join(repo, "root.txt"), "staged\n");
  await git(repo, "add", "root.txt");
  await writeFile(join(repo, "packages", "app", "index.ts"), "unstaged\n");
  await writeFile(join(repo, "scratch.txt"), "untracked\n");
  const carried = await service.create({
    workspacePath: repo,
    taskId: "carry",
    baseRef: "HEAD",
    carryUncommittedChanges: true,
  });
  assert.equal(carried.carriedChanges?.status, "carried");
  assert.equal(await git(carried.worktreePath, "rev-parse", "HEAD"), mainCommit);
  assert.equal(await git(carried.worktreePath, "diff", "--cached", "--name-only"), "root.txt");
  assert.equal(await git(carried.worktreePath, "diff", "--name-only"), "packages/app/index.ts");
  assert.equal(await readFile(join(carried.worktreePath, "scratch.txt"), "utf8"), "untracked\n");
  // The source checkout keeps its changes.
  assert.equal(await git(repo, "diff", "--cached", "--name-only"), "root.txt");
  assert.equal(await readFile(join(repo, "scratch.txt"), "utf8"), "untracked\n");
  // Carrying to another branch is refused before anything is created.
  await assert.rejects(
    service.create({ workspacePath: repo, taskId: "carry-other", baseRef: "feature", carryUncommittedChanges: true }),
    /only be brought to a worktree that starts at HEAD/,
  );
  assert.equal(await exists(join(managedRoot, "carry-other")), false);
});

test("row 1879: new worktrees start from the remote default branch or HEAD by setting", async (t) => {
  const { base, repo, managedRoot } = await fixture(t);
  const origin = join(base, "origin.git");
  await git(base, "init", "-q", "--bare", "-b", "main", origin);
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-q", "origin", "main");
  await git(repo, "fetch", "-q", "origin");
  await git(repo, "remote", "set-head", "origin", "main");
  const remoteCommit = await git(repo, "rev-parse", "origin/main");
  const localCommit = await commitFiles(repo, "local only", { "local.txt": "local\n" });
  assert.notEqual(localCommit, remoteCommit);

  let baseRefSetting: "head" | "remote-default" = "remote-default";
  const service = createGitWorktreeService({
    managedRoot: () => managedRoot,
    preferences: async () => ({ baseRef: baseRefSetting }),
  });
  const fromRemote = await service.create({ workspacePath: repo, taskId: "remote-default" });
  assert.equal(fromRemote.baseCommit, remoteCommit);
  assert.deepEqual(fromRemote.baseSelection, { source: "remote-default", ref: "origin/main" });
  assert.equal(fromRemote.metadata.baseRef, "origin/main");
  assert.equal(await exists(join(fromRemote.worktreePath, "local.txt")), false);

  // A named base wins over the setting; a continuation and a carry keep HEAD.
  const named = await service.create({ workspacePath: repo, taskId: "named", baseRef: "HEAD" });
  assert.equal(named.baseCommit, localCommit);
  const continuation = await service.create({
    workspacePath: repo,
    taskId: "continued",
    continuedFrom: { sessionId: "s1", title: "Earlier", workspacePath: repo },
  });
  assert.equal(continuation.baseCommit, localCommit);

  baseRefSetting = "head";
  const fromHead = await service.create({ workspacePath: repo, taskId: "head" });
  assert.equal(fromHead.baseCommit, localCommit);
  assert.deepEqual(fromHead.baseSelection, { source: "head", ref: "HEAD" });

  // Without a known remote HEAD the worktree starts at HEAD and says why.
  baseRefSetting = "remote-default";
  await git(repo, "remote", "set-head", "origin", "--delete");
  const fallback = await service.create({ workspacePath: repo, taskId: "fallback" });
  assert.equal(fallback.baseCommit, localCommit);
  assert.equal(fallback.baseSelection?.source, "head");
  assert.match(fallback.baseSelection?.message ?? "", /No remote default branch/);
});

test("row 1879: sparse checkout paths check out only the chosen directories in the new worktree", async (t) => {
  const { repo, managedRoot } = await fixture(t);
  let sparsePaths: string[] = ["packages/app", "packages/shared"];
  const service = createGitWorktreeService({
    managedRoot: () => managedRoot,
    preferences: async () => ({ sparsePaths }),
  });
  const sparse = await service.create({ workspacePath: repo, taskId: "sparse" });
  assert.equal(sparse.sparseCheckout?.status, "applied");
  assert.deepEqual(sparse.metadata.sparsePaths, ["packages/app", "packages/shared"]);
  assert.equal(await readFile(join(sparse.worktreePath, "root.txt"), "utf8"), "root\n");
  assert.equal(await readFile(join(sparse.worktreePath, "packages", "app", "index.ts"), "utf8"), "app\n");
  assert.equal((await stat(join(sparse.worktreePath, "packages", "shared", "index.ts"))).isFile(), true);
  assert.equal(await exists(join(sparse.worktreePath, "packages", "other")), false);
  assert.equal(await exists(join(sparse.worktreePath, "docs")), false);
  assert.equal(await git(sparse.worktreePath, "status", "--porcelain"), "");
  assert.equal(await git(sparse.worktreePath, "sparse-checkout", "list"), "packages/app\npackages/shared");
  assert.equal(await git(sparse.worktreePath, "rev-parse", "HEAD"), await git(repo, "rev-parse", "HEAD"));
  // The parent checkout stays full.
  assert.equal(await readFile(join(repo, "docs", "readme.md"), "utf8"), "docs\n");
  assert.match(await gitFails(repo, "sparse-checkout", "list"), /not sparse/);
  assert.equal(
    (await git(repo, "worktree", "list", "--porcelain")).includes(await realpath(sparse.worktreePath)),
    true,
  );

  // The dialog's "Sparse checkout" unchecked, and a carry, create a full checkout.
  const full = await service.create({ workspacePath: repo, taskId: "full", sparseCheckoutDisabled: true });
  assert.equal(full.sparseCheckout?.status, "skipped");
  assert.equal(await readFile(join(full.worktreePath, "docs", "readme.md"), "utf8"), "docs\n");
  await writeFile(join(repo, "root.txt"), "changed\n");
  const carried = await service.create({ workspacePath: repo, taskId: "carry", baseRef: "HEAD", carryUncommittedChanges: true });
  assert.equal(carried.sparseCheckout?.status, "skipped");
  assert.equal(await readFile(join(carried.worktreePath, "docs", "readme.md"), "utf8"), "docs\n");
  assert.equal(await readFile(join(carried.worktreePath, "root.txt"), "utf8"), "changed\n");

  // A stored list with an invalid path is dropped as a whole.
  sparsePaths = ["packages/app", "../outside"];
  const invalid = await service.create({ workspacePath: repo, taskId: "invalid" });
  assert.equal(invalid.sparseCheckout, undefined);
  assert.equal(await readFile(join(invalid.worktreePath, "docs", "readme.md"), "utf8"), "docs\n");
});

test("row 1879: sparse path validation", () => {
  assert.deepEqual(parseWorktreeSparsePaths(" packages/app/ \n\npackages/app\r\ndocs\n"), ["packages/app", "docs"]);
  assert.equal(validateWorktreeSparsePath("packages/app"), null);
  assert.match(validateWorktreeSparsePath("/abs") ?? "", /relative/);
  assert.match(validateWorktreeSparsePath("a/../b") ?? "", /not allowed/);
  assert.match(validateWorktreeSparsePath("src/*") ?? "", /patterns/);
  assert.match(validateWorktreeSparsePath("-x") ?? "", /start with/);
  assert.match(validateWorktreeSparsePath(".git") ?? "", /Git directory/);
  assert.match(validateWorktreeSparsePaths(Array.from({ length: 51 }, (_, i) => `d${i}`)) ?? "", /at most 50/);
});
