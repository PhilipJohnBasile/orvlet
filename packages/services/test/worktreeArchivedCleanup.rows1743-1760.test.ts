// Rows 1743 and 1760 (specs/worktrees.md, "Archived worktree cleanup"): an archived task's worktree
// stays on disk until the day limit, is then parked (verified snapshot first, then the checkout is
// removed, the branch kept) and restored with every change; the keep limit parks the least recently
// used. Real temporary repositories and the real worktree service; the clock is injected.
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createWorktreeParkingAdmission } from "../src/git/worktreeParkingAdmission.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const DAY = 24 * 60 * 60 * 1000;

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

async function fixture(t: test.TestContext) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-archived-cleanup-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const repo = await initRepo(join(temp.path, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", { "tracked.txt": "base\n", ".gitignore": "*.log\n" });
  let clock = Date.parse("2026-10-01T09:00:00Z");
  const service = createGitWorktreeService({
    managedRoot: () => join(temp.path, "data", "worktrees"),
    parkingActivity: async () => ({ busy: false }),
    parkingAdmission: createWorktreeParkingAdmission(),
    now: () => new Date(clock),
  });
  return {
    repo,
    service,
    advance: (days: number) => {
      clock += days * DAY;
    },
  };
}

test("rows 1743/1760: an archived task's worktree is kept until the limit, then saved, removed and restored with its changes", async (t) => {
  const { repo, service, advance } = await fixture(t);
  const created = await service.create({ workspacePath: repo, title: "Unfinished", taskId: "unfinished" });
  const path = created.worktreePath;
  // Staged, unstaged and untracked work in the worktree.
  await writeFile(join(path, "tracked.txt"), "staged\n");
  await git(path, "add", "tracked.txt");
  await writeFile(join(path, "tracked.txt"), "unstaged\n");
  await writeFile(join(path, "notes.md"), "untracked\n");

  assert.deepEqual(await service.noteUse({ workspacePath: path, event: "archived" }), { recorded: true });
  const policy = { archivedAfterDays: 30, keepLimit: null };
  const noTasks = { hasUnarchivedTasks: async () => false };

  advance(29);
  const early = await service.runRetention(policy, noTasks);
  assert.deepEqual(early.parked, []);
  assert.equal(await readFile(join(path, "notes.md"), "utf8"), "untracked\n", "kept on disk before 30 days");

  // Opening the task restarts the wait.
  await service.noteUse({ workspacePath: path, event: "opened" });
  advance(2);
  assert.deepEqual((await service.runRetention(policy, noTasks)).parked, []);

  // A task of the worktree that is not archived keeps it, whatever the dates.
  advance(40);
  assert.deepEqual((await service.runRetention(policy, { hasUnarchivedTasks: async () => true })).parked, []);
  assert.equal(await exists(path), true);

  const due = await service.runRetention(policy, noTasks);
  assert.equal(due.parked.length, 1, JSON.stringify(due.kept));
  assert.equal(due.parked[0]?.reason, "archived");
  assert.equal(await exists(path), false, "the checkout is removed after the snapshot");
  assert.equal(await git(repo, "branch", "--list", created.branch), created.branch, "the branch is kept");

  const parked = await service.findParked({ workspacePath: path });
  assert.ok(parked, "the snapshot is found from the original path");
  assert.equal(parked.recoveryId, due.parked[0]?.recoveryId);
  assert.equal(parked.parentWorkspacePath, repo);
  assert.equal(parked.reason, "archived");
  assert.ok(parked.parkedAt);

  const restored = await service.restoreParked({ workspacePath: parked.parentWorkspacePath, recoveryId: parked.recoveryId, confirm: true });
  assert.equal(restored.checkout.worktreePath, path);
  assert.equal(await readFile(join(path, "tracked.txt"), "utf8"), "unstaged\n");
  assert.equal(await git(path, "show", ":tracked.txt"), "staged");
  assert.equal(await readFile(join(path, "notes.md"), "utf8"), "untracked\n");
  assert.equal(await service.findParked({ workspacePath: path }), null, "restored: nothing left to offer");

  // Unarchived: the archive date is cleared, so the worktree is no longer a candidate.
  await service.noteUse({ workspacePath: path, event: "unarchived" });
  advance(60);
  assert.deepEqual((await service.runRetention(policy, noTasks)).parked, []);
});

test("rows 1743/1760: the keep limit parks the least recently used worktrees; unsaveable changes keep a worktree", async (t) => {
  const { repo, service, advance } = await fixture(t);
  const oldest = await service.create({ workspacePath: repo, title: "Oldest", taskId: "oldest" });
  advance(1);
  const middle = await service.create({ workspacePath: repo, title: "Middle", taskId: "middle" });
  advance(1);
  const newest = await service.create({ workspacePath: repo, title: "Newest", taskId: "newest" });
  advance(1);
  // The oldest one was opened last, so it is the most recently used.
  await service.noteUse({ workspacePath: oldest.worktreePath, event: "opened" });
  await writeFile(join(middle.worktreePath, "work.txt"), "middle work\n");
  // An ignored file cannot be part of a verified snapshot: Park refuses and the worktree is kept.
  await mkdir(join(newest.worktreePath, "logs"), { recursive: true });
  await writeFile(join(newest.worktreePath, "debug.log"), "ignored\n");

  const result = await service.runRetention({ archivedAfterDays: null, keepLimit: 1 });
  assert.deepEqual(result.parked.map((entry) => [entry.worktreePath, entry.reason]), [[middle.worktreePath, "keep-limit"]]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0]?.worktreePath, newest.worktreePath);
  assert.match(result.kept[0]?.reason ?? "", /ignored/i);
  assert.equal(await exists(oldest.worktreePath), true);
  assert.equal(await exists(middle.worktreePath), false);
  assert.equal(await readFile(join(newest.worktreePath, "debug.log"), "utf8"), "ignored\n");

  const parked = await service.findParked({ workspacePath: middle.worktreePath });
  assert.equal(parked?.reason, "keep-limit");
  await service.restoreParked({ workspacePath: repo, recoveryId: parked!.recoveryId, confirm: true });
  assert.equal(await readFile(join(middle.worktreePath, "work.txt"), "utf8"), "middle work\n");

  // Off: nothing happens.
  assert.deepEqual(await service.runRetention({ archivedAfterDays: null, keepLimit: null }), { parked: [], kept: [] });
});

test("row 1743: unarchiving a task whose worktree was cleaned up brings it back with its changes", async (t) => {
  const { recordTaskArchivedChange } = await import("../src/git/worktreeArchiveBookkeeping.js");
  const { repo, service, advance } = await fixture(t);
  const created = await service.create({ workspacePath: repo, title: "Paused", taskId: "paused" });
  await writeFile(join(created.worktreePath, "draft.md"), "half done\n");
  assert.deepEqual(await recordTaskArchivedChange(service, { workspacePath: created.worktreePath }, true), { restored: false });
  advance(31);
  assert.equal((await service.runRetention({ archivedAfterDays: 30, keepLimit: null }, { hasUnarchivedTasks: async () => false })).parked.length, 1);
  assert.equal(await exists(created.worktreePath), false);
  // Unarchive (the task service's hook) restores the checkout and clears the archive date.
  assert.deepEqual(await recordTaskArchivedChange(service, { workspacePath: created.worktreePath }, false), { restored: true });
  assert.equal(await readFile(join(created.worktreePath, "draft.md"), "utf8"), "half done\n");
  advance(60);
  assert.deepEqual((await service.runRetention({ archivedAfterDays: 30, keepLimit: null }, { hasUnarchivedTasks: async () => false })).parked, []);
  // A remote identity never touches local metadata.
  assert.deepEqual(await recordTaskArchivedChange(service, { workspacePath: created.worktreePath, workspaceIdentity: "remote:ssh://box/x" }, true), { restored: false });
});
