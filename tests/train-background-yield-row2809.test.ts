// Row 2809 (specs/train-background-yield-row-2809.md): a job started as background runs only while the
// Mac is idle, pauses when the user is active, the machine is hot or on battery, and resumes from its
// exact-state checkpoint without losing or repeating a step. Idle time, heat and power are injected
// fakes; the trainer is a fake process. No real Python, model, Electron or network is used.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  BACKGROUND_ACTIVE_BELOW_SECONDS,
  BACKGROUND_IDLE_START_SECONDS,
  backgroundHoldReasons,
  backgroundHoldText,
  nextUserActive,
  presetHyperparameters,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-background-test-"));
after(() => rm(root, { recursive: true, force: true }));

const chat = (user: string, answer: string) => JSON.stringify({ messages: [{ role: "user", content: user }, { role: "assistant", content: answer }] });
const hp = { ...presetHyperparameters("quick"), iterations: 40, saveEvery: 1000, batchSize: 4 };

// ── Pure rules ──

test("user activity has hysteresis, and an unknown idle time never counts as idle", () => {
  assert.equal(nextUserActive(true, 0), true);
  assert.equal(nextUserActive(false, BACKGROUND_ACTIVE_BELOW_SECONDS - 1), true, "input pauses at once");
  assert.equal(nextUserActive(true, BACKGROUND_IDLE_START_SECONDS - 1), true, "a short quiet spell does not resume");
  assert.equal(nextUserActive(true, BACKGROUND_IDLE_START_SECONDS), false);
  assert.equal(nextUserActive(false, 30), false, "a stray nudge between the thresholds does not thrash");
  for (const unknown of [undefined, Number.NaN, -1]) assert.equal(nextUserActive(false, unknown), true);
});

test("hold reasons combine activity, the engine policy and battery or heat even without a pause flag", () => {
  assert.deepEqual(backgroundHoldReasons({ userActive: false, idleKnown: true }), []);
  assert.deepEqual(backgroundHoldReasons({ userActive: true, idleKnown: true }), ["user-active"]);
  assert.deepEqual(backgroundHoldReasons({ userActive: true, idleKnown: false }), ["idle-unknown"]);
  // Performance mode does not set backgroundPaused, but a background job still yields to battery and heat.
  assert.deepEqual(backgroundHoldReasons({ userActive: false, idleKnown: true, engine: { backgroundPaused: false, reasons: [], conditions: { powerSource: "battery", thermalState: 2 } } }), ["battery", "thermal"]);
  assert.deepEqual(backgroundHoldReasons({ userActive: false, idleKnown: true, engine: { backgroundPaused: true, reasons: ["thermal-serious"], conditions: { thermalState: 2 } } }), ["thermal-serious"]);
  assert.deepEqual(backgroundHoldReasons({ userActive: false, idleKnown: true, engine: { backgroundPaused: false, reasons: [], conditions: { powerSource: "ac", thermalState: 1 } } }), []);
  assert.match(backgroundHoldText(["user-active", "battery"]), /you are using the Mac, on battery/u);
});

// ── Supervisor with a fake trainer, fake idle clock and fake power observations ──

async function harness(name: string, mode: Record<string, unknown>, idle: { seconds: number | undefined | "throw" } | undefined) {
  const dataRoot = join(root, name, "data");
  const modelFolder = join(root, name, "base-model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({
    model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, intermediate_size: 3072, vocab_size: 151_936, quantization: { group_size: 64, bits: 4 },
  }));
  await writeFile(join(modelFolder, "model.safetensors"), "x".repeat(1000));
  const pythonFolder = join(root, name, "py");
  await mkdir(pythonFolder, { recursive: true });
  const python = join(pythonFolder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  await writeFile(join(pythonFolder, "fake-train-python.mode.json"), JSON.stringify({ stepMs: 20, exactState: true, stepLog: true, ...mode }));
  const worker = join(root, name, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const dataset = join(root, name, "data.jsonl");
  await writeFile(dataset, Array.from({ length: 20 }, (_, index) => chat(`Q${index}?`, "A")).join("\n") + "\n");
  const models: OrvletEngineModel[] = [{ id: "orvlet/base", name: "base", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 1000, kind: "chat", readiness: "", quantization: "4bit" }];
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env,
    logger: { info: () => {}, warn: () => {} }, models: async () => models, modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3, pythonCandidates: [], powerPollMs: 15,
    backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
    sampleAvailableMemory: async () => 50,
    ...(idle ? { sampleUserIdleSeconds: () => { if (idle.seconds === "throw") throw new Error("idle unavailable"); return idle.seconds; } } : {}),
  });
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  const job = async (id: string): Promise<TrainingJob> => (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id)!;
  const waitFor = async (id: string, predicate: (job: TrainingJob) => boolean, what: string, timeoutMs = 20_000) => {
    const started = Date.now();
    for (;;) {
      const current = await job(id);
      if (current && predicate(current)) return current;
      if (Date.now() - started > timeoutMs) throw new Error(`${what}: job ${id} is ${current?.state} at ${current?.iteration}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const steps = async (id: string) => (await readFile(join(dataRoot, "training", "jobs", id, "steps.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  return { supervisor, dataRoot, dataset, job, waitFor, steps };
}
type Harness = Awaited<ReturnType<typeof harness>>;
const start = (h: Harness, background: boolean) =>
  h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "bg", hyperparameters: hp, background });

test("a background job started while the user is active waits, runs when idle, yields on input and resumes without losing a step", async () => {
  const idle = { seconds: 0 as number | undefined | "throw" };
  const h = await harness("yield", {}, idle);
  const started = await start(h, true);
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const waiting = await h.job(id);
  assert.equal(waiting.state, "paused", "no worker starts while the user is active");
  assert.equal(waiting.background, true);
  assert.match(waiting.detail ?? "", /you are using the Mac/u);
  assert.deepEqual(await h.steps(id), []);

  idle.seconds = 130; // the Mac has been idle past the start threshold
  await h.waitFor(id, (job) => job.state === "running" && (job.iteration ?? 0) >= 5, "runs while idle");
  // The user returns: input resets idle time and the job pauses at a checkpoint.
  idle.seconds = 1;
  const paused = await h.waitFor(id, (job) => job.state === "paused" && (job.iteration ?? 0) > 0, "pauses for the user");
  assert.match(paused.detail ?? "", /you are using the Mac/u);
  assert.ok((paused.iteration ?? 0) < 40);
  assert.equal(paused.lastCheckpoint, paused.iteration, "the pause checkpoint is at the exact paused step");
  assert.equal(paused.lastCheckpointExact, true);
  const firstAttempt = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs", id, "job-attempt-1.json"), "utf8"));
  const resumeManifest = join(firstAttempt.adapterDirectory, `${String(paused.iteration).padStart(7, "0")}_trainstate.json`);
  assert.equal(existsSync(resumeManifest), true, "the exact-state manifest exists at the pause checkpoint");
  const stepsAtPause = (await h.steps(id)).length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await h.steps(id)).length, stepsAtPause, "no step runs while the user is active");
  assert.equal((await h.job(id)).state, "paused");

  // Idle again, but in the hysteresis band: still paused.
  idle.seconds = BACKGROUND_IDLE_START_SECONDS - 10;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal((await h.job(id)).state, "paused");
  idle.seconds = 600;
  const done = await h.waitFor(id, (job) => job.state === "completed", "finishes after resuming");
  assert.equal(done.iteration, 40);
  const log = await h.steps(id);
  assert.deepEqual(log, Array.from({ length: 40 }, (_, index) => index + 1), "every step ran exactly once, in order");
  const resumed = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs", id, "job-attempt-2.json"), "utf8"));
  assert.equal(resumed.startIteration, paused.iteration);
  assert.match(resumed.resumeStateManifest, /_trainstate\.json$/u);
  assert.equal(resumed.resumeStateManifest, resumeManifest, "the resumed attempt used the pause checkpoint's exact-state manifest");
  await h.supervisor.dispose();
});

test("battery and heat pause a background job even when the engine does not pause background work, and clear on AC and cool", async () => {
  const idle = { seconds: 900 as number | undefined | "throw" };
  const h = await harness("conditions", {}, idle);
  const id = (await start(h, true)).jobId!;
  await h.waitFor(id, (job) => job.state === "running" && (job.iteration ?? 0) >= 3, "runs on AC");
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [], conditions: { powerSource: "battery", thermalState: 0 } });
  const onBattery = await h.waitFor(id, (job) => job.state === "paused", "pauses on battery");
  assert.match(onBattery.detail ?? "", /on battery/u);
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [], conditions: { powerSource: "ac", thermalState: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const hot = await h.job(id);
  assert.equal(hot.state, "paused");
  assert.match(hot.detail ?? "", /hot/u);
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [], conditions: { powerSource: "ac", thermalState: 0 } });
  const done = await h.waitFor(id, (job) => job.state === "completed", "resumes when cool and on AC");
  assert.equal(done.iteration, 40);
  assert.deepEqual(await h.steps(id), Array.from({ length: 40 }, (_, index) => index + 1));
  await h.supervisor.dispose();
});

test("an ordinary job ignores user activity; only the engine's power policy pauses it", async () => {
  const h = await harness("foreground", {}, { seconds: 0 });
  const id = (await start(h, false)).jobId!;
  await h.waitFor(id, (job) => job.state === "running" && (job.iteration ?? 0) >= 10, "runs while the user is active");
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [], conditions: { powerSource: "battery", thermalState: 3 } });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.notEqual((await h.job(id)).state, "paused", "battery and heat alone do not pause a foreground job; the engine policy flag does");
  h.supervisor.applyPowerPolicy({ backgroundPaused: true, reasons: ["battery"] });
  const paused = await h.waitFor(id, (job) => job.state === "paused", "engine policy pauses it");
  assert.match(paused.detail ?? "", /Paused for power/u);
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [] });
  assert.equal((await h.waitFor(id, (job) => job.state === "completed", "resumes")).iteration, 40);
  await h.supervisor.dispose();
});

test("without an idle source or when it throws, a background job never runs", async () => {
  for (const [name, idle] of [["no-sampler", undefined], ["throwing", { seconds: "throw" as const }]] as const) {
    const h = await harness(name, {}, idle);
    const id = (await start(h, true)).jobId!;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const job = await h.job(id);
    assert.equal(job.state, "paused");
    assert.match(job.detail ?? "", /idle time is unknown/u);
    assert.deepEqual(await h.steps(id), []);
    await h.supervisor.dispose();
  }
});

test("Resume on a background job means run now: it stops yielding to the user, and Pause is never overridden", async () => {
  const idle = { seconds: 0 as number | undefined | "throw" };
  const h = await harness("run-now", {}, idle);
  const id = (await start(h, true)).jobId!;
  await h.waitFor(id, (job) => job.state === "paused", "waits");
  assert.equal((await h.supervisor.handle({ op: "resume", jobId: id })).ok, true);
  const running = await h.waitFor(id, (job) => job.state === "running" && (job.iteration ?? 0) >= 3, "runs although the user is active");
  assert.equal(running.background, false);
  await h.supervisor.handle({ op: "pause", jobId: id });
  await h.waitFor(id, (job) => job.state === "paused", "user pause");
  idle.seconds = 900;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await h.job(id)).state, "paused", "a user pause is not undone by the idle gate");
  await h.supervisor.dispose();
});
