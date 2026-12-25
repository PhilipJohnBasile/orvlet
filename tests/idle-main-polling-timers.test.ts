// Gate idle Main polling timers so macOS App Nap works when idle:
// - trainingPowerPolicy (500 ms)
// - trainingSupervisor (1 s background activity + 5 s GPU profiler + external/runner status polls)
// - studioSweepRow2810 (1 s sweep tick)
// - studioLineageRow2815 (1 s replay judging tick)
// - peerNetworkWatcher & PeerEnvironmentService (10 s interface poll + 60 s recheck tick)
// - activityTimelineSampler (5 s frontmost app sampler)
// Run with: pnpm exec tsx --test tests/idle-main-polling-timers.test.ts
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import {
  presetHyperparameters,
  startSweepRequestSchema,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import { createActivityTimelineSampler } from "../packages/desktop/src/main/activityTimeline/activityTimelineSampler.ts";
import { createActivityTimelineService } from "../packages/desktop/src/main/activityTimeline/activityTimelineService.ts";
import { PeerEnvironmentService } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentService.ts";
import { PeerEnvironmentStore } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentStore.ts";
import { PeerNetworkWatcher } from "../packages/desktop/src/main/peerEnvironments/peerNetworkWatcher.ts";
import { LineageService } from "../packages/desktop/src/main/training/studioLineageRow2815.ts";
import { SweepRunner } from "../packages/desktop/src/main/training/studioSweepRow2810.ts";
import { TrainingJobStore } from "../packages/desktop/src/main/training/trainingJobStore.ts";
import { createTrainingPowerPolicy } from "../packages/desktop/src/main/training/trainingPowerPolicy.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-idle-timers-"));
after(() => rm(root, { recursive: true, force: true }));

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface IntervalTracker {
  activeCount(): number;
  createdCount(): number;
}

/** Tracks live `setInterval` handles created during `run` and always restores global timers. */
async function withIntervalTracker<T>(run: (tracker: IntervalTracker) => Promise<T>): Promise<T> {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const active = new Set<ReturnType<typeof setInterval>>();
  let created = 0;

  globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const handle = originalSetInterval(handler as (...cbArgs: unknown[]) => void, timeout, ...args);
    created += 1;
    active.add(handle);
    return handle;
  }) as typeof globalThis.setInterval;

  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    if (handle !== undefined) active.delete(handle);
    return originalClearInterval(handle);
  }) as typeof globalThis.clearInterval;

  try {
    return await run({
      activeCount: () => active.size,
      createdCount: () => created,
    });
  } finally {
    for (const handle of active) originalClearInterval(handle);
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
}

test("trainingPowerPolicy runs 0 timers when idle, arms on active or deferred work, and disarms cleanly when finished", async () => {
  const dir = join(root, "power-policy");
  await mkdir(dir, { recursive: true });
  await withIntervalTracker(async (tracker) => {
    const store = new TrainingJobStore(join(dir, "jobs.json"), () => 1_000);
    const actions: string[] = [];
    const runner = {
      pause: (id: string) => {
        actions.push(`pause:${id}`);
        const current = store.get(id);
        if (current) store.put({ ...current, state: "paused" });
      },
      apply: (id: string, input: { type: string; command?: string }) => {
        actions.push(`apply:${input.command ?? input.type}`);
        const current = store.get(id);
        if (!current) return undefined;
        const next = { ...current, state: "queued" as const };
        store.put(next);
        return next;
      },
      runTraining: async (id: string) => {
        actions.push(`run:${id}`);
        const current = store.get(id);
        if (current) store.put({ ...current, state: "running" });
      },
    };
    let idleSeconds = 0;
    const policy = createTrainingPowerPolicy(
      store,
      runner as never,
      async () => ({ path: "/model" }) as never,
      { warn() {} },
      { sampleIdleSeconds: () => idleSeconds, pollMs: 15 },
    );

    try {
      assert.equal(policy.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "idle policy spawns 0 timers");

      // Policy / activity updates while idle must not arm a timer.
      policy.apply({ backgroundPaused: true, reasons: ["battery"] });
      policy.applyActivity(true);
      policy.onSystemResume();
      await wait(40);
      assert.equal(policy.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "idle updates keep 0 timers");

      // Starting a deferred background job arms the power timer.
      policy.apply({ backgroundPaused: false, reasons: [] });
      policy.applyActivity(false);
      const baseJob: TrainingJob = {
        id: "job-1",
        kind: "train",
        name: "bg",
        state: "queued",
        createdAt: 1,
        updatedAt: 1,
        attempt: 0,
        baseModel: "orvlet/base",
      };
      store.put(baseJob);
      policy.deferBackground(baseJob.id, ["user-active"]);
      assert.equal(policy.isPolling(), true);
      assert.equal(tracker.activeCount(), 1, "deferred job arms 1 power timer");

      // System resume while idle conditions clear resumes the deferred job without waiting.
      idleSeconds = 300;
      policy.onSystemResume();
      await wait(60);
      assert.ok(actions.includes("run:job-1"), "paused job resumed cleanly on resume transition");
      assert.equal(store.get("job-1")?.state, "running");
      assert.equal(policy.isPolling(), true);
      assert.equal(tracker.activeCount(), 1, "running job keeps power timer armed");

      // Completing the job disarms the timer back to 0.
      store.put({ ...store.get("job-1")!, state: "completed" });
      assert.equal(policy.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "completed job disarms power timer cleanly");

      // User pause on a newly running job also disarms cleanly after unclaim.
      store.put({ ...baseJob, id: "job-2", state: "running" });
      assert.equal(tracker.activeCount(), 1);
      policy.unclaim("job-2");
      store.put({ ...store.get("job-2")!, state: "paused" });
      assert.equal(policy.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "user-paused job leaves 0 active timers");
    } finally {
      policy.dispose();
    }
  });
});

test("SweepRunner runs 0 timers when idle, arms on start, and disarms on completion and stop", async () => {
  const dir = join(root, "sweep-runner");
  await mkdir(dir, { recursive: true });
  await withIntervalTracker(async (tracker) => {
    const jobs = new Map<string, TrainingJob>();
    const runner = new SweepRunner({
      file: join(dir, "sweeps.json"),
      now: () => 1,
      tickMs: 15,
      logger: { warn() {} },
      startJob: async (req) => {
        jobs.set(req.name, {
          id: req.name,
          kind: "train",
          state: "running",
          name: req.name,
          validLoss: [{ iteration: 5, loss: req.name.endsWith("-1") ? 1.5 : 1.1 }],
        } as unknown as TrainingJob);
        setTimeout(() => {
          const cur = jobs.get(req.name);
          if (cur && cur.state === "running") jobs.set(req.name, { ...cur, state: "completed" });
        }, 25);
        return req.name;
      },
      job: (id) => jobs.get(id),
      busy: () => [...jobs.values()].some((j) => j.state === "running"),
      stopJob: async (id) => {
        const cur = jobs.get(id);
        if (cur) jobs.set(id, { ...cur, state: "stopped" });
      },
      deleteAdapter: async () => {},
    });

    try {
      assert.equal(runner.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "idle SweepRunner creates 0 timers");

      const req = startSweepRequestSchema.parse({
        op: "startSweep",
        model: "m",
        datasetPath: "/data/train.jsonl",
        name: "sw",
        hyperparameters: presetHyperparameters("quick"),
        grid: { rank: [4, 8] },
      });
      await runner.start(req);
      assert.equal(runner.isPolling(), true);
      assert.equal(tracker.activeCount(), 1, "active sweep arms 1 timer");

      const deadline = Date.now() + 5_000;
      while ((await runner.list())[0]?.state === "running" && Date.now() < deadline) await wait(15);
      assert.equal((await runner.list())[0]?.state, "completed");
      assert.equal(runner.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "finished sweep disarms back to 0 timers");

      // Start a second sweep and stop it immediately -> disarms back to 0.
      const second = await runner.start({ ...req, name: "sw-stop" });
      assert.equal(tracker.activeCount(), 1);
      await runner.stop(second.id);
      assert.equal(runner.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "stopped sweep disarms back to 0 timers");
    } finally {
      runner.dispose();
    }
  });
});

test("LineageService runs 0 timers when idle, arms on replay, and disarms once judged", async () => {
  const dir = join(root, "lineage");
  await mkdir(dir, { recursive: true });
  const datasetPath = join(dir, "train.jsonl");
  await writeFile(datasetPath, '{"text":"hello"}\n');

  await withIntervalTracker(async (tracker) => {
    const jobs = new Map<string, TrainingJob>();
    const originalJob = {
      id: "orig-1",
      name: "orig",
      kind: "train",
      state: "completed",
      createdAt: 1,
      updatedAt: 1,
      attempt: 1,
      hyperparameters: presetHyperparameters("quick"),
    } as unknown as TrainingJob;
    jobs.set(originalJob.id, originalJob);

    const sha = "a".repeat(64);
    const service = new LineageService({
      root: join(dir, "studio"),
      jobDirectory: (id) => join(dir, "jobs", id),
      now: () => 100,
      jobs: () => [...jobs.values()],
      job: (id) => jobs.get(id),
      adapters: async () => [
        { path: join(dir, "a1"), record: { id: "orig-1", name: "orig", baseModel: "m", datasetName: "d", datasetSHA256: sha, adapterSHA256: sha, finalValidLoss: 1.0 } as never },
        { path: join(dir, "a2"), record: { id: "replay-1", name: "orig-replay", baseModel: "m", datasetName: "d", datasetSHA256: sha, adapterSHA256: sha, finalValidLoss: 1.0 } as never },
      ],
      evaluations: async () => [],
      startJob: async () => {
        jobs.set("replay-1", { ...originalJob, id: "replay-1", name: "orig-replay", state: "running" });
        return "replay-1";
      },
      logger: { warn() {} },
      tickMs: 15,
    });

    try {
      await wait(30);
      assert.equal(service.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "idle LineageService spawns 0 timers");

      await service.saveRecipe(
        originalJob,
        { model: "m", datasetPath, name: "orig", hyperparameters: presetHyperparameters("quick") },
        sha,
      );
      const replayId = await service.replay("orig-1");
      assert.equal(replayId, "replay-1");
      assert.equal(service.isPolling(), true);
      assert.equal(tracker.activeCount(), 1, "pending replay arms 1 timer");

      // Finish the replay job; next tick judges it and disarms.
      jobs.set("replay-1", { ...jobs.get("replay-1")!, state: "completed" });
      const deadline = Date.now() + 2_000;
      while (service.isPolling() && Date.now() < deadline) await wait(15);
      assert.equal(service.isPolling(), false);
      assert.equal(tracker.activeCount(), 0, "judged replay disarms back to 0 timers");
      const { replays } = await service.graph();
      assert.equal(replays.length, 1);
      assert.equal(replays[0]?.verdict, "byte-identical");
    } finally {
      service.dispose();
    }
  });
});

test("trainingSupervisor runs 0 active timers when idle, enforces idle-only admission on demand, and disarms after a job finishes", async () => {
  const dir = join(root, "supervisor");
  const dataRoot = join(dir, "data");
  const modelFolder = join(dir, "base-model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({
    model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, intermediate_size: 3072, vocab_size: 151_936, quantization: { group_size: 64, bits: 4 },
  }));
  await writeFile(join(modelFolder, "model.safetensors"), "x".repeat(1000));
  const pythonFolder = join(dir, "py");
  await mkdir(pythonFolder, { recursive: true });
  const python = join(pythonFolder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  await writeFile(join(pythonFolder, "fake-train-python.mode.json"), JSON.stringify({ stepMs: 10, exactState: true }));
  const worker = join(dir, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const dataset = join(dir, "data.jsonl");
  const chat = (q: string) => JSON.stringify({ messages: [{ role: "user", content: q }, { role: "assistant", content: "A" }] });
  await writeFile(dataset, Array.from({ length: 12 }, (_, i) => chat(`Q${i}?`)).join("\n") + "\n");
  const models: OrvletEngineModel[] = [{ id: "orvlet/base", name: "base", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 1000, kind: "chat", readiness: "", quantization: "4bit" }];

  await withIntervalTracker(async (tracker) => {
    let idleSeconds = 5;
    const supervisor = createTrainingSupervisor({
      dataRoot,
      workerScript: worker,
      converterScript: undefined,
      engineExecutable: null,
      env: process.env,
      logger: { info: () => {}, warn: () => {} },
      models: async () => models,
      modelsDirectory: async () => join(dataRoot, "models"),
      networkEnv: async () => ({}),
      totalMemoryBytes: 64 * 1024 ** 3,
      pythonCandidates: [],
      powerPollMs: 20,
      gpuSampleIntervalMs: 30,
      sweepPollMs: 20,
      sampleIdleSeconds: () => idleSeconds,
      sampleAvailableMemory: async () => 50,
    });

    try {
      await wait(40);
      assert.equal(tracker.activeCount(), 0, "fresh idle trainingSupervisor has 0 active intervals");

      assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
      assert.equal((await supervisor.handle({ op: "setBackgroundTraining", settings: { idleOnly: true, idleSeconds: 120 } })).ok, true);
      assert.equal(tracker.activeCount(), 0, "enabling idleOnly while idle still has 0 active intervals");

      // On-demand sampling still blocks starting while the user is active.
      const hp = { ...presetHyperparameters("quick"), iterations: 4, saveEvery: 4, batchSize: 4 };
      const blocked = await supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: dataset, name: "t1", hyperparameters: hp });
      assert.equal(blocked.ok, false);
      assert.match(blocked.error ?? "", /only while you are away/u);
      assert.equal(tracker.activeCount(), 0, "refused start leaves 0 active intervals");

      // Once idle, starting a fine-tune arms the training timers and completes cleanly.
      idleSeconds = 300;
      const started = await supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: dataset, name: "t2", hyperparameters: hp });
      assert.equal(started.ok, true, started.error);
      assert.ok(tracker.activeCount() >= 2, `expected training timers armed while active, got ${tracker.activeCount()}`);

      const deadline = Date.now() + 15_000;
      for (;;) {
        const job = (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === started.jobId);
        if (job?.state === "completed") break;
        if (Date.now() > deadline) throw new Error(`job stayed ${job?.state}`);
        await wait(20);
      }
      await wait(50);
      assert.equal(tracker.activeCount(), 0, "all training timers disarm back to 0 once job finishes");

      supervisor.onSystemResume();
      assert.equal(tracker.activeCount(), 0, "system resume while idle keeps 0 active timers");
    } finally {
      await supervisor.dispose();
    }
  });
});

test("PeerNetworkWatcher and PeerEnvironmentService run 0 timers without active peers or when links are disabled, re-arm on add/enable, and disarm on remove/disable", async () => {
  const dir = join(root, "peers");
  await mkdir(dir, { recursive: true });
  const fakeEncryption = {
    encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
    decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
  };

  await withIntervalTracker(async (tracker) => {
    // 1. Direct PeerNetworkWatcher gate.
    let shouldWatch = false;
    const events: string[] = [];
    const watcher = new PeerNetworkWatcher({
      interfaces: () => ({ en0: [{ address: "10.0.0.2" }] }),
      now: () => 10_000,
      onEvent: async (reason) => { events.push(reason); },
      shouldRun: () => shouldWatch,
    });
    watcher.start();
    assert.equal(watcher.isRunning(), false);
    assert.equal(tracker.activeCount(), 0, "watcher with shouldRun=false arms 0 timers");
    await watcher.noteResume();
    assert.deepEqual(events, [], "resume is a no-op while watcher is gated off");

    shouldWatch = true;
    watcher.sync();
    assert.equal(watcher.isRunning(), true);
    assert.equal(tracker.activeCount(), 2, "watcher arms both 10s and 60s timers when active");

    shouldWatch = false;
    watcher.sync();
    assert.equal(watcher.isRunning(), false);
    assert.equal(tracker.activeCount(), 0, "watcher clears both timers immediately when gated off");
    watcher.stop();

    // 2. PeerEnvironmentService lifecycle.
    const fp = "a".repeat(64);
    const service = new PeerEnvironmentService({
      store: new PeerEnvironmentStore(join(dir, "peer-environments.json"), fakeEncryption),
      logger: { info: () => {}, warn: () => {} },
      now: () => 1_000_000,
      machineName: () => "Mac",
      interfaces: () => ({ en0: [{ address: "10.0.0.2" }] }),
      onChanged: () => {},
      request: async () => ({
        ok: true,
        status: 200,
        body: { token: "tok-1", link: { access: "limited" } },
      }),
      probe: async () => ({
        ok: true,
        session: {
          host: { name: "Remote Mac", version: "1.0" },
          grant: { scopes: ["orchestration:read"], includesAccessManagement: false, canActWithAnyPermission: false },
          addresses: [],
        },
      }),
    });

    try {
      await service.initialize();
      service.start();
      assert.equal(service.isWatching(), false);
      assert.equal(tracker.activeCount(), 0, "0 saved peers -> 0 timers");

      // Turning on linksEnabled with 0 peers still runs 0 timers.
      await service.act({ type: "setLinksEnabled", enabled: true });
      assert.equal(service.isWatching(), false);
      assert.equal(tracker.activeCount(), 0, "linksEnabled with 0 peers -> 0 timers");

      // Adding a linked peer arms the watcher immediately.
      const added = await service.act({
        type: "add",
        address: `https://10.0.0.9:4321/#fp=${fp}`,
        code: "123456",
        name: "Remote Mac",
        linkAccess: "limited",
      });
      const envId = added.environments[0]!.id;
      assert.equal(service.isWatching(), true);
      assert.equal(tracker.activeCount(), 2, "adding linked peer re-arms both watcher timers");

      // Disabling links disarms cleanly; re-enabling re-arms immediately.
      await service.act({ type: "setLinksEnabled", enabled: false });
      assert.equal(service.isWatching(), false);
      assert.equal(tracker.activeCount(), 0, "disabling links disarms watcher to 0 timers");

      await service.act({ type: "setLinksEnabled", enabled: true });
      assert.equal(service.isWatching(), true);
      assert.equal(tracker.activeCount(), 2, "re-enabling links re-arms watcher immediately");

      // System suspend disarms cleanly; resume re-arms immediately.
      service.setSuspended(true);
      assert.equal(service.isWatching(), false);
      assert.equal(tracker.activeCount(), 0, "suspend disarms peer watcher");
      service.setSuspended(false);
      assert.equal(service.isWatching(), true);
      assert.equal(tracker.activeCount(), 2, "resume re-arms peer watcher");

      // Removing the peer disarms back to 0.
      await service.act({ type: "remove", environmentId: envId });
      assert.equal(service.isWatching(), false);
      assert.equal(tracker.activeCount(), 0, "removing last peer disarms watcher to 0 timers");
    } finally {
      service.stop();
    }
  });
});

test("activityTimelineSampler runs 0 timers while idle, off, locked, suspended, or with no open windows, and arms/disarms cleanly", async () => {
  const dir = join(root, "timeline");
  await mkdir(dir, { recursive: true });
  const service = await createActivityTimelineService({
    filePath: join(dir, "activity-timeline.json"),
    now: () => 5_000,
    newId: () => "evt-1",
  });

  await withIntervalTracker(async (tracker) => {
    let locked = false;
    let windowsOpen = true;
    let reads = 0;
    const sampler = createActivityTimelineSampler({
      service,
      readFrontmost: async () => {
        reads += 1;
        return { pid: 99, name: "Xcode", windowTitle: "App.swift" };
      },
      hostPids: [process.pid],
      isForbidden: () => false,
      isScreenLocked: () => locked,
      hasOpenWindows: () => windowsOpen,
      intervalMs: 25,
    });

    try {
      // Off by default: 0 timers even after start().
      sampler.start();
      assert.equal(sampler.isRunning(), false);
      assert.equal(tracker.activeCount(), 0, "timeline off -> 0 timers");

      // Enabled with only sites (no includedApps): still 0 timers.
      await service.setPolicy({ enabled: true, includedSites: ["docs.example.com"] });
      assert.equal(sampler.isRunning(), false);
      assert.equal(tracker.activeCount(), 0, "no includedApps -> 0 timers");

      // Including an app arms the 5s sampler timer automatically via service subscription.
      await service.setPolicy({ includedApps: ["Xcode"] });
      assert.equal(sampler.isRunning(), true);
      assert.equal(tracker.activeCount(), 1, "active recording with included app arms 1 timer");
      await wait(45);
      assert.ok(reads >= 1, "armed sampler actually samples frontmost app");
      assert.equal(service.state().eventCount, 1);

      // Closing all windows disarms; reopening re-arms.
      windowsOpen = false;
      sampler.sync();
      assert.equal(sampler.isRunning(), false);
      assert.equal(tracker.activeCount(), 0, "0 open windows -> 0 timers");
      windowsOpen = true;
      sampler.sync();
      assert.equal(sampler.isRunning(), true);
      assert.equal(tracker.activeCount(), 1, "reopened window re-arms timer");

      // System suspend disarms; resume re-arms.
      sampler.setSuspended(true);
      assert.equal(sampler.isRunning(), false);
      assert.equal(tracker.activeCount(), 0, "suspended -> 0 timers");
      sampler.setSuspended(false);
      assert.equal(sampler.isRunning(), true);
      assert.equal(tracker.activeCount(), 1, "resumed -> 1 timer");

      // Screen lock disarms; unlock re-arms.
      locked = true;
      sampler.sync();
      assert.equal(sampler.isRunning(), false);
      assert.equal(tracker.activeCount(), 0, "locked screen -> 0 timers");
      locked = false;
      sampler.sync();
      assert.equal(sampler.isRunning(), true);
      assert.equal(tracker.activeCount(), 1, "unlocked screen -> 1 timer");

      // Pausing and turning off disarm cleanly.
      await service.setPolicy({ paused: true });
      assert.equal(sampler.isRunning(), false);
      assert.equal(tracker.activeCount(), 0, "paused -> 0 timers");

      await service.setPolicy({ paused: false });
      assert.equal(sampler.isRunning(), true);
      assert.equal(tracker.activeCount(), 1, "unpaused -> 1 timer");

      await service.setPolicy({ enabled: false });
      assert.equal(sampler.isRunning(), false);
      assert.equal(tracker.activeCount(), 0, "disabled -> 0 timers");
    } finally {
      sampler.stop();
    }
  });
});
