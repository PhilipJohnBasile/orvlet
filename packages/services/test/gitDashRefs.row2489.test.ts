// Run with: pnpm exec tsx --test packages/services/test/gitDashRefs.row2489.test.ts
// Row 2489: a branch whose name starts with a dash (created with update-ref; `git branch` refuses it) is never read as
// a Git option by switch, create, push or the worktree actions. Real git, real repositories.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";

const run = promisify(execFile);
const ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, env: ENV });

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-dash-refs-")));
  const remote = join(base, "remote.git");
  const repo = join(base, "repo");
  await mkdir(repo);
  await git(base, "init", "-q", "--bare", "-b", "main", remote);
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "a.txt"), "a\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "-q", "-m", "init");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-q", "origin", "main");
  return { base, remote, repo, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test("push sets the upstream for a checked-out branch named -dash without reading it as an option", async () => {
  const f = await fixture();
  try {
    await git(f.repo, "update-ref", "refs/heads/-dash", "HEAD");
    await git(f.repo, "symbolic-ref", "HEAD", "refs/heads/-dash");
    const repo = createGitCliRepo();
    const result = await repo.push(f.repo);
    assert.equal(result.branchName, "-dash");
    assert.equal(result.setUpstream, true);
    const remoteRefs = (await git(f.remote, "for-each-ref", "--format=%(refname)")).stdout;
    assert.match(remoteRefs, /^refs\/heads\/-dash$/mu);
    assert.match((await git(f.repo, "config", "branch.-dash.remote")).stdout, /origin/u);
  } finally {
    await f.cleanup();
  }
});

test("switching to or creating a branch named -dash is refused as an invalid name and changes nothing", async () => {
  const f = await fixture();
  try {
    await git(f.repo, "update-ref", "refs/heads/-dash", "HEAD");
    const repo = createGitCliRepo();
    const before = (await git(f.repo, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim();
    const switched = await repo.switchBranch(f.repo, "-dash");
    assert.equal(switched.ok, false);
    const created = await repo.createBranchAndSwitch(f.repo, "--orphan=x");
    assert.equal(created.ok, false);
    assert.equal((await git(f.repo, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim(), before);
    assert.equal((await git(f.repo, "branch", "--list", "--format=%(refname:short)")).stdout.includes("orphan"), false);
  } finally {
    await f.cleanup();
  }
});
