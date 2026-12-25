// Run with: pnpm exec tsx --test packages/services/test/gitDefaultBranchPull.test.ts
// Row 3040: real Git repositories; the default branch fast-forwards only when it is safe.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout.trim();
async function identity(cwd: string) {
  await git(cwd, "config", "user.name", "Pull Fixture");
  await git(cwd, "config", "user.email", "fixture@example.invalid");
  await git(cwd, "config", "commit.gpgsign", "false");
}
async function fixture(run: (ctx: { root: string; seed: string; first: string }) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-default-pull-")));
  const seed = join(root, "seed");
  const first = join(root, "first");
  try {
    await git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
    await git(root, "clone", "-q", join(root, "remote.git"), seed);
    await identity(seed);
    await writeFile(join(seed, "file"), "initial\n");
    await git(seed, "add", ".");
    await git(seed, "commit", "-qm", "initial");
    await git(seed, "push", "-qu", "origin", "main");
    await git(root, "clone", "-q", join(root, "remote.git"), first);
    await identity(first);
    await writeFile(join(seed, "file"), "upstream\n");
    await git(seed, "commit", "-qam", "upstream");
    await git(seed, "push", "-q");
    await run({ root, seed, first });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a clean default branch with no local commits fast-forwards; a second run is current", async () =>
  fixture(async ({ seed, first }) => {
    const service = createGitService();
    const upstream = await git(seed, "rev-parse", "HEAD");
    const before = await git(first, "rev-parse", "HEAD");
    const result = await service.autoPullDefaultBranch({ workspacePath: first });
    assert.equal(result.status, "updated", result.message);
    assert.equal(result.beforeHead, before);
    assert.equal(result.afterHead, upstream);
    assert.equal(await git(first, "rev-parse", "HEAD"), upstream);
    assert.equal((await service.autoPullDefaultBranch({ workspacePath: first })).status, "current");
  }));

test("skips, changes nothing and explains: other branch, dirty, local commit, task running", async () =>
  fixture(async ({ seed, first }) => {
    const service = createGitService();
    const head = await git(first, "rev-parse", "HEAD");
    const upstream = await git(seed, "rev-parse", "HEAD");

    const running = await service.autoPullDefaultBranch({ workspacePath: first, taskRunning: true });
    assert.equal(running.status, "skipped");
    assert.match(running.message, /task in this project is running/u);

    await git(first, "checkout", "-q", "-b", "feature");
    const other = await service.autoPullDefaultBranch({ workspacePath: first });
    assert.equal(other.status, "skipped");
    assert.match(other.message, /on feature, not the default branch main/u);
    await git(first, "checkout", "-q", "main");

    await writeFile(join(first, "file"), "dirty edit\n");
    const dirty = await service.autoPullDefaultBranch({ workspacePath: first });
    assert.equal(dirty.status, "skipped");
    assert.match(dirty.message, /not updated/u);
    await git(first, "checkout", "--", "file");

    await writeFile(join(first, "local"), "mine\n");
    await git(first, "add", ".");
    await git(first, "commit", "-qm", "local commit");
    const localHead = await git(first, "rev-parse", "HEAD");
    const ahead = await service.autoPullDefaultBranch({ workspacePath: first });
    assert.equal(ahead.status, "skipped");
    assert.match(ahead.message, /1 local commit/u);
    assert.equal(await git(first, "rev-parse", "HEAD"), localHead);
    assert.notEqual(localHead, upstream);
    assert.notEqual(head, upstream);
  }));

test("Work offline skips before any Git call, and the batch pull is the only mutation otherwise", async () =>
  fixture(async ({ first }) => {
    const { createGitDefaultBranchPullService } = await import("../src/git/defaultBranchPull.js");
    const { createGitBatchService } = await import("../src/git/gitBatchService.js");
    const { createGitCliRepo } = await import("../src/git/repo/gitCliRepo.js");
    const { createGitCommandProvider } = await import("../src/git/providers/gitCommandProvider.js");
    let calls = 0;
    const real = createGitCommandProvider();
    const provider = { ...real, run: async (input: Parameters<typeof real.run>[0]) => { calls += 1; return real.run(input); } };
    const batch = createGitBatchService({ repo: createGitCliRepo({ commandProvider: provider }), commandProvider: provider });
    const offline = createGitDefaultBranchPullService({ batch, commandProvider: provider, isOffline: () => true });
    const before = await git(first, "rev-parse", "HEAD");
    const result = await offline.autoPullDefaultBranch({ workspacePath: first });
    assert.equal(result.status, "skipped");
    assert.match(result.message, /Work offline is on/u);
    assert.equal(calls, 0, "no Git process ran while offline");
    assert.equal(await git(first, "rev-parse", "HEAD"), before);
    const online = createGitDefaultBranchPullService({ batch, commandProvider: provider, isOffline: () => false });
    assert.equal((await online.autoPullDefaultBranch({ workspacePath: first })).status, "updated");
  }));
