// Row 1762 (specs/worktrees.md, "Permanent worktrees"): a permanent worktree is created from a project's menu,
// shows as its own managed project, hosts as many tasks as the user starts, and is never offered for cleanup,
// parked by the archive or keep-limit rules, or removed unless the user removes it. Real temporary repositories
// and the real worktree service; the clock is injected.
import assert from "node:assert/strict";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createWorktreeParkingAdmission } from "../src/git/worktreeParkingAdmission.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const DAY = 24 * 60 * 60 * 1000;
const exists = (path: string) => lstat(path).then(() => true, () => false);

async function fixture(t: test.TestContext) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-permanent-worktree-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const repo = await initRepo(join(temp.path, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", { "tracked.txt": "base\n" });
  let clock = Date.parse("2026-10-01T09:00:00Z");
  const service = createGitWorktreeService({
    managedRoot: () => join(temp.path, "data", "worktrees"),
    parkingActivity: async () => ({ busy: false }),
    parkingAdmission: createWorktreeParkingAdmission(),
    now: () => new Date(clock),
  });
  return { repo, service, advance: (days: number) => void (clock += days * DAY) };
}

test("a permanent worktree is recorded as such and listed as a managed project of its own", async (t) => {
  const { repo, service } = await fixture(t);
  const permanent = await service.create({ workspacePath: repo, title: "Long running refactor", permanent: true });
  const ordinary = await service.create({ workspacePath: repo, title: "Quick fix" });
  assert.equal(permanent.metadata.permanent, true);
  assert.equal(ordinary.metadata.permanent, undefined);
  assert.equal(permanent.metadata.createdBy, "user");
  const listed = await service.list({ workspacePath: repo });
  const entry = listed.worktrees.find((item) => item.path === permanent.worktreePath);
  assert.equal(entry?.isManaged, true);
  assert.equal(entry?.metadata?.permanent, true);
  // Seen from inside, it is the current managed worktree of its parent project (a sidebar project of its own).
  const inside = await service.list({ workspacePath: permanent.worktreePath });
  const current = inside.worktrees.find((item) => item.isCurrent);
  assert.equal(current?.metadata?.permanent, true);
  assert.equal(current?.metadata?.parentWorkspacePath, repo);
  // Only a user-created worktree can be permanent: a workflow worktree ignores the flag.
  const workflowLike = await service.create({ workspacePath: repo, title: "Workflow", createdBy: "workflow", permanent: true });
  assert.equal(workflowLike.metadata.permanent, undefined);
});

test("cleanup never offers a permanent worktree, even merged, clean and old; an ordinary one is offered", async (t) => {
  const { repo, service, advance } = await fixture(t);
  const permanent = await service.create({ workspacePath: repo, title: "Keep me", taskId: "keep-me", permanent: true });
  const ordinary = await service.create({ workspacePath: repo, title: "Throwaway", taskId: "throwaway" });
  advance(30);
  const listed = await service.listCleanupCandidates({ workspacePath: repo, olderThanDays: 7 });
  assert.deepEqual(listed.candidates.map((candidate) => candidate.path), [ordinary.worktreePath], JSON.stringify(listed.kept));
  const kept = listed.kept.find((item) => item.path === permanent.worktreePath);
  assert.match(kept?.reason ?? "", /permanent worktree/u);
  const cleaned = await service.cleanup({ workspacePath: repo, worktreePaths: [permanent.worktreePath, ordinary.worktreePath], olderThanDays: 7 });
  assert.deepEqual(cleaned.removed, [ordinary.worktreePath]);
  assert.equal(await exists(permanent.worktreePath), true, "a permanent worktree cannot be cleaned up through the list");
});

test("archiving all its tasks and the keep limit never park a permanent worktree", async (t) => {
  const { repo, service, advance } = await fixture(t);
  const permanent = await service.create({ workspacePath: repo, title: "Home base", taskId: "home-base", permanent: true });
  advance(1);
  const other = await service.create({ workspacePath: repo, title: "Other", taskId: "other" });
  for (const path of [permanent.worktreePath, other.worktreePath]) await service.noteUse({ workspacePath: path, event: "archived" });
  advance(90);
  const noTasks = { hasUnarchivedTasks: async () => false };
  const result = await service.runRetention({ archivedAfterDays: 30, keepLimit: 1 }, noTasks);
  assert.deepEqual(result.parked.map((item) => item.worktreePath), [other.worktreePath], JSON.stringify(result));
  assert.equal(await exists(permanent.worktreePath), true, "kept on disk");
  // With the keep limit alone the permanent one still stays.
  const again = await service.runRetention({ archivedAfterDays: null, keepLimit: 1 }, noTasks);
  assert.ok(!again.parked.some((item) => item.worktreePath === permanent.worktreePath));
  assert.equal(await exists(permanent.worktreePath), true);
});

test("the user can still remove a permanent worktree; it is not protected from an explicit removal", async (t) => {
  const { repo, service } = await fixture(t);
  const permanent = await service.create({ workspacePath: repo, title: "Done with it", taskId: "done-with-it", permanent: true });
  await writeFile(join(permanent.worktreePath, "scratch.txt"), "x\n");
  const dirty = await service.remove({ workspacePath: repo, worktreePath: permanent.worktreePath });
  assert.equal(dirty.removed, false, "the usual dirty check still applies");
  const removed = await service.remove({ workspacePath: repo, worktreePath: permanent.worktreePath, discardChanges: true });
  assert.equal(removed.removed, true);
  assert.equal(await exists(permanent.worktreePath), false);
});
