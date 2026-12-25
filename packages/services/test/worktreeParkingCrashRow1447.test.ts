// Row 1447: Park and Restore survive a real process crash (SIGKILL) at each Git step that changes the
// checkout. A fresh service recovers every window without losing or reapplying saved work, and keeps the
// original task, branch and path. Spec: specs/worktrees.md, "Explicit Park and original-checkout restore".
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createWorktreeParkingAdmission } from "../src/git/worktreeParkingAdmission.js";

const exec = promisify(execFile);
const child = join(import.meta.dirname, "worktreeParkingCrashChild.row1447.ts");
async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } })).stdout.trim();
}

interface Fixture { root: string; repo: string; path: string; branch: string; service: ReturnType<typeof createGitWorktreeService>; admission: ReturnType<typeof createWorktreeParkingAdmission> }

/** A fresh service, as after an app restart. */
function freshService(root: string) {
  const admission = createWorktreeParkingAdmission();
  return { admission, service: createGitWorktreeService({ parkingActivity: async () => ({ busy: false }), parkingAdmission: admission,
    externalParkingUse: async () => {}, managedRoot: () => join(root, "managed") }) };
}

async function fixture(run: (input: Fixture) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-park-crash-")));
  const repo = join(root, "repo");
  try {
    await mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "tracked"), "base\n");
    await writeFile(join(repo, "script.sh"), "#!/bin/sh\n");
    await git(repo, "add", "tracked", "script.sh");
    await git(repo, "commit", "-qm", "base");
    const { service, admission } = freshService(root);
    const created = await service.create({ workspacePath: repo, title: "Unfinished", taskId: "original-task" });
    const path = created.worktreePath;
    // Unfinished work: staged and unstaged versions of one file, a mode change, and untracked files.
    await writeFile(join(path, "tracked"), "staged\n");
    await git(path, "add", "tracked");
    await writeFile(join(path, "tracked"), "unstaged\n");
    await chmod(join(path, "script.sh"), 0o755);
    await mkdir(join(path, "notes"));
    await writeFile(join(path, "notes", "draft.md"), "untracked draft\n");
    await writeFile(join(path, "private.txt"), "private\n", { mode: 0o600 });
    await run({ root, repo, path, branch: created.branch, service, admission });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function crash(input: Record<string, unknown>): Promise<void> {
  const proc = spawn(process.execPath, ["--import", "tsx", child, JSON.stringify(input)], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  proc.stdout.on("data", (chunk: Buffer) => (output += chunk));
  proc.stderr.on("data", (chunk: Buffer) => (output += chunk));
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => proc.on("close", (c, s) => resolve([c, s])));
  assert.equal(signal, "SIGKILL", `the child must die at the crash step (code ${code}): ${output}`);
}

/** The full unfinished work, index and modes are back in the original checkout. */
async function assertRestored(path: string) {
  assert.equal(await readFile(join(path, "tracked"), "utf8"), "unstaged\n");
  assert.equal(await git(path, "show", ":tracked"), "staged");
  assert.equal((await stat(join(path, "script.sh"))).mode & 0o777, 0o755);
  assert.equal(await readFile(join(path, "notes", "draft.md"), "utf8"), "untracked draft\n");
  assert.equal((await stat(join(path, "private.txt"))).mode & 0o777, 0o600);
}

async function stateOf(service: Fixture["service"], repo: string, recoveryId?: string) {
  const captures = (await service.listParking({ workspacePath: repo })).captures;
  return (recoveryId ? captures.find((capture) => capture.recoveryId === recoveryId) : captures[0])?.state;
}

test("Park killed before Git removes the checkout keeps the unchanged checkout usable", async () => fixture(async ({ root, repo, path, branch }) => {
  await crash({ root, repo, operation: "park", worktreePath: path, step: "worktree remove", when: "before" });
  const { service, admission } = freshService(root);
  assert.equal(await stateOf(service, repo), "interrupted");
  await assert.rejects(admission.acquireUse({ workspacePath: path }), /parked/u, "use stays blocked until the transaction is resolved");
  const recoveryId = (await service.listParking({ workspacePath: repo })).captures[0]!.recoveryId;
  const resolved = await service.restoreParked({ workspacePath: repo, recoveryId, confirm: true });
  assert.equal(resolved.checkout.worktreePath, path);
  assert.equal(resolved.checkout.metadata.taskId, "original-task");
  assert.equal(resolved.alreadyRecovered, true);
  assert.equal(await git(path, "symbolic-ref", "--short", "HEAD"), branch);
  await assertRestored(path);
  (await admission.acquireUse({ workspacePath: path })).release();
  assert.equal(await stateOf(service, repo, recoveryId), "captured");
}));

test("Park killed right after Git removes the checkout restores everything from the capture", async () => fixture(async ({ root, repo, path, branch }) => {
  await crash({ root, repo, operation: "park", worktreePath: path, step: "worktree remove", when: "after" });
  await assert.rejects(lstat(path), { code: "ENOENT" });
  const { service, admission } = freshService(root);
  assert.equal(await stateOf(service, repo), "interrupted");
  assert.equal(await git(repo, "branch", "--list", branch), branch, "the branch survives");
  const recoveryId = (await service.listParking({ workspacePath: repo })).captures[0]!.recoveryId;
  const restored = await service.restoreParked({ workspacePath: repo, recoveryId, confirm: true });
  assert.equal(restored.checkout.metadata.taskId, "original-task");
  assert.equal(await git(path, "symbolic-ref", "--short", "HEAD"), branch);
  await assertRestored(path);
  (await admission.acquireUse({ workspacePath: path })).release();
  assert.equal(await stateOf(service, repo, recoveryId), "restored");
}));

test("Park killed after the directory vanished but before Git unregistered it restores into the same path", async () => fixture(async ({ root, repo, path }) => {
  await crash({ root, repo, operation: "park", worktreePath: path, step: "worktree remove", when: "delete-directory-before" });
  assert.match(await git(repo, "worktree", "list", "--porcelain"), new RegExp(`worktree ${path}`, "u"), "Git still registers the missing path");
  const { service } = freshService(root);
  const recoveryId = (await service.listParking({ workspacePath: repo })).captures[0]!.recoveryId;
  await service.restoreParked({ workspacePath: repo, recoveryId, confirm: true });
  await assertRestored(path);
  assert.equal((await git(repo, "worktree", "list", "--porcelain")).split(`worktree ${path}\n`).length, 2, "exactly one registration");
}));

test("an interrupted Park whose remaining checkout changed is retained, never deleted, and restores after it is moved away", async () => fixture(async ({ root, repo, path }) => {
  await crash({ root, repo, operation: "park", worktreePath: path, step: "worktree remove", when: "before" });
  await writeFile(join(path, "notes", "draft.md"), "edited after the crash\n");
  const { service } = freshService(root);
  const recoveryId = (await service.listParking({ workspacePath: repo })).captures[0]!.recoveryId;
  await assert.rejects(service.restoreParked({ workspacePath: repo, recoveryId, confirm: true }), /interrupted.*retained/u);
  assert.equal(await readFile(join(path, "notes", "draft.md"), "utf8"), "edited after the crash\n");
  const aside = `${path}-inspected`;
  await rename(path, aside);
  await service.restoreParked({ workspacePath: repo, recoveryId, confirm: true });
  await assertRestored(path);
  assert.equal(await readFile(join(aside, "notes", "draft.md"), "utf8"), "edited after the crash\n");
}));

test("Restore killed before or after Git recreates the checkout finishes once without reapplying", async () => {
  for (const when of ["before", "after"] as const) {
    await fixture(async ({ root, repo, path, service }) => {
      const parked = await service.parkCheckout({ workspacePath: repo, worktreePath: path, confirm: true });
      await crash({ root, repo, operation: "restore", recoveryId: parked.recoveryId, step: "worktree add", when });
      const fresh = freshService(root);
      assert.equal(await stateOf(fresh.service, repo, parked.recoveryId), "restoring", when);
      const restored = await fresh.service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true });
      assert.equal(restored.checkout.metadata.taskId, "original-task");
      await assertRestored(path);
      const again = await fresh.service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true });
      assert.equal(again.alreadyRecovered, true);
      await assertRestored(path);
    });
  }
});

test("Restore killed after saved changes were partly applied refuses to apply them again and retains the checkout", async () => fixture(async ({ root, repo, path, service }) => {
  const parked = await service.parkCheckout({ workspacePath: repo, worktreePath: path, confirm: true });
  await crash({ root, repo, operation: "restore", recoveryId: parked.recoveryId, step: "stash apply", when: "after" });
  const fresh = freshService(root);
  await assert.rejects(fresh.service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true }), /retained/u);
  assert.equal(await git(path, "show", ":tracked"), "staged", "the partial checkout is untouched");
  await assert.rejects(lstat(join(path, "notes", "draft.md")), { code: "ENOENT" });
  await assert.rejects(fresh.admission.acquireUse({ workspacePath: path }), /parked|incomplete/u);
  await rename(path, `${path}-partial`);
  await fresh.service.restoreParked({ workspacePath: repo, recoveryId: parked.recoveryId, confirm: true });
  await assertRestored(path);
}));
