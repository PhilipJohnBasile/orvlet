// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/git-step-checkpoint-port.test.ts
// Row 3408 (specs/trajectory-time-travel-row3408.md, "Git step checkpoints"): the Host's checkpoint
// port on real repositories. Untracked, deleted, renamed, binary and large files, submodules, ignored
// files and folders outside Git; the user's HEAD, branch, refs, index, stash, objects, `git log --all` and
// working tree stay byte-identical and no hook runs. Checkpoint objects and refs live only in Orvlet's own
// store, which borrows the user's objects through alternates ("Where checkpoints are kept").
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createTurnWorktreeTreePort } from "../src/orvlet-protocol/turn-worktree-tree-port.ts";
import { deleteCheckpointRefs, listCheckpointRefs } from "../src/orvlet-protocol/git-step-checkpoint-files.ts";

const run = promisify(execFile);
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  // The test's own reads (status) must not refresh the index they compare.
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  // Local submodule clones in the fixture only.
  GIT_ALLOW_PROTOCOL: "file",
};
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: ENV, maxBuffer: 64 * 1024 * 1024 })).stdout;

async function userState(root: string): Promise<Record<string, string>> {
  const refs = await git(root, "for-each-ref", "--format=%(refname) %(objectname)");
  const hash = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
  return {
    head: (await git(root, "rev-parse", "HEAD")).trim(),
    branch: (await git(root, "symbolic-ref", "HEAD")).trim(),
    refs,
    index: await hash(join(root, ".git", "index")),
    stash: await git(root, "stash", "list"),
    objects: await git(root, "count-objects", "-v"),
    logAll: await git(root, "log", "--all", "--format=%H"),
    status: await git(root, "status", "--porcelain=v1", "--untracked-files=all"),
    tracked: await hash(join(root, "tracked.txt")),
  };
}

test("a checkpoint holds the exact working tree and changes nothing of the user's", { timeout: 120_000 }, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-step-")));
  const root = join(base, "repo");
  const marker = join(base, "hook-ran");
  try {
    await mkdir(root);
    await git(root, "init", "-q", "-b", "main");
    await writeFile(join(root, "tracked.txt"), "T0\n");
    await writeFile(join(root, "staged.txt"), "S0\n");
    await writeFile(join(root, "gone.txt"), "G\n");
    await writeFile(join(root, "old.txt"), "R\n");
    await writeFile(join(root, ".gitignore"), ".env\nbuild/\n");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "initial");
    // A submodule checked out at its first commit, then moved and changed inside.
    const lib = join(base, "lib");
    await mkdir(lib);
    await git(lib, "init", "-q", "-b", "main");
    await writeFile(join(lib, "lib.txt"), "L0\n");
    await git(lib, "add", "-A");
    await git(lib, "commit", "-q", "-m", "lib");
    await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    await git(root, "commit", "-q", "-m", "submodule");
    for (const name of ["reference-transaction", "post-commit", "pre-commit", "post-checkout", "post-index-change"]) {
      await writeFile(join(root, ".git", "hooks", name), `#!/bin/sh\necho ${name} >> "${marker}"\nexit 0\n`);
      await chmod(join(root, ".git", "hooks", name), 0o755);
    }
    // The user's own state: a stash, a staged change, unstaged edits, deletions, a rename, new files.
    await writeFile(join(root, "tracked.txt"), "stash me\n");
    await git(root, "stash", "push", "-q", "-m", "user stash");
    await writeFile(join(root, "staged.txt"), "S1 staged\n");
    await git(root, "add", "staged.txt");
    await writeFile(join(root, "staged.txt"), "S2 unstaged on top\n");
    await writeFile(join(root, "tracked.txt"), "T1\n");
    await rm(join(root, "gone.txt"));
    await run("mv", [join(root, "old.txt"), join(root, "new.txt")]);
    await writeFile(join(root, "new-file.txt"), "N\n");
    await writeFile(join(root, "bin.dat"), Buffer.from([0x42, 0x00, 0x01, 0xff]));
    await writeFile(join(root, "large.bin"), Buffer.alloc(21 * 1024 * 1024, 7));
    await writeFile(join(root, ".env"), "SECRET=never-captured\n");
    await mkdir(join(root, "build"));
    await writeFile(join(root, "build", "out.js"), "ignored\n");
    await writeFile(join(lib, "lib.txt"), "L1\n");
    await git(lib, "commit", "-q", "-am", "lib two");
    await git(join(root, "lib"), "pull", "-q", lib, "main");
    await writeFile(join(root, "lib", "lib.txt"), "L2 dirty inside the submodule\n");

    await rm(marker, { force: true });
    const before = await userState(root);
    const storeRoot = join(base, "orvlet-data", "checkpoints");
    const port = createTurnWorktreeTreePort({ storeRoot });
    const ref = "refs/orvlet/checkpoints/task_1/k1";
    const result = await port.checkpoint!(root, ref, "Orvlet checkpoint (step)");
    assert.ok(result.ok, JSON.stringify(result));
    if (!result.ok) return;
    assert.deepEqual(await userState(root), before, "HEAD, branch, refs, index, stash, objects, log --all, status and files are unchanged");
    const store = result.store!;
    assert.ok(store.startsWith(storeRoot), "the checkpoint lives in Orvlet's store");
    await assert.rejects(git(root, "cat-file", "-e", result.commit), "the user's repository does not hold the checkpoint commit");
    assert.equal((await git(root, "log", "--all", "--format=%H")).includes(result.commit), false);
    assert.equal(await stat(marker).then(() => true, () => false), false, "no hook ran");
    assert.equal((await git(store, "rev-parse", ref)).trim(), result.commit);
    assert.equal(result.head, before.head);
    assert.deepEqual(result.skippedFiles, ["large.bin"]);

    const files = (await git(store, "ls-tree", "-r", "--name-only", result.commit)).split("\n").filter(Boolean).sort();
    assert.deepEqual(files, [".gitignore", ".gitmodules", "bin.dat", "lib", "new-file.txt", "new.txt", "staged.txt", "tracked.txt"]);
    const read = (path: string, max = 1024) => port.readCheckpointFile!(root, result.commit, path, max);
    assert.deepEqual(await read("tracked.txt"), { kind: "text", content: "T1\n" });
    assert.deepEqual(await read("staged.txt"), { kind: "text", content: "S2 unstaged on top\n" }, "the working tree, not the index");
    assert.deepEqual(await read("gone.txt"), { kind: "absent" });
    assert.deepEqual(await read("new.txt"), { kind: "text", content: "R\n" });
    assert.deepEqual(await read("bin.dat"), { kind: "binary" });
    assert.deepEqual(await read("tracked.txt", 2), { kind: "tooLarge" });
    assert.deepEqual(await read(".env"), { kind: "absent" }, "ignored files are never captured");
    assert.deepEqual(await read("lib"), { kind: "absent" }, "a submodule is a gitlink, not a file");

    const start = (await git(root, "rev-parse", "HEAD^{commit}")).trim();
    const changed = (await port.checkpointChanges!(root, "", start, result.commit)).sort();
    assert.deepEqual(changed, ["bin.dat", "gone.txt", "new-file.txt", "new.txt", "old.txt", "staged.txt", "tracked.txt"]);

    assert.deepEqual(await listCheckpointRefs({ dir: store }, "task_1"), [ref]);
    assert.equal(await deleteCheckpointRefs(root, "task_1", storeRoot), 1);
    assert.deepEqual(await listCheckpointRefs({ dir: store }, "task_1"), []);
    assert.deepEqual(await userState(root), before, "deleting the refs changes nothing else");
    assert.equal(await stat(marker).then(() => true, () => false), false, "no hook ran for the deletion");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a folder outside Git records no checkpoint; a repository that names a program is refused", { timeout: 60_000 }, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-step-")));
  try {
    const port = createTurnWorktreeTreePort({ storeRoot: join(base, "orvlet-data", "checkpoints") });
    const plain = join(base, "plain");
    await mkdir(plain);
    await writeFile(join(plain, "a.txt"), "A\n");
    const outside = await port.checkpoint!(plain, "refs/orvlet/checkpoints/task_2/k1", "Orvlet checkpoint (step)");
    assert.deepEqual(outside.ok ? null : { ok: outside.ok, notGit: outside.notGit }, { ok: false, notGit: true });

    const repo = join(base, "repo");
    await mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "A\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "initial");
    await git(repo, "config", "core.fsmonitor", join(base, "fsmonitor.sh"));
    const refused = await port.checkpoint!(repo, "refs/orvlet/checkpoints/task_2/k1", "Orvlet checkpoint (step)");
    assert.equal(refused.ok, false);
    assert.equal(refused.ok ? null : refused.notGit, false);
    assert.equal((await git(repo, "for-each-ref", "refs/orvlet/")).trim(), "", "no ref was written");

    const notCheckpointRef = await port.checkpoint!(repo, "refs/heads/main", "x");
    assert.equal(notCheckpointRef.ok, false, "only refs under refs/orvlet/checkpoints/ are written");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
