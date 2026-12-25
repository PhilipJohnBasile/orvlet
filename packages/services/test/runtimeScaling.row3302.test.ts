// CPU-only tests for row #3302 (specs/runtime-scaling.md):
// async post-turn checkpoint queue, 2m/30m idle provider session eviction, live PATH watcher,
// scoped Git subprocess TTL cache, and Linux out-of-process ProcessLauncher worker + fallback.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  AsyncPostTurnCheckpointQueue,
  GitSubprocessCache,
  LinuxProcessLauncher,
  NATIVE_RESUME_IDLE_EVICT_MS,
  NON_RESUME_IDLE_EVICT_MS,
  ProviderHostPathWatcher,
  ProviderSessionEvictionManager,
  normalizePathEntries,
} from "../src/runtime-scaling/index.js";

test("AsyncPostTurnCheckpointQueue settles turn before capture, serializes per task, and supersedes stale captures", async () => {
  const queue = new AsyncPostTurnCheckpointQueue();
  const scopeA = { workspacePath: "/repo", workspaceIdentity: "remote-a:/repo", sessionId: "s1" };
  const scopeB = { workspacePath: "/repo", workspaceIdentity: "remote-b:/repo", sessionId: "s1" };

  let releaseFirst!: () => void;
  let firstAborted = false;
  const first = queue.schedule(scopeA, (signal) =>
    new Promise<string>((resolve, reject) => {
      signal.addEventListener("abort", () => {
        firstAborted = true;
        reject(new Error("aborted"));
      });
      releaseFirst = () => resolve("first-tree");
    }),
  );

  // Separate remote workspaceIdentity sharing a filesystem path runs independently.
  const otherRemote = queue.schedule(scopeB, async () => "remote-b-tree");
  assert.equal((await otherRemote.done).status, "captured");
  assert.equal((await otherRemote.done).value, "remote-b-tree");

  // Starting a second capture on scopeA supersedes and aborts the first capture cleanly.
  const second = queue.schedule(scopeA, async () => "second-tree");
  releaseFirst();
  const [firstOutcome, secondOutcome] = await Promise.all([first.done, second.done]);
  assert.equal(firstAborted, true);
  assert.equal(firstOutcome.status, "superseded");
  assert.equal(secondOutcome.status, "captured");
  assert.equal(secondOutcome.value, "second-tree");

  queue.dispose();
});

test("ProviderSessionEvictionManager evicts native-resume at 2 min, non-resume at 30 min, and protects active turns", async () => {
  assert.equal(NATIVE_RESUME_IDLE_EVICT_MS, 120_000);
  assert.equal(NON_RESUME_IDLE_EVICT_MS, 1_800_000);

  let clock = 1_000_000;
  const evicted: string[] = [];
  const mgr = new ProviderSessionEvictionManager({ now: () => clock });

  mgr.register({
    sessionKey: "codex-native",
    supportsNativeResume: true,
    evict: () => {
      evicted.push("codex-native");
    },
  });
  mgr.register({
    sessionKey: "legacy-non-resume",
    supportsNativeResume: false,
    evict: () => {
      evicted.push("legacy-non-resume");
    },
  });
  mgr.register({
    sessionKey: "busy-native",
    supportsNativeResume: true,
    evict: () => {
      evicted.push("busy-native");
    },
  });
  const releaseBusy = mgr.acquireActivity("busy-native");
  assert.ok(releaseBusy);

  // Advance 2 minutes: only idle native-resume session evicts; busy and non-resume stay warm.
  clock += 120_000;
  const firstSweep = await mgr.sweep();
  assert.deepEqual(firstSweep, ["codex-native"]);
  assert.equal(mgr.has("codex-native"), false);
  assert.equal(mgr.has("busy-native"), true);
  assert.equal(mgr.has("legacy-non-resume"), true);

  // Release busy session and advance 2 min -> busy evicts; non-resume still warm at 4 min.
  releaseBusy();
  clock += 120_000;
  const secondSweep = await mgr.sweep();
  assert.deepEqual(secondSweep, ["busy-native"]);
  assert.equal(mgr.has("legacy-non-resume"), true);

  // Advance past 30 min total -> non-resume evicts.
  clock += 1_600_000;
  const thirdSweep = await mgr.sweep();
  assert.deepEqual(thirdSweep, ["legacy-non-resume"]);
  assert.deepEqual(evicted, ["codex-native", "busy-native", "legacy-non-resume"]);

  mgr.dispose();
});

test("ProviderHostPathWatcher detects host PATH updates and newly added binaries in watched dirs", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "orvlet-path-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "orvlet-path-b-"));
  try {
    assert.deepEqual(normalizePathEntries(`${dirA}${delimiter}${dirA}${delimiter}${dirB}`), [dirA, dirB]);

    const refreshes = new Set<string>();
    const waitForRefresh = async (kind: string) => {
      const deadline = Date.now() + 3000;
      while (!refreshes.has(kind) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(refreshes.has(kind), `Missing PATH watcher event: ${kind}`);
    };
    const watcher = new ProviderHostPathWatcher({
      initialPath: dirA,
      debounceMs: 25,
      onRefresh: (reason) => {
        refreshes.add(reason.kind);
      },
    });
    try {
      assert.deepEqual(watcher.watchedDirectories, [dirA]);

      // Adding a file inside a watched PATH directory triggers refresh.
      await writeFile(join(dirA, "claude"), "#!/bin/sh\n", "utf8");
      await waitForRefresh("dir-changed");

      // Updating host PATH adds dirB and triggers path-updated refresh.
      const changed = watcher.updatePath(`${dirA}${delimiter}${dirB}`);
      assert.equal(changed, true);
      assert.deepEqual(watcher.watchedDirectories, [dirA, dirB]);
      await waitForRefresh("path-updated");
    } finally {
      watcher.dispose();
    }
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("GitSubprocessCache deduplicates reads, expires on TTL, invalidates on write, and isolates workspaceIdentity", async () => {
  let clock = 10_000;
  const cache = new GitSubprocessCache({ defaultTtlMs: 5_000, now: () => clock });
  const localScope = { workspacePath: "/same/path", repoRoot: "/same/path" };
  const remoteScope = {
    workspacePath: "/same/path",
    workspaceIdentity: "ssh:box:/same/path",
    repoRoot: "/same/path",
  };

  let calls = 0;
  const v1 = await cache.getOrLoad(localScope, "base-branch", async () => {
    calls += 1;
    return "main";
  });
  const v2 = await cache.getOrLoad(localScope, "base-branch", async () => {
    calls += 1;
    return "develop";
  });
  assert.equal(v1, "main");
  assert.equal(v2, "main");
  assert.equal(calls, 1);

  // Different workspaceIdentity with same filesystem path never shares cache.
  const remoteVal = await cache.getOrLoad(remoteScope, "base-branch", async () => {
    calls += 1;
    return "release";
  });
  assert.equal(remoteVal, "release");
  assert.equal(calls, 2);

  // Explicit invalidation clears only the target scope.
  cache.invalidateScope(localScope);
  const v3 = await cache.getOrLoad(localScope, "base-branch", async () => {
    calls += 1;
    return "feat/new";
  });
  assert.equal(v3, "feat/new");
  assert.equal(calls, 3);

  // Remote scope stays cached until TTL expires.
  const remoteCached = await cache.getOrLoad(remoteScope, "base-branch", async () => {
    calls += 1;
    return "should-not-run";
  });
  assert.equal(remoteCached, "release");
  assert.equal(calls, 3);

  clock += 6_000;
  const remoteExpired = await cache.getOrLoad(remoteScope, "base-branch", async () => {
    calls += 1;
    return "release-v2";
  });
  assert.equal(remoteExpired, "release-v2");
  assert.equal(calls, 4);
});

test("LinuxProcessLauncher runs commands through an out-of-process worker when enabled and falls back cleanly on macOS", async () => {
  const direct = new LinuxProcessLauncher({ platform: "darwin" });
  const directRes = await direct.exec({
    command: process.execPath,
    args: ["-e", "process.stdout.write('direct-ok')"],
  });
  assert.equal(directRes.exitCode, 0);
  assert.equal(directRes.stdout, "direct-ok");
  assert.equal(directRes.viaWorker, false);
  direct.dispose();

  const workerLauncher = new LinuxProcessLauncher({ forceWorker: true });
  try {
    const res1 = await workerLauncher.exec({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.env.ORVLET_TEST_VAR || '')"],
      env: { ...process.env, ORVLET_TEST_VAR: "worker-ok" },
    });
    assert.equal(res1.exitCode, 0);
    assert.equal(res1.stdout, "worker-ok");
    assert.equal(res1.viaWorker, true);
    assert.equal(workerLauncher.workerActive, true);

    const timedOutRes = await workerLauncher.exec({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      timeoutMs: 80,
    });
    assert.equal(timedOutRes.timedOut, true);
    assert.equal(timedOutRes.viaWorker, true);
  } finally {
    workerLauncher.dispose();
  }
});
