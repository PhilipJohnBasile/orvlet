// Run with: pnpm exec tsx --test packages/services/test/gitWorktreeWorkflowHooks.test.ts
// Worktrees created for workflows run no repository code (specs/worktrees.md, "No repository code
// runs"): a scratch repository has a post-checkout hook in .git/hooks, a config-defined
// post-checkout hook and an fsmonitor program, each writing a marker file. A user worktree runs the
// hooks (the control); a workflow worktree runs none of them.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitWorktreeService, parseConfiguredHookNames } from "../src/git/worktreeService.js";

import { setGitRepositoryTrustResolver } from "../src/git/repositoryTrustRegistry.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) =>
  execFileAsync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.invalid" } });

async function script(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

test("workflow worktrees run no post-checkout hook, config-defined hook or fsmonitor", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-worktree-hooks-")));
  try {
    const repo = join(base, "repo");
    const markers = join(base, "markers");
    await mkdir(repo);
    await mkdir(markers);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "x\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await script(join(repo, ".git", "hooks", "post-checkout"), `touch "${markers}/file-hook-$(basename "$PWD")"`);
    await script(join(base, "fsmonitor.sh"), `touch "${markers}/fsmonitor"; exit 1`);
    await git(repo, "config", "core.fsmonitor", join(base, "fsmonitor.sh"));
    await git(repo, "config", "hook.marker.command", `touch "${markers}/config-hook"`);
    await git(repo, "config", "hook.marker.event", "post-checkout");

    // The control explicitly trusts this scratch repository; internal workflow writes still suppress hooks.
    setGitRepositoryTrustResolver(async () => "trusted");
    const service = createGitWorktreeService({ managedRoot: () => join(base, "data", "worktrees") });
    const user = await service.create({ workspacePath: repo, taskId: "by-user", title: "user" });
    const afterUser = (await readdir(markers)).sort();
    assert.ok(afterUser.includes("file-hook-by-user"), `the control ran the .git/hooks hook: ${afterUser.join(", ")}`);
    assert.ok(afterUser.includes("config-hook"), "the control ran the config-defined hook");
    for (const name of afterUser) await rm(join(markers, name));

    const workflow = await service.create({ workspacePath: repo, taskId: "by-workflow", title: "workflow", createdBy: "workflow" });
    assert.notEqual(workflow.worktreePath, user.worktreePath);
    assert.deepEqual(await readdir(markers), [], "no hook or fsmonitor ran for the workflow worktree");
    assert.equal((await git(workflow.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim(), workflow.branch);

    // A hook name that cannot be passed as -c refuses the worktree instead of running it.
    await git(repo, "config", "hook.a=b.command", "true");
    await assert.rejects(service.create({ workspacePath: repo, taskId: "odd", createdBy: "workflow" }), /cannot be disabled safely/u);
    await git(repo, "config", "--unset", "hook.a=b.command");

    // A hook listing too large to read whole (Git's output is cut at 256 KiB) could hide a hook:
    // refused, and nothing runs.
    const many = Array.from({ length: 3_000 }, (_, index) => `[hook "filler${index}"]\n\tcommand = true ${"x".repeat(80)}\n`).join("");
    await appendFile(join(repo, ".git", "config"), many);
    await assert.rejects(service.create({ workspacePath: repo, taskId: "huge", createdBy: "workflow" }), /too large to check/u);
    assert.deepEqual(await readdir(markers), []);
  } finally {
    setGitRepositoryTrustResolver(null);
    await rm(base, { recursive: true, force: true });
  }
});

test("configured hook names are read from NUL-separated config output", () => {
  assert.deepEqual(parseConfiguredHookNames("hook.marker.command\ntouch x\0hook.with.dots.command\ntrue\0"), ["marker", "with.dots"]);
  assert.deepEqual(parseConfiguredHookNames(""), []);
  assert.throws(() => parseConfiguredHookNames("hook.a=b.command\ntrue\0"), /cannot be disabled safely/u);
});
