// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitWorktreeService } from "../src/git/worktreeService.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout;

test("an externally created worktree is listed as external, flagged detached, followed on checkout and never removed", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ext-wt-")));
  const repo = join(base, "repo");
  const external = join(base, "ext");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "f.txt"), "x\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await git(repo, "worktree", "add", "-q", "--detach", external);

    const service = createGitWorktreeService({ managedRoot: () => join(base, "data", "worktrees") });
    let entry = (await service.list({ workspacePath: repo })).worktrees.find((e) => e.path === external);
    assert.ok(entry);
    assert.equal(entry.isManaged, false);
    assert.equal(entry.isDetached, true);
    assert.equal(entry.branch, null);
    assert.equal(entry.metadata, null);

    // Following the branch the user checks out in it.
    await git(external, "switch", "-q", "-c", "user-branch");
    entry = (await service.list({ workspacePath: repo })).worktrees.find((e) => e.path === external);
    assert.equal(entry?.branch, "user-branch");
    assert.equal(entry?.isDetached, false);

    // Orvlet never removes a worktree it did not create.
    const removal = await service.remove({ workspacePath: repo, worktreePath: external, discardChanges: true });
    assert.equal(removal.removed, false);
    assert.equal((await stat(external)).isDirectory(), true);
    assert.match(await git(external, "branch", "--show-current"), /user-branch/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
