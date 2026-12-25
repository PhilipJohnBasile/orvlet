// Row 3408 (specs/trajectory-time-travel-row3408.md, "Retry from a Git checkpoint"): a retry worktree
// starts at the checkpoint's HEAD and gets the checkpoint's exact files, even after later commits and
// edits in the source checkout, which stays untouched. Real temporary repositories, no network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const run = promisify(execFile);

/** A checkpoint commit made the way the Host does: a temporary index, never the user's. */
async function checkpoint(repo: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-checkpoint-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: "Orvlet", GIT_AUTHOR_EMAIL: "snapshot@orvlet.invalid", GIT_COMMITTER_NAME: "Orvlet", GIT_COMMITTER_EMAIL: "snapshot@orvlet.invalid" };
    const g = async (...args: string[]) => (await run("git", args, { cwd: repo, env })).stdout.trim();
    await g("read-tree", "HEAD");
    await g("add", "-A");
    const tree = await g("write-tree");
    return await g("commit-tree", tree, "-p", "HEAD", "-m", "Orvlet checkpoint (step)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const exists = (path: string) => lstat(path).then(() => true, () => false);
const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

test("row 3408: a retry worktree is the checkpoint exactly, started at its HEAD", async (t) => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-wt-checkpoint-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const repo = await initRepo(join(temp.path, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  const head = await commitFiles(repo, "initial", {
    // End-of-line conversion would change bytes on checkout; a checkpoint keeps exact bytes.
    ".gitattributes": "*.txt text eol=crlf\n",
    "tracked.txt": "T0\n",
    "gone.txt": "G\n",
    "old.txt": "R\n",
  });
  // The step: a shell edit, a deletion, a rename, new text and binary files.
  await writeFile(join(repo, "tracked.txt"), "T1 by sed\n");
  await run("rm", [join(repo, "gone.txt")]);
  await run("mv", [join(repo, "old.txt"), join(repo, "new.txt")]);
  await writeFile(join(repo, "added.txt"), "A\n");
  await writeFile(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 255]));
  const point = await checkpoint(repo);
  // Later: a commit and more edits in the source checkout.
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "later commit");
  await writeFile(join(repo, "tracked.txt"), "T2 later\n");
  const laterHead = await git(repo, "rev-parse", "HEAD");
  assert.notEqual(laterHead, head);
  const source = {
    head: laterHead,
    index: await sha(join(repo, ".git", "index")),
    status: await git(repo, "status", "--porcelain=v1"),
    refs: await git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
  };

  const service = createGitWorktreeService({ managedRoot: () => join(temp.path, "data", "worktrees") });
  const created = await service.create({ workspacePath: repo, taskId: "retry", baseRef: head, restoreTree: point, continuedFrom: { sessionId: "task_1", title: "Task", workspacePath: repo } });
  const wt = created.worktreePath;
  assert.equal(created.checkpointRestore?.status, "restored", JSON.stringify(created.checkpointRestore));
  assert.equal(await git(wt, "rev-parse", "HEAD"), head, "started at the checkpoint's HEAD, not the later commit");
  assert.equal(await git(wt, "diff", "--cached", "--name-only"), "", "the index stays at that HEAD");
  assert.deepEqual(await readFile(join(wt, "tracked.txt")), Buffer.from("T1 by sed\n"), "exact bytes, no end-of-line conversion");
  assert.equal(await exists(join(wt, "gone.txt")), false);
  assert.equal(await exists(join(wt, "old.txt")), false);
  assert.deepEqual(await readFile(join(wt, "new.txt")), Buffer.from("R\n"));
  assert.deepEqual(await readFile(join(wt, "added.txt")), Buffer.from("A\n"));
  assert.deepEqual(await readFile(join(wt, "bin.dat")), Buffer.from([0, 1, 2, 255]));
  assert.equal(created.checkpointRestore?.changedPaths, 6);
  // The source checkout is unchanged.
  assert.deepEqual(
    {
      head: await git(repo, "rev-parse", "HEAD"),
      index: await sha(join(repo, ".git", "index")),
      status: await git(repo, "status", "--porcelain=v1"),
      // The retry's own new branch is the only new ref.
      refs: (await git(repo, "for-each-ref", "--format=%(refname) %(objectname)"))
        .split("\n")
        .filter((line) => !line.startsWith(`refs/heads/${created.branch} `))
        .join("\n"),
    },
    source,
  );
  assert.equal(await readFile(join(repo, "tracked.txt"), "utf8"), "T2 later\n");
});

test("row 3408: a checkpoint retry is refused before anything is created when it cannot be exact", async (t) => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-wt-checkpoint-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const repo = await initRepo(join(temp.path, "repo"));
  const head = await commitFiles(repo, "initial", { "a.txt": "A\n" });
  const managedRoot = join(temp.path, "data", "worktrees");
  const service = createGitWorktreeService({ managedRoot: () => managedRoot });
  await assert.rejects(service.create({ workspacePath: repo, taskId: "r1", restoreTree: head }), /starts at the checkpoint's own base/u);
  await assert.rejects(
    service.create({ workspacePath: repo, taskId: "r2", baseRef: "HEAD", restoreTree: head, carryUncommittedChanges: true }),
    /starts at the checkpoint's own base/u,
  );
  await assert.rejects(
    service.create({ workspacePath: repo, taskId: "r3", baseRef: head, restoreTree: "0".repeat(40) }),
    /no longer in the repository/u,
  );
  await assert.rejects(service.create({ workspacePath: repo, taskId: "r4", baseRef: head, restoreTree: head }), /does not match its base/u);
  await assert.rejects(service.create({ workspacePath: repo, taskId: "r5", workspaceIdentity: "remote:1", baseRef: head, restoreTree: head }), /full local checkout/u);
  await writeFile(join(repo, ".env"), "SECRET=fixture-only\n");
  await assert.rejects(service.create({ workspacePath: repo, taskId: "r6", trajectoryRetry: true, carryUncommittedChanges: true }), /credentials/u);
  for (const id of ["r1", "r2", "r3", "r4", "r5", "r6"]) assert.equal(await exists(join(managedRoot, id)), false);
});

/**
 * A checkpoint kept the way the Host keeps it since verifier round 4: in Orvlet's own bare store, which
 * borrows the repository's objects through alternates and names the repository in its marker.
 */
async function storeCheckpoint(repo: string, storeDir: string, commonDir = join(repo, ".git")): Promise<string> {
  await run("git", ["init", "--bare", "-q", "--template=", storeDir], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  const userObjects = await realpath(join(repo, ".git", "objects"));
  await mkdir(join(storeDir, "objects", "info"), { recursive: true });
  await writeFile(join(storeDir, "objects", "info", "alternates"), `${userObjects}\n`);
  await writeFile(join(storeDir, "orvlet-checkpoint-store.json"), `${JSON.stringify({ version: 1, commonDir: await realpath(commonDir), userObjects, createdAt: Date.now() })}\n`);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-checkpoint-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
      GIT_OBJECT_DIRECTORY: join(storeDir, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: userObjects,
      GIT_AUTHOR_NAME: "Orvlet", GIT_AUTHOR_EMAIL: "snapshot@orvlet.invalid", GIT_COMMITTER_NAME: "Orvlet", GIT_COMMITTER_EMAIL: "snapshot@orvlet.invalid" };
    const g = async (...args: string[]) => (await run("git", args, { cwd: repo, env })).stdout.trim();
    await g("read-tree", "HEAD");
    await g("add", "-A");
    const tree = await g("write-tree");
    return await g("commit-tree", tree, "-p", "HEAD", "-m", "Orvlet checkpoint (step)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("row 3408: a checkpoint in Orvlet's own store restores through alternates and adds nothing to the repository", async (t) => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-wt-checkpoint-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const repo = await initRepo(join(temp.path, "repo"));
  const head = await commitFiles(repo, "initial", { "a.txt": "A0\n" });
  await writeFile(join(repo, "a.txt"), "A1 only in the checkpoint\n");
  await writeFile(join(repo, "new.txt"), "N only in the checkpoint\n");
  const storeRoot = join(temp.path, "data", "checkpoints");
  const id = createHash("sha256").update(await realpath(join(repo, ".git"))).digest("hex").slice(0, 24);
  const store = join(storeRoot, id + ".git");
  await mkdir(join(temp.path, "data", "checkpoints"), { recursive: true });
  const point = await storeCheckpoint(repo, store);
  await git(repo, "checkout", "--", "a.txt");
  await rm(join(repo, "new.txt"));
  await assert.rejects(git(repo, "cat-file", "-e", point), "the repository itself does not hold the checkpoint");
  const objects = await git(repo, "count-objects", "-v");

  const service = createGitWorktreeService({ managedRoot: () => join(temp.path, "data", "worktrees"), checkpointStoreRoot: storeRoot });
  await assert.rejects(service.create({ workspacePath: repo, taskId: "plain", baseRef: head, restoreTree: point }), /no longer in the repository/u);
  const created = await service.create({ workspacePath: repo, taskId: "retry", baseRef: head, restoreTree: point, restoreTreeStore: store });
  assert.equal(created.checkpointRestore?.status, "restored", JSON.stringify(created.checkpointRestore));
  assert.equal(await readFile(join(created.worktreePath, "a.txt"), "utf8"), "A1 only in the checkpoint\n");
  assert.equal(await readFile(join(created.worktreePath, "new.txt"), "utf8"), "N only in the checkpoint\n");
  await assert.rejects(git(repo, "cat-file", "-e", point), "restoring copied no checkpoint object into the repository");
  assert.equal(await git(repo, "count-objects", "-v"), objects);

  // A store made for another repository, or one that is gone, is refused before anything is created.
  const other = await initRepo(join(temp.path, "other"));
  await commitFiles(other, "initial", { "o.txt": "O\n" });
  const foreign = join(temp.path, "data", "checkpoints", "s2.git");
  const foreignPoint = await storeCheckpoint(other, foreign);
  const managed = join(temp.path, "data", "worktrees");
  await assert.rejects(
    service.create({ workspacePath: repo, taskId: "foreign", baseRef: head, restoreTree: foreignPoint, restoreTreeStore: foreign }),
    /no longer available/u,
  );
  await assert.rejects(
    service.create({ workspacePath: repo, taskId: "gone", baseRef: head, restoreTree: point, restoreTreeStore: join(temp.path, "missing.git") }),
    /no longer available/u,
  );
  for (const id of ["plain", "foreign", "gone"]) assert.equal(await exists(join(managed, id)), false);
});
