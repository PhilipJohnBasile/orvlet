// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3296: CPU tests for fastWorktreeCheckout preference resolution, worktree creation wiring,
// non-APFS/clone-error fallback, and immediate cache deletion when toggled true -> false.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  gitWorkflowSettingsSchema,
  resolveWorktreePreferences,
  type GitWorkflowSettings,
} from "@orvlet/shared";
import { createApfsFastWorktreeCache } from "../src/git/apfsFastWorktreeCache.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";

const execFileAsync = promisify(execFile);

async function gitRaw(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  return stdout.trim();
}

async function createRepoFixture(root: string): Promise<string> {
  const repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await gitRaw(repo, "init", "-q", "-b", "main");
  await gitRaw(repo, "config", "user.name", "Test");
  await gitRaw(repo, "config", "user.email", "test@example.invalid");
  await gitRaw(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "README.md"), "# Orvlet Fast Worktree Wiring\n", "utf8");
  await writeFile(join(repo, "src", "index.ts"), "export const ready = true;\n", "utf8");
  await gitRaw(repo, "add", ".");
  await gitRaw(repo, "commit", "-qm", "initial");
  return repo;
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(() => true, () => false);
}

test("row3296: fastWorktreeCheckout defaults to false and validates field-by-field in shared preferences", () => {
  assert.equal(resolveWorktreePreferences(undefined).fastWorktreeCheckout, false);
  assert.equal(resolveWorktreePreferences({}).fastWorktreeCheckout, false);
  assert.equal(resolveWorktreePreferences({ fastWorktreeCheckout: false }).fastWorktreeCheckout, false);
  assert.equal(resolveWorktreePreferences({ fastWorktreeCheckout: true }).fastWorktreeCheckout, true);

  const parsedInvalid = gitWorkflowSettingsSchema.parse({
    worktreeBranchPrefix: "team/",
    fastWorktreeCheckout: "yes",
  } as unknown as GitWorkflowSettings);
  assert.equal(parsedInvalid.worktreeBranchPrefix, "team/");
  assert.equal(parsedInvalid.fastWorktreeCheckout, undefined);
  assert.equal(resolveWorktreePreferences(parsedInvalid).fastWorktreeCheckout, false);
});

test(
  "row3296: worktreeService wires fastWorktreeCheckout to APFS CoW cache, preserves workspace identity, and deletes cache immediately on true -> false",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-fast-wt-wiring-")));
    t.after(() => rm(root, { recursive: true, force: true }));

    const repo = await createRepoFixture(root);
    const managedRoot = join(root, "worktrees");
    const cacheDir = join(managedRoot, ".apfs-cache");
    const git = createGitCommandProvider();
    const apfsCache = createApfsFastWorktreeCache({ cacheDir, git, homeDirectory: root, enabled: false });

    let settings: GitWorkflowSettings = {};
    const service = createGitWorktreeService({
      gitCommandProvider: git,
      managedRoot: () => managedRoot,
      fastWorktreeCache: apfsCache,
      preferences: async () => resolveWorktreePreferences(settings),
    });

    // 1. Default opt-in off: uses standard git worktree and leaves cacheDir absent.
    const defaultCreated = await service.create({ workspacePath: repo, taskId: "wt-default" });
    assert.equal(defaultCreated.checkoutMode, undefined);
    assert.equal(await exists(cacheDir), false);
    assert.equal(await gitRaw(defaultCreated.worktreePath, "status", "--porcelain"), "");

    // 2. Enable fastWorktreeCheckout: seed worktree falls back on cold cache and builds cache entry.
    settings = { fastWorktreeCheckout: true };
    await service.syncFastWorktreeCheckout(true);
    const seed = await service.create({ workspacePath: repo, taskId: "wt-seed" });
    assert.equal(seed.checkoutMode, "git-worktree");
    assert.equal(await apfsCache.build(seed.worktreePath), true);
    assert.equal(await exists(cacheDir), true);
    assert.equal((await readdir(cacheDir)).length, 1);

    // 3. Subsequent worktree uses APFS CoW fast-cache and preserves parentProjectIdentity isolation.
    const fastCreated = await service.create({
      workspacePath: repo,
      workspaceIdentity: "remote:ssh:devbox:/repo",
      taskId: "wt-fast",
    });
    assert.equal(fastCreated.checkoutMode, "fast-cache");
    assert.equal(fastCreated.metadata.parentProjectIdentity, "remote:ssh:devbox:/repo");
    assert.equal(await gitRaw(fastCreated.worktreePath, "status", "--porcelain"), "");
    assert.equal(await readFile(join(fastCreated.worktreePath, "README.md"), "utf8"), "# Orvlet Fast Worktree Wiring\n");

    // 4. Sparse checkout bypasses APFS fast checkout and stays sparse.
    const sparseCreated = await service.create({
      workspacePath: repo,
      taskId: "wt-sparse",
      sparseCheckout: ["src"],
    });
    assert.equal(sparseCreated.checkoutMode, undefined);
    assert.equal(sparseCreated.sparseCheckout?.status, "applied");

    // 5. Toggling fastWorktreeCheckout from true -> false deletes cacheDir immediately!
    settings = { fastWorktreeCheckout: false };
    await service.syncFastWorktreeCheckout(false);
    assert.equal(apfsCache.isEnabled(), false);
    assert.equal(await exists(cacheDir), false, "cacheDir must be deleted immediately on true -> false toggle");

    // 6. Re-enable, populate, then toggle preference off without calling syncFastWorktreeCheckout directly:
    //    the next create() still deletes cacheDir immediately and uses standard git worktree.
    settings = { fastWorktreeCheckout: true };
    await service.syncFastWorktreeCheckout(true);
    assert.equal(await apfsCache.build(seed.worktreePath), true);
    assert.equal(await exists(cacheDir), true);

    settings = { fastWorktreeCheckout: false };
    const afterOff = await service.create({ workspacePath: repo, taskId: "wt-after-off" });
    assert.equal(afterOff.checkoutMode, undefined);
    assert.equal(await exists(cacheDir), false);
  },
);

test("row3296: worktreeService falls back cleanly to standard git worktree on non-APFS platform or clone failure", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-fast-wt-fallback-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repo = await createRepoFixture(root);
  const managedRoot = join(root, "worktrees");
  const linuxCacheDir = join(managedRoot, ".apfs-cache-linux");

  // Case A: Non-darwin platform falls back cleanly and never creates cacheDir.
  const linuxService = createGitWorktreeService({
    managedRoot: () => managedRoot,
    fastWorktreeCacheDir: () => linuxCacheDir,
    fastWorktreePlatform: "linux",
    preferences: async () => resolveWorktreePreferences({ fastWorktreeCheckout: true }),
  });
  const linuxCreated = await linuxService.create({ workspacePath: repo, taskId: "wt-linux" });
  assert.equal(linuxCreated.checkoutMode, "git-worktree");
  assert.equal(await exists(linuxCacheDir), false);
  assert.equal(await gitRaw(linuxCreated.worktreePath, "status", "--porcelain"), "");

  // Case B: Darwin with cloneEntry ENOTSUP (non-APFS volume) falls back cleanly to standard git worktree.
  if (process.platform === "darwin") {
    const enotsupCacheDir = join(managedRoot, ".apfs-cache-enotsup");
    const git = createGitCommandProvider();
    const failingCache = createApfsFastWorktreeCache({
      cacheDir: enotsupCacheDir,
      git,
      homeDirectory: root,
      enabled: true,
      cloneEntry: async () => {
        throw Object.assign(new Error("ENOTSUP: APFS clonefile unsupported"), { code: "ENOTSUP" });
      },
    });
    const darwinFallbackService = createGitWorktreeService({
      gitCommandProvider: git,
      managedRoot: () => managedRoot,
      fastWorktreeCache: failingCache,
      preferences: async () => resolveWorktreePreferences({ fastWorktreeCheckout: true }),
    });
    const seed = await darwinFallbackService.create({ workspacePath: repo, taskId: "wt-enotsup-seed" });
    assert.equal(await failingCache.build(seed.worktreePath), true);

    const fallback = await darwinFallbackService.create({ workspacePath: repo, taskId: "wt-enotsup-next" });
    assert.equal(fallback.checkoutMode, "git-worktree");
    assert.equal(await gitRaw(fallback.worktreePath, "status", "--porcelain"), "");
    assert.equal(await readFile(join(fallback.worktreePath, "src", "index.ts"), "utf8"), "export const ready = true;\n");
  }
});
