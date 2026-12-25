// Row #3291 (specs/worktrees.md): shared-checkout active-turn ref-switch admission & PR checkout integration proof.
// Run: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/sharedCheckoutActiveTurnIntegration.row3291.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ALWAYS_CONFIG } from "@orvlet/shared/node/hardened-git";
import { createAppControlHost } from "../src/session/appControlHost.js";
import { createGitHubService, type PullRequestCheckoutInfo } from "../src/git/githubService.js";
import { createGitService } from "../src/git/gitService.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { checkoutPullRequest, type PullRequestCheckoutDeps } from "../src/git/pullRequestCheckout.js";
import {
  createSharedCheckoutGuard,
  type ActiveCheckoutTask,
} from "../src/git/sharedCheckoutGuard.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd });

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.name", "Integration Test");
  await git(dir, "config", "user.email", "integration@example.invalid");
  await git(dir, "config", "commit.gpgsign", "false");
  await writeFile(join(dir, "README.md"), "# Shared Checkout Integration\n");
  await git(dir, "add", "README.md");
  await git(dir, "commit", "-q", "-m", "initial commit");
  await git(dir, "branch", "feature");
  await git(dir, "branch", "topic-staging");
}

test("hardened git config permanently disables gc.auto and maintenance.auto", () => {
  const map = new Map(ALWAYS_CONFIG);
  assert.equal(map.get("gc.auto"), "0", "gc.auto must be disabled to prevent corrupting active checkouts");
  assert.equal(map.get("maintenance.auto"), "false", "maintenance.auto must be disabled during active turns");
});

test("shared checkout active-turn lifecycle: admission gating, worktree isolation, PR checkout, and post-turn settlement", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-active-turn-integ-")));
  const repo = join(base, "repo");
  const subDir = join(repo, "packages", "core");
  const linkedWorktree = join(base, "linked-wt");
  const prWorktree = join(base, "pr-wt-101");

  try {
    await initRepo(repo);
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "index.ts"), "export const core = true;\n");
    await git(repo, "add", "packages/core/index.ts");
    await git(repo, "commit", "-q", "-m", "add core package");

    // Add a linked worktree bound to main checkout
    await git(repo, "worktree", "add", "-q", "-b", "wt-branch", linkedWorktree, "HEAD");

    // Realistic multi-task active-turn state mirroring Local Host runtime (node.ts lines 2664-2692)
    const runningTurns = new Map<string, Set<string>>();
    const activeTurnTargets = new Map<string, { workspacePath: string; workspaceIdentity?: string }>();
    const taskIndex = new Map<string, { taskId: string; title: string; workspacePath: string }>();

    const gitCommands = createGitCommandProvider();
    const guard = createSharedCheckoutGuard({
      git: gitCommands,
      listActiveTasks: async (): Promise<ActiveCheckoutTask[]> => {
        const active: ActiveCheckoutTask[] = [];
        for (const [workspaceKey, sessionIds] of runningTurns.entries()) {
          if (sessionIds.size === 0) continue;
          const target = activeTurnTargets.get(workspaceKey);
          const workspacePath = target?.workspacePath ?? workspaceKey;
          for (const sessionId of sessionIds) {
            const meta = taskIndex.get(sessionId);
            active.push({
              taskId: sessionId,
              title: meta?.title?.trim() || "Active task",
              workspacePath: meta?.workspacePath ?? workspacePath,
            });
          }
        }
        return active;
      },
    });

    const service = createGitService({ sharedCheckoutGuard: guard });

    // Step 1: Idle checkout permits branch switching freely
    const idleSwitch = await service.switchBranch({ workspacePath: repo, targetBranchName: "feature" });
    assert.equal(idleSwitch.ok, true, "Idle checkout should switch branches without restriction");
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "feature");
    const backToMain = await service.switchBranch({ workspacePath: repo, targetBranchName: "main" });
    assert.equal(backToMain.ok, true);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");

    // Step 2: Task 1 begins active turn in the root checkout
    taskIndex.set("task-auth", {
      taskId: "task-auth",
      title: "Implement auth token refresh",
      workspacePath: repo,
    });
    runningTurns.set(repo, new Set(["task-auth"]));
    activeTurnTargets.set(repo, { workspacePath: repo });

    // Step 3: Ref switch in shared checkout is refused and names the blocking task
    const blockedRoot = await service.switchBranch({ workspacePath: repo, targetBranchName: "feature" });
    assert.equal(blockedRoot.ok, false);
    assert.equal(blockedRoot.didChange, false);
    assert.match(
      blockedRoot.issues[0]?.message ?? "",
      /'Implement auth token refresh' is still working in this checkout/u,
    );
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main", "HEAD must remain intact");

    // Step 4: Ref switch from nested subdirectory is also refused
    const blockedSub = await service.switchBranch({ workspacePath: subDir, targetBranchName: "feature" });
    assert.equal(blockedSub.ok, false);
    assert.match(blockedSub.issues[0]?.message ?? "", /Implement auth token refresh/u);

    const blockedSubCreate = await service.createBranchAndSwitch({
      workspacePath: subDir,
      branchName: "attempted-branch",
    });
    assert.equal(blockedSubCreate.ok, false);
    assert.equal(blockedSubCreate.created, false);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");

    const host = createAppControlHost({
      tasks: () => { throw new Error("Unexpected task-service call"); },
      emit: () => undefined,
      sharedCheckoutGuard: guard,
    });
    const propose = (workspacePath: string, sessionId: string, name: string, switchTo: boolean) =>
      host.handle({
        workspace: { workspacePath, workspaceKey: workspacePath, workspaceIdentity: workspacePath },
        sessionId,
        operation: { kind: "create_branch", name, switch: switchTo },
      });
    const alias = join(base, "linked-path");
    await symlink(subDir, alias, "dir");
    const blocked = await propose(alias, "task-agent", "agent-busy", true);
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /Implement auth token refresh/u);
    assert.equal((await git(repo, "branch", "--list", "agent-busy")).stdout, "");
    assert.equal((await propose(subDir, "task-agent", "agent-no-switch", false)).ok, true);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");
    assert.equal((await propose(subDir, "task-auth", "wrong-scope", true)).ok, false);
    assert.equal((await propose(repo, "task-auth", "caller-only", true)).ok, true);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "caller-only");
    await git(repo, "switch", "-q", "main");

    let forgeCalls = 0;
    const github = createGitHubService({
      sharedCheckoutGuard: guard,
      run: async () => { forgeCalls++; throw new Error("The CLI must not run"); },
    });
    const refused = await github.checkoutPullRequestHead({
      worktreePath: alias,
      repository: { host: "github.com", owner: "example", repo: "repo", remoteName: "origin", isEnterprise: false },
      number: 101,
    });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.error.message, /Implement auth token refresh/u);
    assert.equal(forgeCalls, 0);

    // Step 5: Multi-task concurrency — Task 2 begins active turn in subdirectory
    taskIndex.set("task-db", {
      taskId: "task-db",
      title: "Refactor database migrations",
      workspacePath: subDir,
    });
    runningTurns.get(repo)!.add("task-db");

    const another = await propose(repo, "task-auth", "second-busy", true);
    assert.equal(another.ok, false);
    assert.match(another.message, /Refactor database migrations/u);
    assert.doesNotMatch(another.message, /Implement auth token refresh/u);
    const multiBlocked = await service.switchBranch({ workspacePath: repo, targetBranchName: "feature" });
    assert.equal(multiBlocked.ok, false);
    const multiMsg = multiBlocked.issues[0]?.message ?? "";
    assert.ok(multiMsg.includes("Implement auth token refresh"));
    assert.ok(multiMsg.includes("Refactor database migrations"));
    assert.ok(multiMsg.includes("are still working in this checkout"));

    // Step 6: Linked worktree operates completely independently while main checkout is busy
    const wtSwitch = await service.switchBranch({
      workspacePath: linkedWorktree,
      targetBranchName: "topic-staging",
    });
    assert.equal(wtSwitch.ok, true, "Linked worktree must be allowed to switch branches");
    assert.equal(
      (await git(linkedWorktree, "branch", "--show-current")).stdout.trim(),
      "topic-staging",
    );
    assert.equal(
      (await git(repo, "branch", "--show-current")).stdout.trim(),
      "main",
      "Main checkout HEAD must remain untouched",
    );

    const wtCreate = await service.createBranchAndSwitch({
      workspacePath: linkedWorktree,
      branchName: "wt-independent-work",
    });
    assert.equal(wtCreate.ok, true);
    assert.equal(
      (await git(linkedWorktree, "branch", "--show-current")).stdout.trim(),
      "wt-independent-work",
    );

    // Step 7: PR checkout flow — creates an independent worktree without altering the shared checkout
    const repository = { host: "github.com", owner: "example", repo: "repo", remoteName: "origin", isEnterprise: false };
    const info: PullRequestCheckoutInfo = {
      number: 101, title: "Add OAuth flow", url: "https://github.com/example/repo/pull/101",
      state: "open", headRefName: "oauth-flow", baseRefName: "main", repository,
      headRefOid: "0123456789abcdef0123456789abcdef01234567", author: "octocat",
      body: "Implements OAuth flow", files: [{ path: "packages/core/auth.ts", additions: 25, deletions: 2 }],
      changedFiles: 1, additions: 25, deletions: 2,
    };
    const request = { workspacePath: repo, pullRequest: 101 };
    let useGit = false;
    let destination = subDir;
    let removals = 0;
    let checkouts = 0;
    const deps: PullRequestCheckoutDeps = {
      sharedCheckoutGuard: guard,
      github: {
        viewPullRequestForCheckout: async () => useGit
          ? { ok: false, error: { code: "gh-not-installed", message: "Git only" } }
          : { ok: true, value: info },
        viewPullRequestForGitCheckout: async () => ({ ok: true, value: info }),
        checkoutPullRequestHead: async () => {
          checkouts++;
          return { ok: true, value: { headSha: info.headRefOid! } };
        },
      },
      worktrees: {
        create: async (req) => {
          const branch = "pr-101-oauth-flow";
          if (destination === prWorktree) await git(repo, "worktree", "add", "-q", "-b", branch, destination, "HEAD");
          const baseCommit = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
          return {
            worktreePath: destination, branch, baseCommit, copiedFiles: [], skippedIncludes: [],
            metadata: {
              version: 1, taskId: "pr-task", branch, worktreePath: destination, baseRef: "HEAD", baseCommit,
              parentProjectIdentity: req.workspacePath, parentWorkspacePath: req.workspacePath,
              parentRepoRoot: repo, createdAt: new Date().toISOString(), createdBy: "user",
            },
          };
        },
        remove: async () => { removals++; return { removed: false }; },
      },
      git: gitCommands,
    };
    // A provider returning a busy directory must not let either route switch or delete it.
    for (const fallback of [false, true]) {
      useGit = fallback;
      const busy = await checkoutPullRequest(deps, request);
      assert.equal(busy.ok, false);
      assert.match(busy.ok ? "" : busy.error.message, /Implement auth token refresh/u);
      assert.equal(removals, 0);
      assert.equal(checkouts, 0);
      assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");
    }
    useGit = false;
    destination = prWorktree;
    const prResult = await checkoutPullRequest(deps, request);
    assert.equal(checkouts, 1);

    assert.equal(prResult.ok, true, "PR checkout should succeed via independent worktree");
    if (prResult.ok) {
      assert.equal(prResult.value.worktreePath, prWorktree);
      assert.equal(prResult.value.branch, "pr-101-oauth-flow");
      assert.equal(prResult.value.headSha, "0123456789abcdef0123456789abcdef01234567");
    }
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");

    // PR worktree can switch branches freely without interfering with active turns
    const prSwitch = await service.switchBranch({
      workspacePath: prWorktree,
      targetBranchName: "topic-staging",
    });
    assert.equal(prSwitch.ok, true);
    assert.equal((await git(prWorktree, "branch", "--show-current")).stdout.trim(), "topic-staging");

    // Step 8: Active turns settle — immediately permit branch switch in shared checkout
    runningTurns.get(repo)!.clear();

    const settledSwitch = await service.switchBranch({
      workspacePath: repo,
      targetBranchName: "feature",
    });
    assert.equal(settledSwitch.ok, true, "After turn settlement, ref switch in shared checkout must succeed");
    assert.equal(settledSwitch.didChange, true);
    assert.equal(
      (await git(repo, "branch", "--show-current")).stdout.trim(),
      "feature",
      "Shared checkout HEAD must now point to feature branch",
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
