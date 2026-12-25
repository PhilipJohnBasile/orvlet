import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { StorageCleanupProgress } from "@orvlet/shared";
import { createFsStorageCleaner } from "../src/storage/adapters/fsCleaner.js";
import { createOrphanedWorktreeAdapter } from "../src/storage/adapters/orphanedWorktrees.js";
import { createStorageCleanupController } from "../src/storage/app/storageCleanup.js";
import {
  isStaleRuntimeCopy,
  isUnchangedSincePreview,
  isUserDataStoragePath,
  planStorageCleanupFiles,
} from "../src/storage/domain/cleanupPlan.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 8, 25, 12);
const context = { rootId: "home" as const, hasCustomDataBaseDir: false };

test("user data is never a cleanup candidate", () => {
  for (const path of [
    "v2/tasks-index.sqlite",
    "cli/db/db.sqlite",
    "v2/setting.json",
    "v2/credentials.json",
    "cli/memories/project/MEMORY.md",
    "projects/x/notes.md",
    "workspace/file.txt",
    "v2/sessions/abc/state.json",
    "skills/my-skill/SKILL.md",
    "agents/reviewer.md",
    "worktrees/abc/task/file.ts",
    "v2/crash/live/current.dmp",
    "../outside.txt",
  ]) {
    assert.equal(isUserDataStoragePath(path, context), true, path);
  }
  assert.equal(isUserDataStoragePath("cli/image-cache/a.png", context), false);
  assert.equal(isUserDataStoragePath("cli/video-cache/clip.mp4", context), false);
  assert.equal(isUserDataStoragePath("v2/logs/main.log", context), false);
});

test("group rules keep recent files and stay inside their scopes", () => {
  const old = NOW - 10 * DAY;
  const recent = NOW - 60 * 1000;
  const candidates = [
    { relativePath: "cli/image-cache/a.png", bytes: 10, mtimeMs: old },
    { relativePath: "cli/image-cache/b.png", bytes: 10, mtimeMs: recent },
    { relativePath: "cli/video-cache/old.mp4", bytes: 12, mtimeMs: old },
    { relativePath: "cli/video-cache/fresh.mp4", bytes: 12, mtimeMs: recent },
    { relativePath: "tmp/x/y.bin", bytes: 5, mtimeMs: old },
    { relativePath: "v2/logs/main.log", bytes: 7, mtimeMs: old },
    { relativePath: "v2/logs/today.log", bytes: 7, mtimeMs: NOW - 2 * DAY },
    // A candidate outside the group's scopes is ignored even if listed by mistake.
    { relativePath: "v2/setting.json", bytes: 1, mtimeMs: old },
  ];
  const plan = (groupId: "caches" | "oldLogs") =>
    planStorageCleanupFiles({ groupId, candidates, context, now: NOW, appVersion: "1.0.0", platform: "darwin-aarch64" })
      .map((item) => item.relativePath)
      .sort();
  assert.deepEqual(plan("caches"), ["cli/image-cache/a.png", "cli/video-cache/old.mp4", "tmp/x/y.bin"]);
  assert.deepEqual(plan("oldLogs"), ["v2/logs/main.log"]);
});

test("only other versions' or inactive built-in catalog copies are stale", () => {
  const current = { appVersion: "3.14.0", platform: "darwin-aarch64" };
  assert.equal(isStaleRuntimeCopy("v2/runtime/provider/darwin-aarch64/3.13.0/endpoint-local/orvlet-builtin.json", current), true);
  assert.equal(isStaleRuntimeCopy("v2/runtime/provider/darwin-aarch64/3.14.0/endpoint-abc/zcode-builtin.json", current), true);
  assert.equal(isStaleRuntimeCopy("v2/runtime/provider/darwin-aarch64/3.14.0/endpoint-local/orvlet-builtin.json", current), false);
  assert.equal(isStaleRuntimeCopy("v2/runtime/provider/linux-x86_64/3.13.0/endpoint-local/a.json", current), false);
  assert.equal(isStaleRuntimeCopy("v2/runtime/provider/darwin-aarch64/3.13.0/loose.json", current), false);
  assert.equal(isStaleRuntimeCopy("v2/runtime/provider/darwin-aarch64/3.13.0/endpoint-local/a.json", { appVersion: null, platform: null }), false);
  assert.equal(isUnchangedSincePreview({ relativePath: "a", bytes: 3, mtimeMs: 10 }, { bytes: 3, mtimeMs: 10 }), true);
  assert.equal(isUnchangedSincePreview({ relativePath: "a", bytes: 3, mtimeMs: 10 }, { bytes: 4, mtimeMs: 10 }), false);
  assert.equal(isUnchangedSincePreview({ relativePath: "a", bytes: 3, mtimeMs: 10 }, { bytes: 3, mtimeMs: 11 }), false);
  assert.equal(isUnchangedSincePreview({ relativePath: "a", bytes: 3, mtimeMs: 10 }, null), false);
});

test("calendar cleanup preserves the active daily release's provider copy", () => {
  const relativePaths = [
    "v2/runtime/provider/darwin-aarch64/2026.10.3.1/endpoint-local/orvlet-builtin.json",
    "v2/runtime/provider/darwin-aarch64/2026.10.3.2/endpoint-local/orvlet-builtin.json",
    "v2/runtime/provider/darwin-aarch64/2026.10.3.2/endpoint-old/orvlet-builtin.json",
    "v2/runtime/provider/darwin-aarch64/3.14.0/endpoint-local/orvlet-builtin.json",
    "v2/runtime/provider/linux-x86_64/2026.10.3.1/endpoint-local/orvlet-builtin.json",
  ];
  const candidates = relativePaths.map((relativePath) => ({ relativePath, bytes: 10, mtimeMs: NOW - DAY }));
  const stale = planStorageCleanupFiles({
    groupId: "staleRuntimeCopies", candidates, context, now: NOW,
    appVersion: "2026.10.3.2", platform: "darwin-aarch64",
  });
  assert.deepEqual(stale.map((item) => item.relativePath), [relativePaths[0], relativePaths[2], relativePaths[3]]);
});

async function writeAged(root: string, relativePath: string, content: string, ageMs: number): Promise<string> {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const time = new Date(Date.now() - ageMs);
  await utimes(path, time, time);
  return path;
}

function waitForFinal(progress: StorageCleanupProgress[]): Promise<StorageCleanupProgress> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const last = progress.at(-1);
      if (last && last.status !== "running") return resolve(last);
      if (Date.now() - started > 10_000) return reject(new Error("cleanup did not finish"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("preview lists candidates, a run deletes only unchanged previewed files and never user data", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-cleanup-test-")));
  const root = join(base, ".orvlet");
  try {
    const cache = await writeAged(root, "cli/image-cache/old.png", "x".repeat(100), 3 * DAY);
    const oldVideo = await writeAged(root, "cli/video-cache/old.mp4", "v".repeat(40), 3 * DAY);
    const changed = await writeAged(root, "cache/changed.bin", "y".repeat(50), 3 * DAY);
    const freshCache = await writeAged(root, "cache/fresh.bin", "z", 60_000);
    const oldLog = await writeAged(root, "v2/logs/2026-09-01.log", "log", 20 * DAY);
    const stale = await writeAged(root, "v2/runtime/provider/darwin-aarch64/3.13.0/endpoint-local/orvlet-builtin.json", "{}", 20 * DAY);
    const active = await writeAged(root, "v2/runtime/provider/darwin-aarch64/3.14.0/endpoint-local/orvlet-builtin.json", "{}", 20 * DAY);
    const userData = [
      await writeAged(root, "v2/tasks-index.sqlite", "db", 30 * DAY),
      await writeAged(root, "cli/db/db.sqlite", "db", 30 * DAY),
      await writeAged(root, "v2/setting.json", "{}", 30 * DAY),
      await writeAged(root, "cli/memories/p/MEMORY.md", "m", 30 * DAY),
    ];
    const progress: StorageCleanupProgress[] = [];
    const controller = createStorageCleanupController({
      roots: { resolveRoots: async () => [{ id: "home", path: root, hasCustomDataBaseDir: false }] },
      cleaner: createFsStorageCleaner(),
      now: Date.now,
      appVersion: "3.14.0",
      platform: "darwin-aarch64",
      emit: (item) => progress.push(item),
    });
    const preview = await controller.previewCleanup();
    const group = (id: string) => preview.groups.find((item) => item.id === id);
    assert.equal(group("caches")?.fileCount, 3);
    assert.equal(group("oldLogs")?.fileCount, 1);
    assert.equal(group("staleRuntimeCopies")?.fileCount, 1);
    assert.equal(group("orphanedWorktrees")?.selectedByDefault, false);
    // The preview itself deletes nothing.
    await stat(cache);

    // A file that changes after the preview is kept.
    await writeFile(changed, "y".repeat(60));
    await controller.runCleanup({ previewId: preview.previewId, groupIds: ["caches", "oldLogs", "staleRuntimeCopies"] });
    const final = await waitForFinal(progress);
    assert.equal(final.status, "complete");
    assert.equal(final.deletedCount, 4);
    assert.equal(final.skippedCount, 1);
    assert.equal(final.freedBytes, 100 + 40 + 3 + 2);
    await assert.rejects(stat(cache));
    await assert.rejects(stat(oldVideo));
    await assert.rejects(stat(oldLog));
    await assert.rejects(stat(stale));
    await stat(changed);
    await stat(freshCache);
    await stat(active);
    for (const path of userData) await stat(path);
    // The scope directory itself stays.
    await stat(join(root, "cli/image-cache"));
    await stat(join(root, "cli/video-cache"));

    // A preview is used at most once.
    await assert.rejects(controller.runCleanup({ previewId: preview.previewId, groupIds: ["caches"] }), /out of date/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("cancel stops a run before the next file", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-cleanup-cancel-")));
  const root = join(base, ".orvlet");
  try {
    for (let index = 0; index < 40; index += 1) {
      await writeAged(root, `tmp/file-${index}.bin`, "data", 3 * DAY);
    }
    const progress: StorageCleanupProgress[] = [];
    let cancel: (() => void) | null = null;
    const fsCleaner = createFsStorageCleaner();
    // Cancel as soon as the first file is processed.
    const cleaner = {
      ...fsCleaner,
      deleteFilesIfUnchanged: (rootPath: string, targets: Parameters<NonNullable<typeof fsCleaner.deleteFilesIfUnchanged>>[1], options: Parameters<NonNullable<typeof fsCleaner.deleteFilesIfUnchanged>>[2]) =>
        fsCleaner.deleteFilesIfUnchanged!(rootPath, targets, {
          ...options,
          onItem: (...args) => {
            options.onItem(...args);
            cancel?.();
          },
        }),
    };
    const controller = createStorageCleanupController({
      roots: { resolveRoots: async () => [{ id: "home", path: root, hasCustomDataBaseDir: false }] },
      cleaner,
      now: Date.now,
      emit: (item) => {
        progress.push(item);
        cancel = () => void controller.cancelCleanup(item.runId);
      },
    });
    const preview = await controller.previewCleanup();
    await controller.runCleanup({ previewId: preview.previewId, groupIds: ["caches"] });
    const final = await waitForFinal(progress);
    assert.equal(final.status, "cancelled");
    assert.ok(final.deletedCount < 40);
    const left = await readdir(join(root, "tmp"));
    assert.equal(left.length, 40 - final.deletedCount);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

const execFileAsync = promisify(execFile);
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
  return stdout;
}

test("orphaned worktrees are listed read-only and removed only when selected", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-cleanup-worktree-")));
  const repo = join(base, "repo");
  const managedRoot = join(base, "data", "worktrees");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "one\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const orphan = await service.create({ workspacePath: repo, taskId: "orphan" });
    const kept = await service.create({ workspacePath: repo, taskId: "kept" });
    await rm(join(orphan.worktreePath, ".git"));
    await git(repo, "worktree", "prune");

    const adapter = createOrphanedWorktreeAdapter(service);
    const listed = await adapter.listOrphanedWorktrees();
    assert.deepEqual(listed.map((item) => item.directory), [orphan.worktreePath]);
    assert.ok((listed[0]?.bytes ?? 0) > 0);
    // Listing is read-only.
    await stat(orphan.worktreePath);

    const progress: StorageCleanupProgress[] = [];
    const controller = createStorageCleanupController({
      roots: { resolveRoots: async () => [] },
      cleaner: createFsStorageCleaner(),
      worktrees: adapter,
      now: Date.now,
      emit: (item) => progress.push(item),
    });
    const preview = await controller.previewCleanup();
    assert.equal(preview.groups.find((group) => group.id === "orphanedWorktrees")?.entries.length, 1);
    await controller.runCleanup({ previewId: preview.previewId, groupIds: ["orphanedWorktrees"] });
    const final = await waitForFinal(progress);
    assert.equal(final.status, "complete");
    await assert.rejects(stat(orphan.worktreePath));
    await stat(kept.worktreePath);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
