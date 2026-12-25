// Real product-path acceptance for row 1557 (not part of the default test run; needs a model and an MLX Python).
//
//   pnpm exec tsx tests/run-vlm-product-acceptance-row1557.ts <work-dir> <qwen3-vl model dir> <python-with-mlx-vlm> <mode> [options]
//
// Modes
//   cancel                  start a job through Main's supervisor, Stop it mid-training, check the partial adapter is never
//                           evaluated or reported as passed, Resume (restart from iteration 0) and require the evaluation.
//   seeds <csv> [--hp json] train + independent evaluation through the same supervisor for each fixture seed; writes one
//                           result per seed. --hp overrides frozen defaults (tuning runs only).
//
// Everything goes through createTrainingSupervisor with the real train worker script, the real Python and the real model:
// the same code path as Main's `trainAndExport` IPC handler. No network; one worker process at a time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { VLM_DEFAULT_HYPERPARAMETERS, type TrainingJob } from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const [workArg, modelArg, python, mode, ...rest] = process.argv.slice(2);
if (!workArg || !modelArg || !python || !mode) throw new Error("usage: <work-dir> <model dir> <python> cancel|seeds [csv] [--hp json]");
const work = resolve(workArg);
const modelPath = resolve(modelArg.replace(/^~/u, process.env.HOME ?? "~"));
mkdirSync(work, { recursive: true });
const workerScript = resolve("packages/desktop/native/train-worker/orvlet_train.py");
const fixtureDir = resolve("packages/desktop/native/train-worker/tests");

function fixture(seed: number): string {
  const directory = join(work, `data-${seed}`);
  execFileSync(python, ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(fixtureDir)}); from vlm_fixture_row1557 import build_fixture; build_fixture(${JSON.stringify(directory)}, seed=${seed})`], { stdio: "inherit" });
  return directory;
}

const models: OrvletEngineModel[] = [{ id: "mlx-community/Qwen3-VL-2B-Instruct-4bit", name: "Qwen3-VL-2B", source: "lmstudio", format: "mlx", path: modelPath, sizeBytes: 1, kind: "chat", readiness: "ready", quantization: "4bit" } as OrvletEngineModel];
const supervisor = createTrainingSupervisor({
  dataRoot: join(work, "data-root"),
  workerScript,
  converterScript: undefined,
  engineExecutable: null,
  env: { HOME: process.env.HOME, LANG: "en_US.UTF-8" },
  logger: { info: () => {}, warn: (message) => console.warn(message) },
  models: async () => models,
  modelsDirectory: async () => join(work, "models"),
  networkEnv: async () => ({}),
  totalMemoryBytes: 128 * 1024 ** 3,
  pythonCandidates: [],
});

const jobOf = async (id: string) => (await supervisor.handle({ op: "state" })).state!.jobs.find((job) => job.id === id);
async function wait(id: string, states: readonly string[], predicate: (job: TrainingJob) => boolean = () => true, timeoutMs = 1_500_000): Promise<TrainingJob> {
  const began = Date.now();
  for (;;) {
    const job = await jobOf(id);
    if (job && states.includes(job.state) && predicate(job)) return job;
    if (Date.now() - began > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} ${job?.step ?? ""} ${job?.detail ?? ""}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
const hpOverride = rest.includes("--hp") ? (JSON.parse(rest[rest.indexOf("--hp") + 1]!) as Record<string, unknown>) : {};
const start = (datasetDirectory: string, name: string) =>
  supervisor.handle({
    op: "startVisionLanguageTraining",
    model: models[0]!.id,
    datasetDirectory,
    name,
    replayResponses: "base-model",
    hyperparameters: { ...VLM_DEFAULT_HYPERPARAMETERS, ...hpOverride },
  });

const used = await supervisor.handle({ op: "usePython", path: python });
assert.equal(used.ok, true, used.error);
const addon = (await supervisor.handle({ op: "state" })).state!.addon;
console.log(JSON.stringify({ python, visionLanguageCapability: addon.assessment?.visionLanguage, mlxVlm: addon.assessment?.packages["mlx-vlm"] }));

try {
  if (mode === "cancel") {
    const data = fixture(4242);
    const started = await start(data, "cancel-restart");
    assert.equal(started.ok, true, started.error);
    const id = started.jobId!;
    const second = await start(data, "overlap");
    assert.match(second.error ?? "", /still running/u, "one job at a time");
    const running = await wait(id, ["running"], (job) => (job.iteration ?? 0) >= 5);
    const stopRequestedAt = Date.now();
    await supervisor.handle({ op: "stop", jobId: id });
    const stopped = await wait(id, ["stopped"], () => true, 120_000);
    const stopSeconds = (Date.now() - stopRequestedAt) / 1000;
    const adapterDirectory = join(work, "data-root", "adapters", id);
    const manifest = JSON.parse(readFileSync(join(adapterDirectory, "orvlet_vlm_adapter.json"), "utf8"));
    assert.equal(stopped.visionLanguage, undefined, "a stopped run is not evaluated");
    assert.ok(manifest.stopped, "the worker recorded the stop");
    assert.ok(manifest.completedIterations < manifest.requestedIterations);
    const afterStop = { iteration: stopped.iteration, completedIterations: manifest.completedIterations, requestedIterations: manifest.requestedIterations, stopSeconds, runningIterationAtStop: running.iteration };
    console.log("stopped", JSON.stringify(afterStop));
    const resumed = await supervisor.handle({ op: "resume", jobId: id });
    assert.equal(resumed.ok, true, resumed.error);
    const done = await wait(id, ["completed", "failed"]);
    assert.equal(done.state, "completed", done.detail);
    assert.equal(done.attempt, 2);
    assert.equal(done.iteration, VLM_DEFAULT_HYPERPARAMETERS.iterations, "the restart ran every iteration from 0");
    assert.equal(done.visionLanguage?.completedIterations, VLM_DEFAULT_HYPERPARAMETERS.iterations);
    const finalManifest = JSON.parse(readFileSync(join(adapterDirectory, "orvlet_vlm_adapter.json"), "utf8"));
    assert.equal(finalManifest.stopped, null);
    writeFileSync(join(work, "cancel-result.json"), JSON.stringify({ afterStop, final: { state: done.state, attempt: done.attempt, iteration: done.iteration, detail: done.detail, visionLanguage: done.visionLanguage } }, null, 2));
    console.log("restarted", JSON.stringify({ state: done.state, attempt: done.attempt, passed: done.visionLanguage?.passed, detail: done.detail }));
  } else if (mode === "seeds") {
    const seeds = (rest[0] ?? "").split(",").map((value) => Number(value));
    assert.ok(seeds.length > 0 && seeds.every(Number.isInteger), "seeds <csv>");
    const results: unknown[] = [];
    for (const seed of seeds) {
      const started = await start(fixture(seed), `seed-${seed}`);
      assert.equal(started.ok, true, started.error);
      const job = await wait(started.jobId!, ["completed", "failed", "stopped"]);
      const e = job.visionLanguage;
      const row = { seed, state: job.state, passed: e?.passed ?? false, detail: job.detail, hyperparameters: { ...VLM_DEFAULT_HYPERPARAMETERS, ...hpOverride }, base: e?.base, adapter: e?.adapter, checks: e?.checks, trainedSeconds: job.trainedSeconds };
      results.push(row);
      console.log(JSON.stringify({ seed, state: job.state, passed: row.passed, image: e ? `${e.adapter.imageCorrect}/${e.adapter.imageExamples}` : null, control: e ? `${e.adapter.controlCorrect}/${e.adapter.controlExamples}` : null, text: e ? `${e.adapter.textCorrect}/${e.adapter.textExamples}` : null }));
      await supervisor.handle({ op: "removeJob", jobId: job.id });
    }
    const label = rest.includes("--label") ? rest[rest.indexOf("--label") + 1] : "run";
    writeFileSync(join(work, `seeds-${label}.json`), JSON.stringify({ seeds, hpOverride, results }, null, 2));
    console.log(`passed ${results.filter((r) => (r as { passed: boolean }).passed).length} of ${results.length}`);
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
} finally {
  await supervisor.dispose();
}
