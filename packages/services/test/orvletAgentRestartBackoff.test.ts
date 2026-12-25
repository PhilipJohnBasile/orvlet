// Run with: pnpm exec tsx --test packages/services/test/orvletAgentRestartBackoff.test.ts
// specs/process-lifecycle.md, "Restart backoff and crash-loop stop": an agent CLI that fails at startup
// is restarted with a growing delay and stops being restarted after repeated fast failures, instead of
// being respawned as fast as callers retry. Every test caps its own spawns, so a regression fails the
// assertion instead of spawning without bound.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RestartBackoffOptions } from "@orvlet/shared/restart-backoff";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE } from "../src/orvlet-agent/orvletAgent.js";

/** Hard cap on the number of agent processes one test may start. */
const MAX_SPAWNS_PER_TEST = 40;

// The name lets an outer process watchdog find (and kill) every fake agent this file starts.
const FAKE_AGENT_SCRIPT = `#!/bin/sh
# orvlet-test-fake-agent: exits with status 1 after an optional sleep ($1 seconds).
if [ -n "$1" ]; then sleep "$1"; fi
echo "Error: fake agent failed at startup" >&2
exit 1
`;

async function createFakeAgent(): Promise<{ path: string; dispose(): Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-restart-backoff-"));
  const path = join(directory, "orvlet-test-fake-agent.sh");
  await writeFile(path, FAKE_AGENT_SCRIPT, "utf8");
  await chmod(path, 0o755);
  return { path, dispose: () => rm(directory, { recursive: true, force: true }) };
}

interface Harness {
  manager: OrvletAgentProcessManager;
  spawnTimes: number[];
  unavailableTimes: number[];
  /** Seconds the next spawned fake agent stays up before exiting ("" exits at once). */
  nextUptime: string[];
  workspace: { workspacePath: string };
  dispose(): Promise<void>;
}

async function createHarness(restartBackoff?: Partial<RestartBackoffOptions>): Promise<Harness> {
  const fake = await createFakeAgent();
  const workspacePath = await mkdtemp(join(tmpdir(), "orvlet-restart-backoff-workspace-"));
  const spawnTimes: number[] = [];
  const unavailableTimes: number[] = [];
  const nextUptime: string[] = [];
  const manager = new OrvletAgentProcessManager({
    commandResolver: () => {
      if (spawnTimes.length >= MAX_SPAWNS_PER_TEST) {
        throw new Error(`test spawn cap of ${MAX_SPAWNS_PER_TEST} reached`);
      }
      const uptime = nextUptime.shift() ?? "";
      return { command: fake.path, args: uptime ? [uptime] : [] };
    },
    processLifecycleReporter: {
      onSpawn: () => {
        spawnTimes.push(Date.now());
      },
      onExit: () => undefined,
    },
    ...(restartBackoff ? { restartBackoff } : {}),
  });
  manager.onRuntimeLifecycle((event) => {
    if (event.state === "unavailable") unavailableTimes.push(Date.now());
  });
  return {
    manager,
    spawnTimes,
    unavailableTimes,
    nextUptime,
    workspace: { workspacePath },
    async dispose() {
      await manager.disposeAllAndWait();
      await fake.dispose();
      await rm(workspacePath, { recursive: true, force: true });
    },
  };
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** Starts the runtime and waits until it is gone again, as a renderer retry would. */
async function startAndWaitForExit(harness: Harness): Promise<"exited" | "blocked"> {
  let client;
  try {
    client = await harness.manager.getClient(harness.workspace);
  } catch (error) {
    if (errorCode(error) === ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE) return "blocked";
    throw error;
  }
  if (!client.isDisposed) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake agent did not exit within 10 s")), 10_000);
      client.onClose(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  // The exit is observed shortly after the protocol close.
  await new Promise((resolve) => setTimeout(resolve, 20));
  return "exited";
}

const FAST_TEST_BACKOFF = {
  initialDelayMs: 100,
  maxDelayMs: 1_000,
  jitterRatio: 0,
  failureWindowMs: 60_000,
  maxFailuresInWindow: 5,
  healthyAfterMs: 600,
};

test("an agent that exits at startup is restarted a bounded number of times, then blocked", async () => {
  const harness = await createHarness(FAST_TEST_BACKOFF);
  try {
    const outcomes: string[] = [];
    // A caller that retries as soon as the runtime is gone (the real-app loop was ~2 restarts/s).
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const outcome = await startAndWaitForExit(harness);
      outcomes.push(outcome);
      if (outcome === "blocked") break;
    }
    assert.equal(harness.spawnTimes.length, 5, `spawns: ${harness.spawnTimes.length}, outcomes: ${outcomes.join(",")}`);
    assert.equal(outcomes.at(-1), "blocked");
    // The stop is set at the protocol close; the exit status and stderr line follow with the exit.
    let block = harness.manager.getStartBlock(harness.workspace);
    for (let tick = 0; tick < 100 && !block?.detail; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      block = harness.manager.getStartBlock(harness.workspace);
    }
    assert.ok(block, "the start block is reported");
    assert.equal(block.lastExitCode, 1);
    assert.equal(block.failureCount, 5);
    assert.match(block.detail ?? "", /fake agent failed at startup/);

    // Further callers are refused without spawning anything.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal(await startAndWaitForExit(harness), "blocked");
    }
    assert.equal(harness.spawnTimes.length, 5);

    // The delay grows between restarts: first restart at once, then 100, 200, 400 ms.
    const gaps = harness.spawnTimes
      .slice(1)
      .map((at, index) => at - (harness.unavailableTimes[index] ?? at));
    // Load can only lengthen gaps, so "prompt" is checked against the backed-off gaps rather than a
    // fixed wall-clock bound; the waiting gaps keep their lower bounds.
    assert.ok(gaps[0]! < gaps[2]! && gaps[0]! < 300, `first restart is prompt (gap ${gaps[0]} ms)`);
    assert.ok(gaps[1]! >= 90, `second restart waits (gap ${gaps[1]} ms)`);
    assert.ok(gaps[2]! >= 190, `third restart waits longer (gap ${gaps[2]} ms)`);
    assert.ok(gaps[3]! >= 390, `fourth restart waits longer still (gap ${gaps[3]} ms)`);
  } finally {
    await harness.dispose();
  }
});

test("a runtime that stayed healthy resets the backoff, so its crash restarts at once", async () => {
  const harness = await createHarness(FAST_TEST_BACKOFF);
  try {
    // Three fast failures build up a delay (the next one would wait 400 ms)...
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal(await startAndWaitForExit(harness), "exited");
    }
    // ...then a runtime stays up longer than healthyAfterMs (0.6 s) before it crashes.
    harness.nextUptime.push("0.8");
    assert.equal(await startAndWaitForExit(harness), "exited");
    const crashAt = harness.unavailableTimes.at(-1)!;
    assert.equal(await startAndWaitForExit(harness), "exited");
    const restartGap = harness.spawnTimes.at(-1)! - crashAt;
    // Without the reset the next start would wait at least 320 ms (400 ms minus 20% jitter), so 300 ms
    // separates "prompt" from "backed off" while leaving room for a loaded machine.
    assert.ok(restartGap < 300, `restart after a healthy run is prompt (gap ${restartGap} ms)`);
    // The failure count restarted too: four more fast failures do not block (five would).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal(await startAndWaitForExit(harness), "exited");
    }
    assert.equal(harness.manager.getStartBlock(harness.workspace), null);
  } finally {
    await harness.dispose();
  }
});

test("Try again restarts a blocked runtime once, and a new fast failure blocks it again", async () => {
  const harness = await createHarness(FAST_TEST_BACKOFF);
  try {
    let outcome: string | undefined;
    for (let attempt = 0; attempt < 10 && outcome !== "blocked"; attempt += 1) {
      outcome = await startAndWaitForExit(harness);
    }
    assert.equal(outcome, "blocked");
    const spawnsWhenBlocked = harness.spawnTimes.length;
    const changes: Array<unknown> = [];
    harness.manager.onStartBlockChanged((event) => changes.push(event.block));

    harness.manager.resetStartBlock(harness.workspace);
    assert.equal(harness.manager.getStartBlock(harness.workspace), null);
    assert.deepEqual(changes, [null]);
    assert.equal(await startAndWaitForExit(harness), "exited");
    assert.equal(harness.spawnTimes.length, spawnsWhenBlocked + 1, "Try again starts the runtime");
    // Still failing: blocked again after that single attempt, without another round of restarts.
    assert.equal(await startAndWaitForExit(harness), "blocked");
    assert.equal(harness.spawnTimes.length, spawnsWhenBlocked + 1);
    assert.ok(harness.manager.getStartBlock(harness.workspace));

    // Once the problem is fixed, Try again brings back a runtime that stays up.
    harness.manager.resetStartBlock(harness.workspace);
    harness.nextUptime.push("5");
    const client = await harness.manager.getClient(harness.workspace);
    // The spawn is reported on the child's "spawn" event, just after getClient returns.
    for (let tick = 0; tick < 100 && harness.spawnTimes.length < spawnsWhenBlocked + 2; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(client.isDisposed, false);
    assert.equal(harness.spawnTimes.length, spawnsWhenBlocked + 2);
  } finally {
    await harness.dispose();
  }
});

test("disposing a workspace cancels a start that is waiting out its backoff", async () => {
  const harness = await createHarness({ ...FAST_TEST_BACKOFF, initialDelayMs: 5_000 });
  try {
    assert.equal(await startAndWaitForExit(harness), "exited");
    assert.equal(await startAndWaitForExit(harness), "exited"); // first restart is immediate
    const waiting = harness.manager.getClient(harness.workspace); // waits 5 s
    await new Promise((resolve) => setTimeout(resolve, 50));
    await harness.manager.disposeWorkspace(harness.workspace);
    await assert.rejects(waiting, /cancelled/);
    assert.equal(harness.spawnTimes.length, 2);
  } finally {
    await harness.dispose();
  }
});
