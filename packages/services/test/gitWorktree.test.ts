import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { EnvironmentRunSnapshot } from "@orvlet/shared";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";
import { createFolderTrustSettingsAccess } from "../src/system/folderTrustSettings.js";
import {
  createGitWorktreeService,
  parseWorktreeInclude,
  parseWorktreePorcelain,
  toWorktreeBranchSlug,
  validateWorktreeIncludeEntry,
} from "../src/git/worktreeService.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  return stdout;
}

async function withRepo(run: (ctx: { repo: string; managedRoot: string }) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-worktree-test-")));
  const repo = join(base, "repo");
  const managedRoot = join(base, "data", "worktrees");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "line one\n");
    await writeFile(join(repo, ".gitignore"), ".env\nsecrets/\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await run({ repo, managedRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("parses porcelain worktree output", () => {
  const parsed = parseWorktreePorcelain(
    "worktree /a\0HEAD 1111\0branch refs/heads/main\0\0worktree /b\0HEAD 2222\0detached\0locked\0\0",
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.branch, "main");
  assert.equal(parsed[1]?.isDetached, true);
  assert.equal(parsed[1]?.locked, true);
});

test("derives safe branch slugs and validates include entries", () => {
  assert.equal(toWorktreeBranchSlug("Fix the Login bug!"), "fix-the-login-bug");
  assert.equal(toWorktreeBranchSlug("--; rm -rf /"), "rm-rf");
  assert.equal(toWorktreeBranchSlug(""), "task");
  assert.equal(validateWorktreeIncludeEntry("../outside"), "'..' is not allowed");
  assert.equal(validateWorktreeIncludeEntry("/etc/passwd"), "absolute paths are not allowed");
  assert.equal(validateWorktreeIncludeEntry(":(top)x"), "pathspec magic is not allowed");
  assert.equal(validateWorktreeIncludeEntry(".env"), null);
  assert.deepEqual(parseWorktreeInclude("# c\n\n.env\n./config/*.local\n"), [".env", "config/*.local"]);
});

test("creates, lists and removes a managed worktree", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({
      workspacePath: repo,
      title: "Add feature",
      taskId: "task-1",
    });
    assert.equal(created.branch, "orvlet/add-feature");
    assert.ok(created.worktreePath.endsWith(join("task-1")));
    assert.ok(created.worktreePath.startsWith(await realpath(managedRoot)));
    assert.equal(created.metadata.parentProjectIdentity, repo);
    assert.equal((await stat(join(created.worktreePath, "file.txt"))).isFile(), true);

    const listed = await service.list({ workspacePath: repo });
    const managed = listed.worktrees.filter((entry) => entry.isManaged);
    assert.equal(listed.worktrees.length, 2);
    assert.equal(managed.length, 1);
    assert.equal(managed[0]?.branch, "orvlet/add-feature");
    assert.equal(managed[0]?.isDirty, false);
    assert.equal(managed[0]?.metadata?.taskId, "task-1");
    assert.equal(listed.worktrees.find((entry) => entry.isMain)?.isCurrent, true);

    // A second worktree with the same title gets a distinct branch.
    const second = await service.create({ workspacePath: repo, title: "Add feature", taskId: "task-2" });
    assert.notEqual(second.branch, created.branch);

    const removed = await service.remove({ workspacePath: repo, worktreePath: created.worktreePath, deleteBranch: true });
    assert.equal(removed.removed, true);
    assert.equal(removed.branchDeleted, true);
    const after = await service.list({ workspacePath: repo });
    assert.equal(after.worktrees.some((entry) => entry.path === created.worktreePath), false);
  });
});

test("rejects option-like base refs and the main checkout", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    await assert.rejects(service.create({ workspacePath: repo, baseRef: "--help" }), /not a valid base reference/);
    await assert.rejects(service.create({ workspacePath: repo, baseRef: "no-such-ref" }), /does not name a commit/);
    const refused = await service.remove({ workspacePath: repo, worktreePath: repo });
    assert.equal(refused.removed, false);
    assert.equal(refused.issue?.code, "not-managed");
  });
});

test("copies only untracked or ignored files listed in .worktreeinclude", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    await writeFile(join(repo, ".env"), "TOKEN=local\n");
    await mkdir(join(repo, "secrets"));
    await writeFile(join(repo, "secrets", "a.json"), "{}\n");
    await writeFile(join(repo, ".worktreeinclude"), ".env\nsecrets/*.json\nfile.txt\n../escape\n");
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({ workspacePath: repo, taskId: "inc", copyIncludedFiles: true });
    assert.deepEqual([...created.copiedFiles].sort(), [".env", "secrets/a.json"]);
    assert.equal(await readFile(join(created.worktreePath, ".env"), "utf8"), "TOKEN=local\n");
    assert.ok(created.skippedIncludes.some((skip) => skip.entry === "../escape"));
    // file.txt is tracked, so it already exists from Git and is not reported as copied.
    assert.equal(created.copiedFiles.includes("file.txt"), false);

    const notCopied = await service.create({ workspacePath: repo, taskId: "noinc" });
    await assert.rejects(stat(join(notCopied.worktreePath, ".env")));
  });
});

test("refuses to remove a dirty worktree unless discarding is confirmed", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({ workspacePath: repo, taskId: "dirty" });
    await writeFile(join(created.worktreePath, "file.txt"), "changed\n");
    await writeFile(join(created.worktreePath, "new.txt"), "new\n");

    const refused = await service.remove({ workspacePath: repo, worktreePath: created.worktreePath });
    assert.equal(refused.removed, false);
    assert.equal(refused.issue?.code, "dirty");
    assert.equal(refused.issue?.dirtyFileCount, 2);
    assert.equal((await stat(created.worktreePath)).isDirectory(), true);

    const discarded = await service.remove({
      workspacePath: repo,
      worktreePath: created.worktreePath,
      discardChanges: true,
    });
    assert.equal(discarded.removed, true);
    await assert.rejects(stat(created.worktreePath));
  });
});

test("refuses to remove a worktree with ignored files unless their removal is confirmed", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({ workspacePath: repo, taskId: "ignored" });
    await writeFile(join(created.worktreePath, ".env"), "TOKEN=keep\n");

    const refused = await service.remove({ workspacePath: repo, worktreePath: created.worktreePath });
    assert.equal(refused.removed, false);
    assert.equal(refused.issue?.code, "dirty");
    assert.equal(refused.issue?.dirtyFileCount, 1);
    assert.match(refused.issue?.message ?? "", /1 ignored/);
    assert.match(refused.issue?.message ?? "", /\.env/);
    assert.equal(await readFile(join(created.worktreePath, ".env"), "utf8"), "TOKEN=keep\n");
    const listed = await service.list({ workspacePath: repo });
    assert.equal(listed.worktrees.find((entry) => entry.path === created.worktreePath)?.isDirty, true);

    const discarded = await service.remove({
      workspacePath: repo,
      worktreePath: created.worktreePath,
      discardChanges: true,
    });
    assert.equal(discarded.removed, true);
    await assert.rejects(stat(created.worktreePath));
  });
});

test("applies a worktree branch by merge and by cherry-pick", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const first = await service.create({ workspacePath: repo, taskId: "merge" });
    const nothing = await service.apply({ workspacePath: repo, worktreePath: first.worktreePath, mode: "merge" });
    assert.equal(nothing.status, "nothing-to-apply");

    await writeFile(join(first.worktreePath, "feature.txt"), "feature\n");
    await git(first.worktreePath, "add", "feature.txt");
    await git(first.worktreePath, "commit", "-q", "-m", "feature");
    const merged = await service.apply({ workspacePath: repo, worktreePath: first.worktreePath, mode: "merge" });
    assert.equal(merged.status, "applied");
    assert.equal(merged.appliedCommits.length, 1);
    assert.equal(await readFile(join(repo, "feature.txt"), "utf8"), "feature\n");

    const second = await service.create({ workspacePath: repo, taskId: "pick" });
    await writeFile(join(second.worktreePath, "pick.txt"), "pick\n");
    await git(second.worktreePath, "add", "pick.txt");
    await git(second.worktreePath, "commit", "-q", "-m", "pick one");
    await writeFile(join(second.worktreePath, "pick2.txt"), "pick2\n");
    await git(second.worktreePath, "add", "pick2.txt");
    await git(second.worktreePath, "commit", "-q", "-m", "pick two");
    const picked = await service.apply({ workspacePath: repo, worktreePath: second.worktreePath, mode: "cherry-pick" });
    assert.equal(picked.status, "applied");
    assert.equal(picked.appliedCommits.length, 2);
    assert.equal((await git(repo, "log", "--format=%s", "-2")).trim(), "pick two\npick one");
  });
});

test("refuses to apply when either checkout has uncommitted changes", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({ workspacePath: repo, taskId: "refuse" });
    await writeFile(join(created.worktreePath, "wip.txt"), "wip\n");
    const worktreeDirty = await service.apply({ workspacePath: repo, worktreePath: created.worktreePath, mode: "merge" });
    assert.equal(worktreeDirty.status, "refused");
    assert.match(worktreeDirty.message, /worktree has uncommitted changes/);
    await rm(join(created.worktreePath, "wip.txt"));

    await writeFile(join(repo, "file.txt"), "local edit\n");
    const parentDirty = await service.apply({ workspacePath: repo, worktreePath: created.worktreePath, mode: "merge" });
    assert.equal(parentDirty.status, "refused");
    assert.match(parentDirty.message, /local checkout has uncommitted changes/);
  });
});

test("reports conflicts, leaves the merge in progress and aborts only on request", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({ workspacePath: repo, taskId: "conflict" });
    await writeFile(join(created.worktreePath, "file.txt"), "worktree side\n");
    await git(created.worktreePath, "commit", "-q", "-am", "worktree change");
    await writeFile(join(repo, "file.txt"), "local side\n");
    await git(repo, "commit", "-q", "-am", "local change");

    const result = await service.apply({ workspacePath: repo, worktreePath: created.worktreePath, mode: "merge" });
    assert.equal(result.status, "conflict");
    assert.deepEqual(result.conflictedPaths, ["file.txt"]);
    // Orvlet never resolves: the merge stays in progress with conflict markers.
    const content = await readFile(join(repo, "file.txt"), "utf8");
    assert.match(content, /<<<<<<< /);
    await assert.doesNotReject(git(repo, "rev-parse", "--verify", "MERGE_HEAD"));

    const again = await service.apply({ workspacePath: repo, worktreePath: created.worktreePath, mode: "merge" });
    assert.equal(again.status, "refused");

    const aborted = await service.abortApply({ workspacePath: repo });
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.operation, "merge");
    assert.equal(await readFile(join(repo, "file.txt"), "utf8"), "local side\n");

    const pick = await service.apply({ workspacePath: repo, worktreePath: created.worktreePath, mode: "cherry-pick" });
    assert.equal(pick.status, "conflict");
    assert.deepEqual(pick.conflictedPaths, ["file.txt"]);
    const pickAborted = await service.abortApply({ workspacePath: repo });
    assert.equal(pickAborted.operation, "cherry-pick");
    assert.equal(pickAborted.aborted, true);
  });
});

test("prune reports orphaned directories and removes them only with confirmation", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({ workspacePath: repo, taskId: "orphan" });
    const gone = await service.create({ workspacePath: repo, taskId: "gone" });
    // Simulate an orphan: Git forgets the worktree but the directory stays.
    await rm(join(created.worktreePath, ".git"));
    // Simulate a deleted directory: Git's entry is stale and prunable.
    await rm(gone.worktreePath, { recursive: true, force: true });

    const pruned = await service.prune({ workspacePath: repo });
    assert.deepEqual(pruned.orphanedDirectories, [created.worktreePath]);
    assert.ok(pruned.prunedMetadata.includes("gone"));

    const unconfirmed = await service.removeOrphan({
      workspacePath: repo,
      directory: created.worktreePath,
      confirm: false,
    });
    assert.equal(unconfirmed.removed, false);
    const outside = await service.removeOrphan({ workspacePath: repo, directory: repo, confirm: true });
    assert.equal(outside.removed, false);
    const confirmed = await service.removeOrphan({
      workspacePath: repo,
      directory: created.worktreePath,
      confirm: true,
    });
    assert.equal(confirmed.removed, true);
    await assert.rejects(stat(created.worktreePath));
  });
});

test("workflow worktrees are recorded as created by a workflow", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const response = await service.createForWorkflow({
      requestId: "r1",
      sessionId: "s1",
      workspace: { workspacePath: repo, workspaceKey: repo },
      label: "Reviewer",
    });
    assert.equal(response.ok, true);
    if (!response.ok) return;
    assert.equal(response.branch, "orvlet/reviewer");
    const listed = await service.list({ workspacePath: repo });
    assert.equal(listed.worktrees.find((entry) => entry.path === response.worktreePath)?.metadata?.createdBy, "workflow");

    const failed = await service.createForWorkflow({
      requestId: "r2",
      sessionId: "s1",
      workspace: { workspacePath: managedRoot, workspaceKey: managedRoot },
    });
    assert.equal(failed.ok, false);
  });
});

// ---------------------------------------------------------------------------------------------
// Project environment setup and cleanup (specs/worktrees.md)
// ---------------------------------------------------------------------------------------------

function createEnvironmentForTest(t: test.TestContext) {
  const service = createEnvironmentService({
    records: createMemoryProjectEnvironmentRecordStore(),
    folderTrust: { isAutomationAllowed: async () => true },
    secrets: { load: async () => null, save: async () => {}, delete: async () => {} },
  });
  t.after(() => service.disposeAllAndWait());
  return service;
}

async function writeEnvironmentFile(repo: string, body: string): Promise<void> {
  await mkdir(join(repo, ".orvlet"), { recursive: true });
  await writeFile(join(repo, ".orvlet", "environment.toml"), `version = 1\n${body}`);
}

async function enableEnvironment(
  environment: ReturnType<typeof createEnvironmentForTest>,
  repo: string,
): Promise<void> {
  const state = await environment.getProjectEnvironment({ workspacePath: repo });
  assert.equal(state.file.status, "ok");
  await environment.enableProjectEnvironment({
    workspacePath: repo,
    contentHash: state.file.status === "ok" ? state.file.contentHash : "",
  });
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

test("setup starts on create only when the parent environment is trusted", async (t) => {
  await withRepo(async ({ repo, managedRoot }) => {
    const environment = createEnvironmentForTest(t);
    // Proof is written next to the repository so the worktree itself stays clean.
    await writeEnvironmentFile(
      repo,
      `[setup]\nscript = 'echo "$ORVLET_WORKTREE_PATH" >> "$ORVLET_SOURCE_WORKSPACE_PATH/../setup-proof.txt"'\n`,
    );
    const service = createGitWorktreeService({ managedRoot: () => managedRoot, environmentHooks: environment });

    const untrusted = await service.create({ workspacePath: repo, title: "Untrusted", taskId: "env-untrusted" });
    assert.deepEqual(untrusted.environmentSetup, { status: "untrusted", trust: "untrusted" });
    assert.deepEqual(await environment.listRuns(), []);
    await assert.rejects(stat(join(repo, "..", "setup-proof.txt")));

    await enableEnvironment(environment, repo);
    const trusted = await service.create({ workspacePath: repo, title: "Trusted", taskId: "env-trusted" });
    assert.equal(trusted.environmentSetup?.status, "started");
    if (trusted.environmentSetup?.status !== "started") return;
    assert.equal(trusted.environmentSetup.run.kind, "setup");
    assert.equal(trusted.environmentSetup.run.cwd, trusted.worktreePath);
    assert.equal(trusted.environmentSetup.run.workspaceKey, repo);
    const finished = await environment.waitForRun(trusted.environmentSetup.run.runId, 10_000);
    assert.equal(finished?.status, "succeeded");
    assert.equal((await waitForFile(join(repo, "..", "setup-proof.txt"))).trim(), trusted.worktreePath);

    // Workflow worktrees never run setup.
    const workflow = await service.create({ workspacePath: repo, taskId: "env-workflow", createdBy: "workflow" });
    assert.equal(workflow.environmentSetup, undefined);
  });
});

test("cleanup is awaited before the worktree is removed", async (t) => {
  await withRepo(async ({ repo, managedRoot }) => {
    const environment = createEnvironmentForTest(t);
    await writeEnvironmentFile(
      repo,
      `[cleanup]\nscript = 'sleep 0.3; if [ -e "$ORVLET_WORKTREE_PATH/.git" ]; then echo present; else echo gone; fi > "$ORVLET_SOURCE_WORKSPACE_PATH/../cleanup-proof.txt"'\n`,
    );
    await enableEnvironment(environment, repo);
    const service = createGitWorktreeService({ managedRoot: () => managedRoot, environmentHooks: environment });
    const created = await service.create({ workspacePath: repo, taskId: "env-cleanup" });
    assert.equal(created.environmentSetup?.status, "not-configured");

    const removed = await service.remove({ workspacePath: repo, worktreePath: created.worktreePath });
    assert.equal(removed.removed, true);
    assert.equal(removed.environmentCleanup?.status, "succeeded");
    // The script saw the checkout still in place, and it is gone after removal.
    assert.equal((await readFile(join(repo, "..", "cleanup-proof.txt"), "utf8")).trim(), "present");
    await assert.rejects(stat(created.worktreePath));
  });
});

test("a failed cleanup is reported and the removal continues", async (t) => {
  await withRepo(async ({ repo, managedRoot }) => {
    const environment = createEnvironmentForTest(t);
    await writeEnvironmentFile(repo, `[cleanup]\nscript = "exit 3"\n`);
    const service = createGitWorktreeService({ managedRoot: () => managedRoot, environmentHooks: environment });
    const created = await service.create({ workspacePath: repo, taskId: "env-fail" });

    await enableEnvironment(environment, repo);
    const removed = await service.remove({ workspacePath: repo, worktreePath: created.worktreePath });
    assert.equal(removed.removed, true);
    assert.equal(removed.environmentCleanup?.status, "failed");
    assert.match(removed.environmentCleanup?.message ?? "", /exit code 3/);
    await assert.rejects(stat(created.worktreePath));
  });
});

test("untrusted cleanup does not run and a cleanup still running refuses the removal", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const calls: string[] = [];
    let waitStatus: EnvironmentRunSnapshot["status"] = "running";
    const run = (status: EnvironmentRunSnapshot["status"]): EnvironmentRunSnapshot => ({
      runId: "run-1",
      kind: "cleanup",
      targetId: "cleanup",
      name: "Cleanup",
      command: "sleep 999",
      cwd: repo,
      workspaceKey: repo,
      workspacePath: repo,
      status,
      exitCode: null,
      startedAt: 0,
    });
    const service = createGitWorktreeService({
      managedRoot: () => managedRoot,
      cleanupWaitMs: 5,
      environmentHooks: {
        runWorktreeSetup: async () => ({ status: "not-configured" }),
        runWorktreeCleanup: async () => {
          calls.push("cleanup");
          return { status: "started", run: run("running") };
        },
        waitForRun: async (_runId, timeoutMs) => {
          calls.push(`wait:${String(timeoutMs)}`);
          return run(waitStatus);
        },
      },
    });
    const created = await service.create({ workspacePath: repo, taskId: "env-running" });
    const refused = await service.remove({ workspacePath: repo, worktreePath: created.worktreePath });
    assert.equal(refused.removed, false);
    assert.equal(refused.issue?.code, "refused");
    assert.equal(refused.environmentCleanup?.status, "running");
    assert.equal((await stat(created.worktreePath)).isDirectory(), true);
    assert.deepEqual(calls, ["cleanup", "wait:5"]);

    waitStatus = "succeeded";
    const removed = await service.remove({ workspacePath: repo, worktreePath: created.worktreePath });
    assert.equal(removed.removed, true);

    const untrustedService = createGitWorktreeService({
      managedRoot: () => managedRoot,
      environmentHooks: {
        runWorktreeSetup: async () => ({ status: "untrusted", trust: "changed" }),
        runWorktreeCleanup: async () => ({ status: "untrusted", trust: "changed" }),
        waitForRun: async () => {
          throw new Error("must not wait for an untrusted cleanup");
        },
      },
    });
    const second = await untrustedService.create({ workspacePath: repo, taskId: "env-untrusted-cleanup" });
    const removedUntrusted = await untrustedService.remove({ workspacePath: repo, worktreePath: second.worktreePath });
    assert.equal(removedUntrusted.removed, true);
    assert.equal(removedUntrusted.environmentCleanup?.status, "untrusted");
  });
});

test("a worktree inherits folder trust only from a trusted local parent", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const trustPath = join(managedRoot, "..", "cli", "folder-trust.json");
    const folderTrust = createFolderTrustSettingsAccess({ settingsPath: trustPath, now: () => 5 });
    const service = createGitWorktreeService({ managedRoot: () => managedRoot, folderTrust });

    // No trust file: the parent is not trusted, nothing is recorded.
    const early = await service.create({ workspacePath: repo, taskId: "trust-early" });
    assert.deepEqual(early.folderTrust, { status: "not-inherited" });
    assert.equal((await folderTrust.get({ workspacePath: early.worktreePath })).state, "unknown");

    // An `orvlet trust` decision on a never-migrated file counts (specs/project-config-trust.md).
    await mkdir(join(trustPath, ".."), { recursive: true });
    await writeFile(
      trustPath,
      JSON.stringify({ version: 1, folders: { [repo]: { decision: "trusted", decidedAt: 1, source: "cli" } } }),
    );
    const cliTrusted = await service.create({ workspacePath: repo, taskId: "trust-cli" });
    assert.deepEqual(cliTrusted.folderTrust, { status: "inherited" });
    assert.equal((await folderTrust.get({ workspacePath: cliTrusted.worktreePath })).automationAllowed, true);
    await writeFile(trustPath, JSON.stringify({ version: 1, folders: {} }));

    await folderTrust.set({ action: "migrate", existingKeys: [] });
    const undecided = await service.create({ workspacePath: repo, taskId: "trust-undecided" });
    assert.deepEqual(undecided.folderTrust, { status: "not-inherited" });
    assert.equal((await folderTrust.get({ workspacePath: undecided.worktreePath })).state, "unknown");

    await folderTrust.set({ action: "decide", workspacePath: `${repo}/`, decision: "trusted", source: "prompt" });
    const trusted = await service.create({ workspacePath: repo, taskId: "trust-yes" });
    assert.deepEqual(trusted.folderTrust, { status: "inherited" });
    const view = await folderTrust.get({ workspacePath: trusted.worktreePath });
    assert.equal(view.state, "trusted");
    assert.equal(view.automationAllowed, true);
    const file = JSON.parse(await readFile(trustPath, "utf8")) as {
      folders: Record<string, { source: string }>;
    };
    assert.equal(file.folders[trusted.worktreePath]?.source, "worktree");

    // A decision already recorded for the worktree path is never overridden.
    await folderTrust.set({
      action: "decide",
      workspacePath: join(managedRoot, "x"),
      decision: "untrusted",
      source: "settings",
    });
    assert.equal((await folderTrust.inheritWorktreeTrust({
      parent: { workspacePath: repo },
      worktreePath: join(managedRoot, "x"),
    })).inherited, false);
    assert.equal((await folderTrust.get({ workspacePath: join(managedRoot, "x") })).state, "untrusted");

    // A remote parent (identity) is never turned into a path key, even when the path is trusted.
    const remote = await service.create({
      workspacePath: repo,
      workspaceIdentity: "remote:ssh:host:22:dev:/srv/repo",
      taskId: "trust-remote",
    });
    assert.deepEqual(remote.folderTrust, { status: "not-inherited" });
    assert.equal((await folderTrust.get({ workspacePath: remote.worktreePath })).state, "unknown");

    // An unreadable trust file is reported; the worktree is still created.
    await writeFile(trustPath, "{not json");
    const broken = await service.create({ workspacePath: repo, taskId: "trust-broken" });
    assert.equal(broken.folderTrust?.status, "error");
    assert.ok((await stat(broken.worktreePath)).isDirectory());
  });
});
