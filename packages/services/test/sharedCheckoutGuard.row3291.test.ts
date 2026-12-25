// Row #3291 (specs/worktrees.md): shared-checkout active-turn ref-switch admission & git auto-gc disable.
// Run: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/sharedCheckoutGuard.row3291.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ALWAYS_CONFIG } from "@orvlet/shared/node/hardened-git";
import { createGitService } from "../src/git/gitService.js";
import { createGitEnvironmentProvider } from "../src/git/providers/gitEnvironmentProvider.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import {
  busyTasksInSharedCheckout,
  createSharedCheckoutGuard,
  describeBusySharedCheckout,
  type ActiveCheckoutTask,
} from "../src/git/sharedCheckoutGuard.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd });

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.name", "Test");
  await git(dir, "config", "user.email", "test@example.invalid");
  await git(dir, "config", "commit.gpgsign", "false");
  await writeFile(join(dir, "README.md"), "hello\n");
  await git(dir, "add", "README.md");
  await git(dir, "commit", "-q", "-m", "initial");
  await git(dir, "branch", "feature");
}

test("ALWAYS_CONFIG disables git gc.auto and maintenance.auto across all trust levels", () => {
  const entries = new Map(ALWAYS_CONFIG);
  assert.equal(entries.get("gc.auto"), "0");
  assert.equal(entries.get("maintenance.auto"), "false");
});

test("busyTasksInSharedCheckout isolates remote workspaces sharing identical paths", () => {
  const active: ActiveCheckoutTask[] = [
    {
      taskId: "t1",
      title: "Build server",
      workspacePath: "/srv/app",
      workspaceIdentity: "ssh://host-a/srv/app",
    },
  ];

  // Different remote identity with the same path string must NOT collide.
  assert.deepEqual(
    busyTasksInSharedCheckout({
      target: { workspacePath: "/srv/app", workspaceIdentity: "ssh://host-b/srv/app" },
      targetRoot: null,
      activeTasks: active,
    }),
    [],
  );

  // Same remote identity DOES block.
  const sameRemote = busyTasksInSharedCheckout({
    target: { workspacePath: "/srv/app", workspaceIdentity: "ssh://host-a/srv/app" },
    targetRoot: null,
    activeTasks: active,
  });
  assert.equal(sameRemote.length, 1);
  assert.equal(sameRemote[0]?.taskId, "t1");
  assert.match(describeBusySharedCheckout(["Build server"]), /'Build server' is still working/u);
  assert.match(describeBusySharedCheckout(["One", "Two", "Three"]), /'One', 'Two' and 1 more are still working/u);
});

test("sharedCheckoutGuard refuses ref switches in shared checkout (and subdirectories) while allowing linked worktrees and nested repos", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-shared-checkout-")));
  const repo = join(base, "repo");
  const subDir = join(repo, "packages", "web");
  const nestedRepo = join(repo, "vendor", "nested-repo");
  const linkedWorktree = join(base, "wt-1");
  try {
    await initRepo(repo);
    await mkdir(subDir, { recursive: true });
    await initRepo(nestedRepo);
    await git(repo, "worktree", "add", "-q", "-b", "wt-branch", linkedWorktree, "HEAD");

    let activeTasks: ActiveCheckoutTask[] = [
      { taskId: "task-1", title: "Refactor API", workspacePath: repo },
    ];
    const guard = createSharedCheckoutGuard({
      git: createGitCommandProvider(),
      listActiveTasks: async () => activeTasks,
    });
    const service = createGitService({ sharedCheckoutGuard: guard });

    // 1. Sibling branch switch at repo root is refused and HEAD stays on main.
    const rootSwitch = await service.switchBranch({ workspacePath: repo, targetBranchName: "feature" });
    assert.equal(rootSwitch.ok, false);
    assert.equal(rootSwitch.didChange, false);
    assert.match(rootSwitch.issues[0]?.message ?? "", /'Refactor API' is still working in this checkout/u);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");

    // 2. Branch switch from a nested subdirectory of the same checkout is also refused.
    const subSwitch = await service.switchBranch({ workspacePath: subDir, targetBranchName: "feature" });
    assert.equal(subSwitch.ok, false);
    assert.match(subSwitch.issues[0]?.message ?? "", /Refactor API/u);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");

    // 3. Create-and-switch is refused too.
    const createRes = await service.createBranchAndSwitch({ workspacePath: subDir, branchName: "new-branch" });
    assert.equal(createRes.ok, false);
    assert.equal(createRes.created, false);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");

    // 4. Independent linked worktree switches freely even while parent repo has an active task.
    const wtCreate = await service.createBranchAndSwitch({
      workspacePath: linkedWorktree,
      branchName: "wt-next",
    });
    assert.equal(wtCreate.ok, true);
    assert.equal((await git(linkedWorktree, "branch", "--show-current")).stdout.trim(), "wt-next");

    // 5. Nested independent Git repository inside the parent directory switches freely.
    const nestedSwitch = await service.switchBranch({
      workspacePath: nestedRepo,
      targetBranchName: "feature",
    });
    assert.equal(nestedSwitch.ok, true);
    assert.equal((await git(nestedRepo, "branch", "--show-current")).stdout.trim(), "feature");

    // 6. Once the active task finishes, switching in the parent checkout succeeds.
    activeTasks = [];
    const afterDone = await service.switchBranch({ workspacePath: repo, targetBranchName: "feature" });
    assert.equal(afterDone.ok, true);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "feature");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("Local Host Git binary discovery strips inherited overrides and disables maintenance on --version", {
  skip: process.platform === "win32",
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "git-discovery-"));
  const candidate = join(dir, "git");
  const overrides = {
    ORVLET_GIT_BINARY: candidate,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "gc.auto",
    GIT_CONFIG_VALUE_0: "9",
  };
  const original = { ...process.env };
  try {
    await writeFile(candidate, `#!/bin/sh
set -eu
test "$1" = --version
test "$GIT_CONFIG_COUNT" = 2
test "$GIT_CONFIG_KEY_0=$GIT_CONFIG_VALUE_0" = gc.auto=0
test "$GIT_CONFIG_KEY_1=$GIT_CONFIG_VALUE_1" = maintenance.auto=false
echo 'git version 2.51.0'
`, { mode: 0o700 });
    Object.assign(process.env, overrides);
    assert.equal(await createGitEnvironmentProvider().resolveGitBinary(), candidate);
  } finally {
    for (const key of Object.keys(overrides)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    await rm(dir, { recursive: true, force: true });
  }
});
