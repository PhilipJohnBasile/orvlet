// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CPU-only integration & regression tests for row #3302 (specs/runtime-scaling.md):
// 1. createGitService wired with GitSubprocessCache: read-only status/base-branch hits,
//    workspaceIdentity isolation, and immediate invalidation across mutations on a real temp repo.
// 2. LocalHostRuntimeScalingController unified start/eviction/checkpoint/PATH-refresh/dispose
//    lifecycle with zero leaked handles/timers.
// 3. Cancelled-run FTS5 search latency, correctness, and zero-table-scan EXPLAIN QUERY PLAN
//    across hundreds of multi-turn tasks.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { createGitService } from "../src/git/gitService.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "../src/git/providers/gitCommandProvider.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import {
  AsyncTurnCheckpointCoordinator,
  LocalHostRuntimeScalingController,
  createLocalHostRuntimeScalingController,
} from "../src/runtime-scaling/index.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const execFileAsync = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Row3302 Test",
  GIT_AUTHOR_EMAIL: "row3302@example.invalid",
  GIT_COMMITTER_NAME: "Row3302 Test",
  GIT_COMMITTER_EMAIL: "row3302@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV });
  return stdout.trim();
}

function getManagedHandleCounts(): { fsWatchers: number; childProcesses: number } {
  const getHandles = (process as unknown as { _getActiveHandles?: () => unknown[] })
    ._getActiveHandles;
  const handles = typeof getHandles === "function" ? getHandles.call(process) : [];
  let fsWatchers = 0;
  let childProcesses = 0;
  for (const handle of handles) {
    const name = (handle as { constructor?: { name?: string } })?.constructor?.name ?? "";
    if (name === "FSWatcher" || name === "StatWatcher") fsWatchers += 1;
    if (name === "ChildProcess") childProcesses += 1;
  }
  return { fsWatchers, childProcesses };
}

test("gitService caches read-only status & base-branch queries, isolates workspaceIdentity, and invalidates immediately on Git mutations", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3302-git-")));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const managedWorktrees = join(root, "managed-worktrees");

  let clock = 50_000;
  const controller = createLocalHostRuntimeScalingController({
    now: () => clock,
    evictionSweepIntervalMs: 0,
    gitCache: { defaultTtlMs: 5_000 },
  });

  let gitSpawnCount = 0;
  const realProvider = createGitCommandProvider();
  const countingProvider: GitCommandProvider = {
    ...realProvider,
    async run(input) {
      gitSpawnCount += 1;
      return await realProvider.run({
        ...input,
        env: { ...GIT_ENV, ...input.env },
      });
    },
  };

  const worktreeService = createGitWorktreeService({
    managedRoot: () => managedWorktrees,
  });
  const service = createGitService({
    subprocessCache: controller.gitCache,
    commandProvider: countingProvider,
    worktreeService,
  });

  try {
    await runGit(root, "init", "-q", "--bare", "-b", "main", origin);
    await runGit(root, "clone", "-q", origin, work);
    await runGit(work, "config", "user.name", "Row3302 Test");
    await runGit(work, "config", "user.email", "row3302@example.invalid");
    await runGit(work, "config", "commit.gpgsign", "false");

    await writeFile(join(work, "README.md"), "# Base\n", "utf8");
    await runGit(work, "add", "README.md");
    await runGit(work, "commit", "-qm", "initial main");
    await runGit(work, "push", "-qu", "origin", "main");
    await runGit(work, "remote", "set-head", "origin", "main");

    // Create published feature branch ahead of origin/main so base-branch queries exercise real refs.
    await runGit(work, "switch", "-qc", "feat/scaling");
    await writeFile(join(work, "scale.ts"), "export const scale = 1;\n", "utf8");
    await runGit(work, "add", "scale.ts");
    await runGit(work, "commit", "-qm", "feat: add scale");
    await runGit(work, "push", "-qu", "origin", "feat/scaling");

    // 1. Read-only status + changes share cached status with zero extra Git subprocesses.
    gitSpawnCount = 0;
    const summary1 = await service.getRepositorySummary({ workspacePath: work });
    const afterFirstStatus = gitSpawnCount;
    assert.ok(afterFirstStatus > 0, "initial status probe must execute Git");
    assert.equal(summary1.branchName, "feat/scaling");
    assert.equal(summary1.isDirty, false);

    const summary2 = await service.getRepositorySummary({ workspacePath: work });
    const unstagedCached = await service.getChanges({ workspacePath: work, sourceId: "unstaged" });
    const stagedCached = await service.getChanges({ workspacePath: work, sourceId: "staged" });
    assert.equal(gitSpawnCount, afterFirstStatus, "cached status/changes must spawn 0 Git processes");
    assert.deepEqual(summary2, summary1);
    assert.deepEqual(unstagedCached, []);
    assert.deepEqual(stagedCached, []);

    // 2. Read-only base-branch comparison & base-sync state hit GitSubprocessCache.
    const beforeComparison = gitSpawnCount;
    const cmp1 = await service.getBranchComparison({ workspacePath: work });
    const afterFirstComparison = gitSpawnCount;
    assert.ok(afterFirstComparison > beforeComparison);
    assert.deepEqual(cmp1.defaultBase, { ref: "origin/main", commitsAhead: 1 });

    const cmp2 = await service.getBranchComparison({ workspacePath: work });
    assert.equal(gitSpawnCount, afterFirstComparison, "cached branch comparison must spawn 0 Git processes");
    assert.deepEqual(cmp2, cmp1);

    const beforeBaseSync = gitSpawnCount;
    const baseSync1 = await service.getBaseSyncState({ workspacePath: work });
    const afterFirstBaseSync = gitSpawnCount;
    assert.ok(afterFirstBaseSync > beforeBaseSync);
    assert.equal(baseSync1.branch, "feat/scaling");
    assert.equal(baseSync1.suggestedBaseRef, "origin/main");
    assert.ok(baseSync1.candidates.includes("origin/main"));

    const baseSync2 = await service.getBaseSyncState({ workspacePath: work });
    assert.equal(gitSpawnCount, afterFirstBaseSync, "cached baseSyncState must spawn 0 Git processes");
    assert.deepEqual(baseSync2, baseSync1);

    // 3. Remote workspaceIdentity sharing the same filesystem path never shares cache entries.
    const beforeRemote = gitSpawnCount;
    const remoteSummary = await service.getRepositorySummary({
      workspacePath: work,
      workspaceIdentity: "ssh://builder-host/work",
    });
    assert.ok(gitSpawnCount > beforeRemote, "distinct remote identity must not reuse local cache entry");
    assert.equal(remoteSummary.branchName, "feat/scaling");

    // 4. Stage / unstage / discard (clean) mutations immediately invalidate cached status.
    await writeFile(join(work, "scale.ts"), "export const scale = 2;\n", "utf8");
    await service.stagePaths({ workspacePath: work, paths: ["scale.ts"] });
    const stagedAfterStage = await service.getChanges({ workspacePath: work, sourceId: "staged" });
    assert.equal(stagedAfterStage.length, 1);
    assert.equal(stagedAfterStage[0]?.workspaceRelativePath, "scale.ts");

    await service.unstagePaths({ workspacePath: work, paths: ["scale.ts"] });
    assert.equal((await service.getChanges({ workspacePath: work, sourceId: "staged" })).length, 0);
    assert.equal((await service.getChanges({ workspacePath: work, sourceId: "unstaged" })).length, 1);

    await service.discardPaths({ workspacePath: work, paths: ["scale.ts"], staged: false });
    assert.equal((await service.getRepositorySummary({ workspacePath: work })).isDirty, false);

    // 5. Stash create & pop immediately invalidate cached status.
    await writeFile(join(work, "scale.ts"), "export const scale = 3;\n", "utf8");
    await service.refresh({ workspacePath: work });
    assert.equal((await service.getRepositorySummary({ workspacePath: work })).isDirty, true);

    const stashBefore = await service.getStashes({ workspacePath: work });
    const stashCreated = await service.mutateStash({
      workspacePath: work,
      repoRoot: stashBefore.repoRoot,
      gitDirectory: stashBefore.gitDirectory,
      repositoryId: stashBefore.repositoryId,
      fingerprint: stashBefore.fingerprint,
      action: "create",
      name: "wip-scale",
      includeUntracked: false,
      confirmed: true,
    });
    assert.equal(stashCreated.status, "ok");
    assert.equal(
      (await service.getRepositorySummary({ workspacePath: work })).isDirty,
      false,
      "stash create must immediately invalidate dirty status cache",
    );

    const stashList = await service.getStashes({ workspacePath: work });
    assert.equal(stashList.entries.length, 1);
    const stashPopped = await service.mutateStash({
      workspacePath: work,
      repoRoot: stashList.repoRoot,
      gitDirectory: stashList.gitDirectory,
      repositoryId: stashList.repositoryId,
      fingerprint: stashList.fingerprint,
      action: "pop",
      index: 0,
      commitId: stashList.entries[0]!.commitId,
      restoreIndex: false,
      confirmed: true,
    });
    assert.equal(stashPopped.status, "ok");
    assert.equal(
      (await service.getRepositorySummary({ workspacePath: work })).isDirty,
      true,
      "stash pop must immediately invalidate clean status cache",
    );

    // 6. Commit + push + base-branch advance + syncWithBase immediately invalidate status & base-branch caches.
    await service.stagePaths({ workspacePath: work, paths: ["scale.ts"] });
    const committed = await service.commit({
      workspacePath: work,
      message: "feat: bump scale to 3",
      stagedOnly: true,
    });
    assert.match(committed.commitHash, /^[0-9a-f]{40}$/u);
    assert.equal((await service.getRepositorySummary({ workspacePath: work })).ahead, 1);

    const pushed = await service.push({ workspacePath: work });
    assert.equal(pushed.summary.ahead, 0);
    const cmpAfterPush = await service.getBranchComparison({ workspacePath: work });
    assert.deepEqual(cmpAfterPush.defaultBase, { ref: "origin/main", commitsAhead: 2 });

    // Switch to main, commit & push upstream change, switch back, and run syncWithBase.
    const switchedMain = await service.switchBranch({ workspacePath: work, targetBranchName: "main" });
    assert.equal(switchedMain.ok, true);
    assert.equal((await service.getRepositorySummary({ workspacePath: work })).branchName, "main");

    await writeFile(join(work, "UPSTREAM.md"), "upstream advance\n", "utf8");
    await service.stagePaths({ workspacePath: work, paths: ["UPSTREAM.md"] });
    await service.commit({ workspacePath: work, message: "docs: upstream advance", stagedOnly: true });
    await service.push({ workspacePath: work });

    const switchedBack = await service.switchBranch({
      workspacePath: work,
      targetBranchName: "feat/scaling",
    });
    assert.equal(switchedBack.ok, true);
    assert.equal((await service.getBaseSyncState({ workspacePath: work })).branch, "feat/scaling");

    const synced = await service.syncWithBase({
      workspacePath: work,
      baseRef: "origin/main",
      mode: "rebase",
    });
    assert.equal(synced.status, "updated", synced.message);
    assert.equal(synced.incomingCommits, 1);
    const syncedAgain = await service.syncWithBase({
      workspacePath: work,
      baseRef: "origin/main",
      mode: "rebase",
      fetch: false,
    });
    assert.equal(syncedAgain.status, "up-to-date");

    // 7. CreateBranchAndSwitch + worktree create/remove invalidate immediately; TTL expiry reloads cleanly.
    const createdBranch = await service.createBranchAndSwitch({
      workspacePath: work,
      branchName: "feat/child",
    });
    assert.equal(createdBranch.ok, true);
    assert.equal((await service.getRepositorySummary({ workspacePath: work })).branchName, "feat/child");
    assert.equal((await service.getBaseSyncState({ workspacePath: work })).branch, "feat/child");

    const wtCreated = await service.createWorktree({
      workspacePath: work,
      title: "wt isolated runtime scaling",
    });
    assert.ok(wtCreated.worktreePath);
    const wtSummary = await service.getRepositorySummary({ workspacePath: wtCreated.worktreePath });
    assert.equal(wtSummary.branchName, wtCreated.branch);
    const wtRemoved = await service.removeWorktree({
      workspacePath: work,
      worktreePath: wtCreated.worktreePath,
      discardChanges: true,
    });
    assert.equal(wtRemoved.removed, true);

    // Populate cache once more, advance clock past 5s TTL, and confirm TTL expiry triggers a fresh load.
    await service.getRepositorySummary({ workspacePath: work });
    const countBeforeTtl = gitSpawnCount;
    await service.getRepositorySummary({ workspacePath: work });
    assert.equal(gitSpawnCount, countBeforeTtl, "still cached before TTL");

    clock += 6_000;
    await service.getRepositorySummary({ workspacePath: work });
    assert.ok(gitSpawnCount > countBeforeTtl, "expired TTL entry reloads from Git");
  } finally {
    service.disposeAll();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalHostRuntimeScalingController coordinates start, eviction, checkpoints, PATH refresh, worker launcher, and dispose with zero leaked handles", async () => {
  const pathDirA = await mkdtemp(join(tmpdir(), "orvlet-row3302-path-a-"));
  const pathDirB = await mkdtemp(join(tmpdir(), "orvlet-row3302-path-b-"));
  const baselineHandles = getManagedHandleCounts();

  let clock = 100_000;
  const pathRefreshes: Array<{ kind: string; detail: string }> = [];
  const evictedSessions: string[] = [];

  const controller = new LocalHostRuntimeScalingController({
    now: () => clock,
    evictionSweepIntervalMs: 250,
    initialPath: pathDirA,
    pathWatcher: { debounceMs: 25 },
    onProviderPathRefresh: (reason) => {
      pathRefreshes.push(reason);
    },
    processLauncher: { forceWorker: true },
  });

  try {
    // Before start(): zero watchers or child processes opened.
    assert.ok(controller.checkpointCoordinator instanceof AsyncTurnCheckpointCoordinator);
    assert.equal(controller.checkpoints, controller.checkpointCoordinator);
    assert.equal(controller.isStarted, false);
    assert.equal(controller.isDisposed, false);
    assert.deepEqual(controller.watchedPathDirectories, []);
    assert.deepEqual(getManagedHandleCounts(), baselineHandles);

    // start() is idempotent and activates PATH watchers + periodic eviction timer.
    controller.start();
    controller.start();
    assert.equal(controller.isStarted, true);
    assert.deepEqual(controller.watchedPathDirectories, [pathDirA]);

    // 1. Live PATH update + binary creation refresh.
    assert.equal(controller.updateHostPath(`${pathDirA}${delimiter}${pathDirB}`), true);
    assert.deepEqual(controller.watchedPathDirectories, [pathDirA, pathDirB]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(
      pathRefreshes.some((entry) => entry.kind === "path-updated" || entry.kind === "dir-changed"),
      `expected refresh after updateHostPath, got ${JSON.stringify(pathRefreshes)}`,
    );

    const countBeforeBinary = pathRefreshes.length;
    await writeFile(join(pathDirB, "codex"), "#!/bin/sh\nexit 0\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(
      pathRefreshes.slice(countBeforeBinary).some((entry) => entry.kind === "dir-changed"),
      `expected dir-changed refresh after adding binary, got ${JSON.stringify(pathRefreshes)}`,
    );

    // 2. Session eviction (2m native-resume, 30m non-resume, active lease guard).
    controller.sessionEviction.register({
      sessionKey: "native-idle",
      supportsNativeResume: true,
      evict: () => {
        evictedSessions.push("native-idle");
      },
    });
    controller.sessionEviction.register({
      sessionKey: "native-active",
      supportsNativeResume: true,
      evict: () => {
        evictedSessions.push("native-active");
      },
    });
    controller.sessionEviction.register({
      sessionKey: "non-resume-warm",
      supportsNativeResume: false,
      evict: () => {
        evictedSessions.push("non-resume-warm");
      },
    });
    const releaseActive = controller.sessionEviction.acquireActivity("native-active");
    assert.ok(releaseActive);

    clock += 120_000;
    assert.deepEqual(await controller.sweepIdleSessions(), ["native-idle"]);
    assert.equal(controller.sessionEviction.has("native-active"), true);
    assert.equal(controller.sessionEviction.has("non-resume-warm"), true);
    releaseActive();

    // 3. Async turn checkpoint lane + supersede + abort-on-dispose.
    const checkpointScope = {
      workspacePath: "/work/app",
      workspaceIdentity: "ssh://dev/work/app",
      sessionId: "sess_ckpt_1",
    };
    const captured = controller.scheduleTurnCheckpoint(checkpointScope, async () => "tree-sha-1");
    assert.deepEqual(await captured.done, {
      status: "captured",
      generation: 1,
      value: "tree-sha-1",
    });

    let inFlightAborted = false;
    const pendingOnDispose = controller.scheduleTurnCheckpoint(
      checkpointScope,
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            inFlightAborted = true;
            reject(new Error("disposed"));
          });
        }),
    );
    // Let the lane microtask arm its AbortController before dispose().
    await new Promise((resolve) => setImmediate(resolve));

    // 4. Populate gitCache and launch one command via the managed out-of-process worker.
    await controller.gitCache.getOrLoad(
      { workspacePath: "/work/app", repoRoot: "/work/app" },
      "status",
      async () => "clean",
    );
    assert.equal(controller.gitCache.size, 1);

    const launchRes = await controller.processLauncher!.exec({
      command: process.execPath,
      args: ["-e", "process.stdout.write('controller-worker-ok')"],
    });
    assert.equal(launchRes.stdout, "controller-worker-ok");
    assert.equal(launchRes.viaWorker, true);
    assert.equal(controller.processLauncher!.workerActive, true);

    // 5. dispose() is idempotent and releases every watcher, timer, cache entry, checkpoint, and child process.
    controller.dispose();
    controller.dispose();

    const abortedOutcome = await pendingOnDispose.done;
    assert.equal(inFlightAborted, true);
    assert.equal(abortedOutcome.status, "superseded");
    assert.equal(controller.isStarted, false);
    assert.equal(controller.isDisposed, true);
    assert.deepEqual(controller.watchedPathDirectories, []);
    assert.equal(controller.gitCache.size, 0);
    assert.equal(controller.processLauncher!.workerActive, false);
    assert.equal(controller.updateHostPath(pathDirA), false);

    // Allow child-process close callback to settle on the event loop, then verify handle parity.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(
      getManagedHandleCounts(),
      baselineHandles,
      "dispose() must leave zero leaked FSWatcher or ChildProcess handles",
    );
  } finally {
    controller.dispose();
    await rm(pathDirA, { recursive: true, force: true });
    await rm(pathDirB, { recursive: true, force: true });
  }
});

test("cancelled-run FTS search maintains sub-50ms latency, exact recall, and zero full-table scans across 600 multi-turn tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3302-fts-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const localWorkspace = "/work/orvlet-scale";
  const remoteIdentity = "remote:ssh:ci-runner:/work/orvlet-scale";
  const repo = new TaskIndexRepo(dbPath);

  try {
    await repo.ensureReady();
    const totalTasks = 600;
    const turnsPerTask = 10;
    const seedWrites: Array<Promise<unknown>> = [];

    for (let i = 0; i < totalTasks; i += 1) {
      const isRemote = i % 6 === 5;
      const isCancelled = i % 3 === 0;
      const status = isCancelled ? ("stopped" as const) : i % 3 === 1 ? ("completed" as const) : ("running" as const);
      const transcript = Array.from({ length: turnsPerTask }, (_, turn) =>
        [
          `User turn ${turn + 1}: analyze subsystem${i % 40}x backpressure window${turn}x`,
          `Assistant turn ${turn + 1}: inspected queue metrics and checkpointmarker${i}t${turn}x` +
            (isCancelled && turn === turnsPerTask - 1
              ? ` cancelledruntoken${i}x partialstreamtail`
              : " completedturnsummary"),
        ].join("\n"),
      ).join("\n") + `\n${"transcript context filler words for realistic fts posting density ".repeat(80)}`;

      seedWrites.push(
        repo.syncTaskMeta({
          meta: {
            taskId: `sess_${String(i).padStart(4, "0")}`,
            traceId: `trace-${i}`,
            title: isCancelled ? `Cancelled run ${i} diagnostics` : `Task ${i} execution`,
            workspacePath: localWorkspace,
            ...(isRemote ? { workspaceIdentity: remoteIdentity } : {}),
            createdAt: 1_000_000 + i * 100,
            updatedAt: 2_000_000 + i * 100,
            mode: "build",
            provider: "orvlet",
            status,
            gitBranch: `feat/stream-${i % 30}`,
          },
          searchableText: transcript,
        }),
      );
    }
    await Promise.all(seedWrites);
    await repo.flush();

    // Simulate active runs streaming updates and then getting cancelled mid-turn (`status: "stopped"`),
    // followed by a late snapshot arriving with `status: "completed"` (which must preserve `"stopped"`).
    const cancelledMidRunIds: string[] = [];
    for (let i = 2; i < totalTasks; i += 9) {
      const taskId = `sess_${String(i).padStart(4, "0")}`;
      const isRemote = i % 6 === 5;
      if (!isRemote) cancelledMidRunIds.push(taskId);

      await repo.syncTaskMeta({
        meta: {
          taskId,
          traceId: `trace-${i}`,
          title: `Mid-turn cancelled ${i}`,
          workspacePath: localWorkspace,
          ...(isRemote ? { workspaceIdentity: remoteIdentity } : {}),
          createdAt: 1_000_000 + i * 100,
          updatedAt: 4_000_000 + i * 100,
          mode: "build",
          provider: "orvlet",
          status: "stopped",
          gitBranch: `fix/cancel-recovery-${i % 15}`,
        },
        searchableText:
          `User prompt: reproduce race${i}x\n` +
          `Tool output: read_file ok\n` +
          `Assistant partial response before user pressed Stop: midstreamabortbeacon${i}x SharedAbortKeyword\n` +
          "streaming token buffer ".repeat(90),
      });

      // Late snapshot with status="completed" must keep terminal "stopped" status and updated searchable text.
      const afterLateSnapshot = await repo.syncTaskMeta({
        meta: {
          taskId,
          traceId: `trace-${i}`,
          title: `Mid-turn cancelled ${i}`,
          workspacePath: localWorkspace,
          ...(isRemote ? { workspaceIdentity: remoteIdentity } : {}),
          createdAt: 1_000_000 + i * 100,
          updatedAt: 4_000_050 + i * 100,
          mode: "build",
          provider: "orvlet",
          status: "completed",
        },
      });
      assert.equal(afterLateSnapshot.status, "stopped");
    }

    // Deterministic CPU latency & correctness checks across SearchSessions and command-palette `#`.
    const latenciesMs: number[] = [];
    const timed = async <T>(fn: () => Promise<T>): Promise<T> => {
      const start = performance.now();
      const result = await fn();
      latenciesMs.push(performance.now() - start);
      return result;
    };

    // 1. Exact cancelled-run lookup on seeded stopped task.
    const exactSeedCancelled = await timed(() =>
      repo.searchSessions({
        workspaceKey: localWorkspace,
        query: "cancelledruntoken0x",
        limit: 10,
      }),
    );
    assert.equal(exactSeedCancelled.match, "fulltext");
    assert.deepEqual(
      exactSeedCancelled.items.map((item) => item.taskId),
      ["sess_0000"],
    );
    assert.ok(exactSeedCancelled.items[0]?.snippets[0]?.includes("cancelledruntoken0x"));

    // 2. Mid-turn cancelled run lookup & broad cancelled cohort recall.
    const midStreamHit = await timed(() =>
      repo.searchSessions({
        workspaceKey: localWorkspace,
        query: "midstreamabortbeacon2x",
        limit: 10,
      }),
    );
    assert.equal(midStreamHit.match, "fulltext");
    assert.deepEqual(midStreamHit.items.map((item) => item.taskId), ["sess_0002"]);

    const sharedAbortCohort = await timed(() =>
      repo.searchSessions({
        workspaceKey: localWorkspace,
        query: "SharedAbortKeyword",
        limit: 20,
      }),
    );
    assert.equal(sharedAbortCohort.match, "fulltext");
    assert.equal(sharedAbortCohort.total, cancelledMidRunIds.length);

    // 3. Command palette (`queryTaskList`) search over cancelled runs and branch names.
    const paletteCancelled = await timed(() =>
      repo.queryTaskList({
        kind: "active",
        workspaceScopes: [{ workspacePath: localWorkspace }],
        sortBy: "updated",
        search: "Mid-turn cancelled",
        limit: 25,
      }),
    );
    assert.equal(paletteCancelled.total, cancelledMidRunIds.length);
    assert.ok(paletteCancelled.items.every((item) => item.status === "stopped"));

    const branchSearch = await timed(() =>
      repo.searchSessions({
        workspaceKey: localWorkspace,
        query: "fix/cancel-recovery-2",
        limit: 10,
      }),
    );
    assert.ok(branchSearch.total >= 1);
    assert.ok(branchSearch.items.some((item) => item.taskId === "sess_0002"));

    // 4. Remote workspaceIdentity isolation: remote cancelled task `sess_0011` (11 % 6 === 5, 11 = 2 + 9)
    // is found only under `remoteIdentity`, never under `localWorkspace`.
    const localLeakCheck = await timed(() =>
      repo.searchSessions({
        workspaceKey: localWorkspace,
        query: "midstreamabortbeacon11x",
        limit: 5,
      }),
    );
    assert.equal(localLeakCheck.total, 0);

    const remoteExactHit = await timed(() =>
      repo.searchSessions({
        workspaceKey: remoteIdentity,
        query: "midstreamabortbeacon11x",
        limit: 5,
      }),
    );
    assert.deepEqual(remoteExactHit.items.map((item) => item.taskId), ["sess_0011"]);

    // Run 20 additional mixed FTS queries over cancelled runs to measure steady-state p95 latency.
    for (let sample = 0; sample < 20; sample += 1) {
      const idx = sample * 18; // divisible by 3 -> cancelled, and divisible by 6 -> local (idx % 6 === 0)
      const res = await timed(() =>
        repo.searchSessions({
          workspaceKey: localWorkspace,
          query: `cancelledruntoken${idx}x subsystem${idx % 40}x`,
          limit: 8,
        }),
      );
      assert.equal(res.items[0]?.taskId, `sess_${String(idx).padStart(4, "0")}`);
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p95Ms = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
    assert.ok(
      p95Ms < 50,
      `expected cancelled-run FTS p95 latency < 50ms across ${totalTasks} tasks, got ${p95Ms.toFixed(2)}ms`,
    );
  } finally {
    repo.close();
  }

  // Verify migration ledger, FTS5 incremental merge config, and EXPLAIN QUERY PLAN index usage.
  const rawDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const migration = rawDb
      .prepare(
        "SELECT id FROM tasks_schema_migration WHERE id = '0029_task_search_cancelled_fts_latency'",
      )
      .get() as { id: string } | undefined;
    assert.equal(migration?.id, "0029_task_search_cancelled_fts_latency");

    const ftsConfigRows = rawDb
      .prepare("SELECT k, v FROM tasks_search_fts_config WHERE k IN ('automerge', 'crisismerge')")
      .all() as Array<{ k: string; v: number }>;
    const ftsConfig = new Map(ftsConfigRows.map((row) => [row.k, Number(row.v)]));
    assert.equal(ftsConfig.get("automerge"), 8);
    assert.equal(ftsConfig.get("crisismerge"), 64);

    const ftsPlan = rawDb
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT tasks.task_id
         FROM tasks JOIN tasks_search_fts ON tasks_search_fts.rowid = tasks.rowid
         WHERE tasks.deleted = 0
           AND tasks.workspace_key = ?
           AND tasks.provider = ?
           AND tasks.task_id LIKE 'sess\\_%' ESCAPE '\\'
           AND tasks_search_fts MATCH ?
         ORDER BY bm25(tasks_search_fts, 5.0, 1.0), tasks.updated_at DESC, tasks.task_id DESC
         LIMIT 10`,
      )
      .all() as Array<{ detail: string }>;
    const ftsDetails = ftsPlan.map((step) => step.detail).join(" | ");
    assert.match(ftsDetails, /tasks_search_fts VIRTUAL TABLE INDEX/u);
    assert.match(ftsDetails, /SEARCH tasks USING INTEGER PRIMARY KEY \(rowid=\?\)/u);
    assert.doesNotMatch(ftsDetails, /SCAN tasks\b/u);

    const sessionBranchPlan = rawDb
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT task_id
         FROM tasks
         WHERE deleted = 0
           AND workspace_key = ?
           AND provider = ?
           AND task_id LIKE 'sess\\_%' ESCAPE '\\'
           AND LOWER(CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.gitBranch') END) LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC, created_at DESC, task_id DESC`,
      )
      .all() as Array<{ detail: string }>;
    const sessionBranchDetails = sessionBranchPlan.map((step) => step.detail).join(" | ");
    assert.match(sessionBranchDetails, /idx_tasks_provider_branch_search/u);
    assert.doesNotMatch(sessionBranchDetails, /SCAN tasks\b/u);

    const paletteBranchPlan = rawDb
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT task_id
         FROM tasks
         WHERE deleted = 0
           AND workspace_key IN (?)
           AND pinned = 0
           AND archived = 0
           AND LOWER(CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.gitBranch') END) LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC, created_at DESC, task_id DESC`,
      )
      .all() as Array<{ detail: string }>;
    const paletteBranchDetails = paletteBranchPlan.map((step) => step.detail).join(" | ");
    assert.match(paletteBranchDetails, /idx_tasks_palette_branch_search/u);
    assert.doesNotMatch(paletteBranchDetails, /SCAN tasks\b/u);
  } finally {
    rawDb.close();
    await rm(dir, { recursive: true, force: true });
  }
});
