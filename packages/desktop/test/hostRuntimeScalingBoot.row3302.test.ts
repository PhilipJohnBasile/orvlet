// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CPU-only integration tests for Local Host runtime scaling boot & shutdown wiring
// (specs/runtime-scaling.md, row 3302):
// 1. Booting `HostRuntimeScalingAdapter` starts `LocalHostRuntimeScalingController` cleanly,
//    synchronizes host `PATH`, and wires `gitCache` into `createGitService`.
// 2. Calling `dispose()` tears down all timers, `FSWatcher` handles, checkpoint lanes, and
//    out-of-process worker subprocesses cleanly and is idempotent.
// 3. Calling `createLocalServices` + `disposeServiceResourcesAndWait` leaves zero leaked handles.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { IGitService } from "@orvlet/services/git/git";
import {
  createGitService,
  createLocalServices,
  disposeServiceResourcesAndWait,
  getDataBaseDir,
  getLocalHostRuntimeScalingController,
  setDataBaseDir,
} from "@orvlet/services/node";
import {
  bootHostRuntimeScalingAdapter,
  createHostRuntimeScalingAdapter,
} from "../src/host/hostRuntimeScaling.js";

const execFileAsync = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Row3302 Host Test",
  GIT_AUTHOR_EMAIL: "row3302-host@example.invalid",
  GIT_COMMITTER_NAME: "Row3302 Host Test",
  GIT_COMMITTER_EMAIL: "row3302-host@example.invalid",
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

test("booting HostRuntimeScalingAdapter starts controller cleanly, wires gitCache into createGitService, and dispose() is idempotent with zero leaked handles", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3302-host-boot-")));
  const pathDirA = join(root, "bin-a");
  const pathDirB = join(root, "bin-b");
  const repoDir = join(root, "repo");
  await mkdir(pathDirA, { recursive: true });
  await mkdir(pathDirB, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const baselineHandles = getManagedHandleCounts();
  let clock = 200_000;
  const refreshes: Array<{ kind: string; detail: string }> = [];
  const evicted: string[] = [];

  const adapter = createHostRuntimeScalingAdapter({
    runtimeProcessEnvPatch: { PATH: pathDirA },
    onProviderPathRefresh: (reason) => {
      refreshes.push(reason);
    },
    controllerOptions: {
      now: () => clock,
      evictionSweepIntervalMs: 250,
      pathWatcher: { debounceMs: 25 },
      processLauncher: { forceWorker: true },
    },
  });

  const gitService = createGitService({
    subprocessCache: adapter.gitCache,
  });

  try {
    // 1. Constructing the adapter before boot() opens zero OS handles.
    assert.equal(adapter.isStarted, false);
    assert.equal(adapter.isDisposed, false);
    assert.equal(adapter.gitCache, adapter.controller.gitCache);
    assert.deepEqual(adapter.watchedPathDirectories, []);
    assert.deepEqual(getManagedHandleCounts(), baselineHandles);

    // 2. boot() and start() are idempotent and apply patched PATH.
    const bootedController = adapter.boot({ PATH: `${pathDirA}${delimiter}${pathDirB}` });
    assert.equal(bootedController, adapter.controller);
    assert.equal(adapter.start(), adapter.controller);
    assert.equal(adapter.isStarted, true);
    assert.deepEqual(adapter.watchedPathDirectories, [pathDirA, pathDirB]);

    // 3. Creating an executable in watched PATH triggers refresh callback.
    const refreshBefore = refreshes.length;
    await writeFile(join(pathDirB, "claude"), "#!/bin/sh\nexit 0\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(
      refreshes.slice(refreshBefore).some((entry) => entry.kind === "dir-changed"),
      `expected dir-changed refresh after binary write, got ${JSON.stringify(refreshes)}`,
    );

    // 4. gitCache wired into createGitService caches read-only repository probes and invalidates on mutation.
    await runGit(repoDir, "init", "-q", "-b", "main");
    await runGit(repoDir, "config", "user.name", "Row3302 Host Test");
    await runGit(repoDir, "config", "user.email", "row3302-host@example.invalid");
    await runGit(repoDir, "config", "commit.gpgsign", "false");
    await writeFile(join(repoDir, "index.ts"), "export const v = 1;\n", "utf8");
    await runGit(repoDir, "add", "index.ts");
    await runGit(repoDir, "commit", "-qm", "initial");

    assert.equal(adapter.gitCache.size, 0);
    const summary1 = await gitService.getRepositorySummary({ workspacePath: repoDir });
    assert.equal(summary1.branchName, "main");
    assert.equal(summary1.isDirty, false);
    assert.ok(adapter.gitCache.size > 0, "createGitService must populate adapter.gitCache");

    await writeFile(join(repoDir, "index.ts"), "export const v = 2;\n", "utf8");
    await gitService.stagePaths({ workspacePath: repoDir, paths: ["index.ts"] });
    const staged = await gitService.getChanges({ workspacePath: repoDir, sourceId: "staged" });
    assert.equal(staged.length, 1);

    // 5. Exercise session eviction, async turn checkpoint lane, and out-of-process worker before dispose().
    adapter.controller.sessionEviction.register({
      sessionKey: "host-session-idle",
      supportsNativeResume: true,
      evict: () => {
        evicted.push("host-session-idle");
      },
    });
    clock += 120_000;
    assert.deepEqual(await adapter.controller.sweepIdleSessions(), ["host-session-idle"]);
    assert.deepEqual(evicted, ["host-session-idle"]);

    let checkpointAborted = false;
    const inFlightCheckpoint = adapter.controller.scheduleTurnCheckpoint(
      { workspacePath: repoDir, sessionId: "sess_host_1" },
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            checkpointAborted = true;
            reject(new Error("disposed"));
          });
        }),
    );
    await new Promise((resolve) => setImmediate(resolve));

    const workerRes = await adapter.controller.processLauncher!.exec({
      command: process.execPath,
      args: ["-e", "process.stdout.write('host-adapter-worker-ok')"],
    });
    assert.equal(workerRes.stdout, "host-adapter-worker-ok");
    assert.equal(workerRes.viaWorker, true);
    assert.equal(adapter.controller.processLauncher!.workerActive, true);

    // 6. Calling dispose() tears down all timers, watchers, cache entries, checkpoints, and worker idempotently.
    adapter.dispose();
    adapter.dispose();

    const checkpointOutcome = await inFlightCheckpoint.done;
    assert.equal(checkpointAborted, true);
    assert.equal(checkpointOutcome.status, "superseded");
    assert.equal(adapter.isStarted, false);
    assert.equal(adapter.isDisposed, true);
    assert.deepEqual(adapter.watchedPathDirectories, []);
    assert.equal(adapter.gitCache.size, 0);
    assert.equal(adapter.controller.processLauncher!.workerActive, false);
    assert.equal(adapter.updateHostPath(pathDirA), false);
    // boot() after dispose() is a safe no-op.
    adapter.boot({ PATH: pathDirA });
    assert.equal(adapter.isStarted, false);

    gitService.disposeAll();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(
      getManagedHandleCounts(),
      baselineHandles,
      "dispose() must leave zero leaked FSWatcher or ChildProcess handles",
    );
  } finally {
    gitService.disposeAll();
    adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("createLocalServices wires HostRuntimeScalingAdapter into IGitService and disposeServiceResourcesAndWait leaves zero leaked handles", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3302-local-services-")));
  const homeDir = join(root, "home");
  const watchedBinDir = join(root, "bin");
  const repoDir = join(root, "workspace-repo");
  await mkdir(homeDir, { recursive: true });
  await mkdir(watchedBinDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const builtinProviderConfigFilePath = join(root, "builtin-providers.json");
  await writeFile(
    builtinProviderConfigFilePath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      config: {
        providerConfigRules: { templateRules: [], providerRules: [] },
        modelConfigRules: {
          modelRules: [],
          modelApiRules: [],
          providerSiteRules: [],
          templateModelRules: [],
          builtinProviderModelRules: [],
        },
      },
    }),
    "utf8",
  );

  await runGit(repoDir, "init", "-q", "-b", "main");
  await runGit(repoDir, "config", "user.name", "Row3302 Host Test");
  await runGit(repoDir, "config", "user.email", "row3302-host@example.invalid");
  await runGit(repoDir, "config", "commit.gpgsign", "false");
  await writeFile(join(repoDir, "README.md"), "# Host Boot Test\n", "utf8");
  await runGit(repoDir, "add", "README.md");
  await runGit(repoDir, "commit", "-qm", "init repo");
  await new Promise((resolve) => setTimeout(resolve, 40));

  const previousDataBaseDir = getDataBaseDir();
  const previousEnv = {
    HOME: process.env.HOME,
    ORVLET_DESKTOP_HOME_DIR: process.env.ORVLET_DESKTOP_HOME_DIR,
    PATH: process.env.PATH,
  };
  process.env.HOME = homeDir;
  process.env.ORVLET_DESKTOP_HOME_DIR = homeDir;
  setDataBaseDir(homeDir);

  const baselineHandles = getManagedHandleCounts();
  const patchedPath = `${watchedBinDir}${delimiter}${previousEnv.PATH ?? ""}`;
  const adapter = bootHostRuntimeScalingAdapter({
    runtimeProcessEnvPatch: { PATH: patchedPath },
    controllerOptions: {
      evictionSweepIntervalMs: 250,
      pathWatcher: { debounceMs: 25, maxDirectories: 4 },
      processLauncher: { forceWorker: true },
    },
  });

  let services: ReturnType<typeof createLocalServices> | undefined;
  try {
    assert.equal(adapter.isStarted, true);
    services = createLocalServices({
      runtimeScalingController: adapter.controller,
      runtimeProcessEnvPatch: { PATH: patchedPath },
      orvletBuiltinProviderConfigFilePath: builtinProviderConfigFilePath,
      serviceAuthorityMode: "desktop-local",
      agentRuntimeContext: { runtimeSurface: "desktop_local_host" },
    });

    assert.equal(getLocalHostRuntimeScalingController(services), adapter.controller);

    // Exercise IGitService from ServiceCollection and verify it populates the shared controller's gitCache.
    const gitService = services.get(IGitService);
    const summary = await gitService.getRepositorySummary({ workspacePath: repoDir });
    assert.equal(summary.branchName, "main");
    assert.equal(summary.isDirty, false);
    assert.ok(
      adapter.gitCache.size > 0,
      "IGitService in createLocalServices must use the controller's shared gitCache",
    );

    // Spawn a short command through the controller's worker to verify worker teardown on service disposal.
    const execRes = await adapter.controller.processLauncher!.exec({
      command: process.execPath,
      args: ["-e", "process.stdout.write('services-worker-ok')"],
    });
    assert.equal(execRes.stdout, "services-worker-ok");
    assert.equal(adapter.controller.processLauncher!.workerActive, true);

    // Wait briefly for background providerRuntime startup I/O to settle before tearing down.
    await new Promise((resolve) => setTimeout(resolve, 50));

    await disposeServiceResourcesAndWait(services);
    // Repeated disposal via both service teardown and host adapter is idempotent.
    await disposeServiceResourcesAndWait(services);
    adapter.dispose();

    assert.equal(adapter.isDisposed, true);
    assert.equal(adapter.controller.isDisposed, true);
    assert.equal(adapter.gitCache.size, 0);
    assert.equal(adapter.controller.processLauncher!.workerActive, false);
    assert.equal(getLocalHostRuntimeScalingController(services), undefined);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(
      getManagedHandleCounts(),
      baselineHandles,
      "createLocalServices + disposeServiceResourcesAndWait must leave zero leaked FSWatcher or ChildProcess handles",
    );
  } finally {
    if (services) {
      await disposeServiceResourcesAndWait(services).catch(() => undefined);
    }
    adapter.dispose();
    setDataBaseDir(previousDataBaseDir);
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
