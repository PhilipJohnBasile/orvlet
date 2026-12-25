// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3296: CPU unit tests for opt-in macOS APFS CoW fast worktree checkout cache.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createApfsFastWorktreeCache } from "../src/git/apfsFastWorktreeCache.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const runFile = promisify(execFile);

async function gitRaw(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await runFile("git", args, {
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
  await writeFile(join(repo, "README.md"), "# Orvlet APFS CoW\n", "utf8");
  await writeFile(join(repo, "src", "run.sh"), "#!/bin/sh\necho ready\n", { mode: 0o755 });
  await symlink("README.md", join(repo, "readme-link"));
  await gitRaw(repo, "add", ".");
  await gitRaw(repo, "commit", "-qm", "initial");
  return repo;
}

async function snapshotCheckout(worktreePath: string) {
  const files = (await gitRaw(worktreePath, "ls-files", "-z")).split("\0").filter(Boolean);
  const entries = [];
  for (const name of files) {
    const full = join(worktreePath, name);
    const info = await lstat(full);
    entries.push({
      name,
      mode: info.mode,
      content: info.isSymbolicLink() ? await readlink(full) : await readFile(full, "utf8"),
    });
  }
  return entries;
}

async function indexMatchesDisk(worktreePath: string): Promise<boolean> {
  const debug = await gitRaw(worktreePath, "ls-files", "--debug");
  for (const block of debug.split(/\n(?=\S)/u)) {
    const name = block.split("\n")[0]!;
    const ino = Number(block.match(/ino: (\d+)/u)?.[1]);
    const size = Number(block.match(/size: (\d+)/u)?.[1]);
    const info = await lstat(join(worktreePath, name), { bigint: true });
    if (ino !== Number(info.ino & 0xffff_ffffn) || size !== Number(info.size)) {
      return false;
    }
  }
  return true;
}

test("row3296: opt-in default uses git worktree directly; enabling clones via APFS CoW cp -cRP and disabling deletes cache immediately", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-apfs-wt-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repo = await createRepoFixture(root);
  const cacheDir = join(root, "checkout-cache");
  const provider = createGitCommandProvider();
  const calls: Parameters<typeof provider.run>[0][] = [];
  const cache = createApfsFastWorktreeCache({ cacheDir, homeDirectory: root, git: {
    ...provider,
    run(command) {
      calls.push(command);
      return provider.run(command);
    },
  } });

  // 1. Default is opt-in (disabled): uses standard git worktree and leaves cacheDir absent.
  assert.equal(cache.isEnabled(), false);
  const stockPath = join(root, "wt-stock");
  const stockRes = await cache.createWorktree({
    cwd: repo,
    worktreePath: stockPath,
    branch: "orvlet/stock",
    refName: "main",
  });
  assert.equal(stockRes.mode, "git-worktree");
  assert.equal(await lstat(cacheDir).then(() => true, () => false), false);

  // 2. Enable fast checkout and build the cache from stockPath.
  await cache.setEnabled(true);
  assert.equal(cache.isEnabled(), true);
  assert.equal(await cache.build(stockPath), true);
  assert.equal((await readdir(cacheDir)).length, 1);
  assert.equal(calls.find(c => c.args.includes("worktree") && c.args.includes("add"))?.timeoutMs, 120_000);
  assert.equal(calls.find(c => c.args.includes("read-tree") && c.args.includes("-u"))?.timeoutMs, 120_000);
  const metadata = calls.find(c => c.args.includes("rev-parse"));
  assert.ok(metadata);
  assert.equal(metadata.timeoutMs, undefined);

  // 3. Creating the next worktree clones via APFS CoW (`mode: "fast-cache"`), matching stock exactly.
  const fastPath = join(root, "wt-fast");
  const fastRes = await cache.createWorktree({
    cwd: repo,
    worktreePath: fastPath,
    branch: "orvlet/fast",
    refName: "main",
  });
  assert.equal(fastRes.mode, "fast-cache");
  assert.deepEqual(await snapshotCheckout(fastPath), await snapshotCheckout(stockPath));
  assert.equal(await gitRaw(fastPath, "status", "--porcelain"), "");
  assert.equal(await gitRaw(fastPath, "rev-parse", "--abbrev-ref", "HEAD"), "orvlet/fast");
  assert.equal(await indexMatchesDisk(fastPath), true);

  // Copy-on-write isolation: mutating a file in fastPath does not dirty stockPath.
  await writeFile(join(fastPath, "README.md"), "# Mutated locally\n", "utf8");
  assert.equal(await gitRaw(stockPath, "status", "--porcelain"), "");

  // 4. Advancing a cached checkout forward to a newer commit uses fast-cache + read-tree -m -u.
  await writeFile(join(repo, "README.md"), "# Newer main\n", "utf8");
  await writeFile(join(repo, "added.txt"), "added\n", "utf8");
  await gitRaw(repo, "add", "-A");
  await gitRaw(repo, "commit", "-qm", "advance main");

  const movedPath = join(root, "wt-moved");
  const movedRes = await cache.createWorktree({
    cwd: repo,
    worktreePath: movedPath,
    branch: "orvlet/moved",
    refName: "main",
  });
  assert.equal(movedRes.mode, "fast-cache");
  assert.equal(await gitRaw(movedPath, "status", "--porcelain"), "");
  assert.equal(await readFile(join(movedPath, "added.txt"), "utf8"), "added\n");

  // 5. Turning fast checkout off deletes the cache directory immediately and bumps generation!
  const genBefore = cache.currentGeneration();
  await cache.setEnabled(false);
  assert.equal(cache.isEnabled(), false);
  assert.ok(cache.currentGeneration() > genBefore);
  assert.equal(await lstat(cacheDir).then(() => true, () => false), false, "cacheDir deleted immediately on disable");
});

test("row3296: falls back cleanly to git worktree add on cp -c failure, tampered cache, or filter attributes", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-apfs-fallback-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repo = await createRepoFixture(root);
  const cacheDir = join(root, "checkout-cache");
  const provider = createGitCommandProvider();

  // Case A: Non-APFS / cross-volume clone failure rolls back `--no-checkout` and branch, then succeeds via git worktree!
  let failCloner = false;
  const cache = createApfsFastWorktreeCache({
    cacheDir,
    git: provider,
    homeDirectory: root,
    enabled: true,
    cloneEntry: async (src, dst) => {
      if (failCloner) throw Object.assign(new Error("ENOTSUP: clonefile unsupported"), { code: "ENOTSUP" });
      await runFile("/bin/cp", ["-cpRP", src, dst]);
    },
  });

  const seed = await cache.createWorktree({
    cwd: repo,
    worktreePath: join(root, "wt-seed"),
    branch: "orvlet/seed",
    refName: "main",
  });
  assert.equal(seed.mode, "git-worktree");
  await cache.build(seed.worktreePath);

  failCloner = true;
  const fallback = await cache.createWorktree({
    cwd: repo,
    worktreePath: join(root, "wt-enotsup"),
    branch: "orvlet/enotsup",
    refName: "main",
  });
  assert.equal(fallback.mode, "git-worktree");
  assert.equal(await gitRaw(fallback.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "orvlet/enotsup");
  assert.equal(await gitRaw(fallback.worktreePath, "status", "--porcelain"), "");

  // Case B: Tampered cache directory (extra file added) is discarded and falls back cleanly.
  failCloner = false;
  await cache.build(seed.worktreePath);
  const [bucket] = await readdir(cacheDir);
  const [entry] = await readdir(join(cacheDir, bucket!));
  await writeFile(join(cacheDir, bucket!, entry!, "files", "src", "injected.txt"), "bad\n", "utf8");

  const untampered = await cache.createWorktree({
    cwd: repo,
    worktreePath: join(root, "wt-tampered"),
    branch: "orvlet/tampered",
    refName: "main",
  });
  assert.equal(untampered.mode, "git-worktree");
  assert.equal(await lstat(join(untampered.worktreePath, "src", "injected.txt")).then(() => true, () => false), false);

  // Case C: Repository with `.gitattributes` `filter=lfs` refuses caching and uses git worktree.
  await appendFile(join(repo, ".gitattributes"), "*.bin filter=lfs\n", "utf8");
  await writeFile(join(repo, "model.bin"), "oid sha256:00\n", "utf8");
  await gitRaw(repo, "add", "-A");
  await gitRaw(repo, "commit", "-qm", "add lfs filter");
  const lfsSeed = await cache.createWorktree({
    cwd: repo,
    worktreePath: join(root, "wt-lfs-1"),
    branch: "orvlet/lfs-1",
    refName: "main",
  });
  assert.equal(await cache.build(lfsSeed.worktreePath), false, "filter=lfs trees are not cached");
});
