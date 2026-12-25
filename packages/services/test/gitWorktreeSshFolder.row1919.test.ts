// The SSH connection's Worktree folder as the Host applies it (specs/ssh-remote-workspaces.md, row 1919).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitWorktreeService } from "../src/git/worktreeService.js";

const execFileAsync = promisify(execFile);
async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

async function withRepo(run: (ctx: { base: string; repo: string; managedRoot: string }) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ssh-wt-folder-")));
  const repo = join(base, "repo");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "one\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await run({ base, repo, managedRoot: join(base, "data", "worktrees") });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const serviceFor = (managedRoot: string, rootDirectory?: string) =>
  createGitWorktreeService({ managedRoot: () => managedRoot, preferences: async () => (rootDirectory ? { rootDirectory } : {}) });

test("the connection folder wins over the Host setting; an unusable one falls back", async () => {
  await withRepo(async ({ base, repo, managedRoot }) => {
    const hostSetting = join(base, "host-setting");
    const connection = join(base, "connection-folder");
    const service = serviceFor(managedRoot, hostSetting);
    const viaConnection = await service.create({ workspacePath: repo, taskId: "a1", worktreesFolderOverride: connection });
    assert.ok(viaConnection.worktreePath.startsWith(`${await realpath(connection)}/`));

    const inside = await service.create({ workspacePath: repo, taskId: "a2", worktreesFolderOverride: join(repo, ".claude", "worktrees") });
    assert.ok(inside.worktreePath.startsWith(`${await realpath(hostSetting)}/`), inside.worktreePath);

    const relative = await service.create({ workspacePath: repo, taskId: "a3", worktreesFolderOverride: "wt" });
    assert.ok(relative.worktreePath.startsWith(`${await realpath(hostSetting)}/`));

    const none = await serviceFor(managedRoot).create({ workspacePath: repo, taskId: "a4", worktreesFolderOverride: join(repo, "wt") });
    assert.ok(none.worktreePath.startsWith(`${await realpath(managedRoot)}/`), none.worktreePath);
    assert.equal((await serviceFor(managedRoot).list({ workspacePath: repo })).worktrees.find((w) => w.path === viaConnection.worktreePath)?.isManaged, true);
  });
});
