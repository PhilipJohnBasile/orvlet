// Train and export (specs/train-and-export.md): dataset validation, settings and the memory estimate,
// the add-on's detection with a fake Python, the job state machine, and Main's supervisor driving a
// fake trainer process (pause and resume, stop, crash restarts with backoff, crash-loop stop, quit)
// and the fuse and quantize steps. No real Python, model or network is used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  addonPackages,
  addonRequirementArguments,
  assessPythonProbe,
  comparePlanWithRun,
  measuredTrainingSeconds,
  AUDIO_TRAINING_ADDON_PACKAGES,
  compareVersions,
  estimateTrainingMemory,
  presetHyperparameters,
  reduceTrainingJob,
  splitTrainingDataset,
  trainingHyperparametersSchema,
  trainingModelShape,
  trainingResumeLabel,
  trainingWorkerEventSchema,
  validateTrainingDataset,
  type PythonProbe,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { probePython } from "../packages/desktop/src/main/training/pythonAddon.ts";
import { createTrainingSupervisor, type TrainingSupervisorOptions } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { TrainingJobStore } from "../packages/desktop/src/main/training/trainingJobStore.ts";
import { TrainingRunner, removeCheckpoints } from "../packages/desktop/src/main/training/trainingRunner.ts";
import { hashTrainingModelDirectory } from "../packages/desktop/src/main/training/trainingEvaluation.ts";
import { lossPath, parseHyperparameters, presetForm } from "../packages/ui/src/settings/model-library/trainShared.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-train-test-"));
after(() => rm(root, { recursive: true, force: true }));

const chat = (user: string, answer: string) => JSON.stringify({ messages: [{ role: "user", content: user }, { role: "assistant", content: answer }] });
const qwenConfig = {
  model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, intermediate_size: 3072, vocab_size: 151_936,
  quantization: { group_size: 64, bits: 4 },
};

// ── Dataset validation ──

test("chat, completions and text datasets validate; errors name their lines", () => {
  const valid = validateTrainingDataset([chat("Hi", "Hello"), chat("Codeword?", "BLUE-HERON-42")].join("\n") + "\n");
  assert.equal(valid.ok, true);
  assert.equal(valid.format, "chat");
  assert.equal(valid.examples, 2);
  assert.equal(valid.preview.length, 2);
  assert.ok(valid.estimatedTokens > 0);

  const completions = validateTrainingDataset(`${JSON.stringify({ prompt: "2+2", completion: "4" })}\n`);
  assert.equal(completions.format, "completions");
  assert.equal(validateTrainingDataset(`${JSON.stringify({ text: "plain" })}`).format, "text");

  const broken = validateTrainingDataset(
    [
      chat("a", "b"),
      "not json",
      "",
      JSON.stringify({ prompt: "p", completion: "c" }),
      JSON.stringify({ messages: [{ role: "user", content: "no answer" }] }),
      JSON.stringify({ messages: [{ role: "robot", content: "x" }] }),
      JSON.stringify([1, 2]),
    ].join("\n"),
  );
  assert.equal(broken.ok, false);
  assert.deepEqual(
    broken.errors.map((issue) => issue.line),
    [2, 3, 4, 5, 6, 7],
  );
  assert.match(broken.errors[2]!.message, /completions data; the dataset is chat data/u);
  assert.match(broken.errors[3]!.message, /assistant message/u);
  assert.equal(validateTrainingDataset("").ok, false);
});

test("the split is deterministic, keeps validation only when it fills a batch", () => {
  const sha = "ab".repeat(32);
  const first = splitTrainingDataset(100, 4, sha);
  assert.deepEqual(first, splitTrainingDataset(100, 4, sha));
  assert.equal(first.valid.length, 10);
  assert.equal(first.train.length, 90);
  assert.equal(new Set([...first.train, ...first.valid]).size, 100);
  assert.notDeepEqual(first.valid, splitTrainingDataset(100, 4, "cd".repeat(32)).valid);
  assert.deepEqual(splitTrainingDataset(20, 4, sha).valid, [], "2 validation examples cannot fill a batch of 4");
});

// ── Settings and estimate ──

test("presets, the settings form and the memory estimate", () => {
  const quick = presetHyperparameters("quick");
  assert.equal(trainingHyperparametersSchema.safeParse(quick).success, true);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, numLayers: 0 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, learningRate: 1 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, method: "grpo", grpoGroupSize: 1 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick, method: "grpo", grpoEpochs: 5 }).success, false);
  const form = presetForm("balanced");
  assert.deepEqual(parseHyperparameters(form), { value: presetHyperparameters("balanced") });
  assert.deepEqual(parseHyperparameters({ ...form, rank: "x" }), { error: "LoRA rank must be a number." });
  assert.match(String((parseHyperparameters({ ...form, batchSize: "0" }) as { error: string }).error), /^Batch size:/u);

  const shape = trainingModelShape(qwenConfig, 335_000_000);
  assert.ok(shape);
  assert.equal(shape.quantizationBits, 4);
  const small = estimateTrainingMemory(shape, { ...quick, batchSize: 4, maxSequenceLength: 512 }, 128 * 1024 ** 3);
  const large = estimateTrainingMemory(shape, { ...quick, batchSize: 8, maxSequenceLength: 4096 }, 128 * 1024 ** 3);
  assert.equal(small.level, "fits");
  assert.ok(large.requiredBytes! > small.requiredBytes!, "a larger batch needs more memory");
  const checkpointed = estimateTrainingMemory(shape, { ...quick, batchSize: 8, maxSequenceLength: 4096, gradientCheckpointing: true }, 128 * 1024 ** 3);
  assert.ok(checkpointed.requiredBytes! < large.requiredBytes!, "gradient checkpointing needs less");
  assert.match(small.explanation, /activations for a batch of 4 × 512 tokens/u);
  const grpo = estimateTrainingMemory(shape, { ...quick, method: "grpo", batchSize: 4, maxSequenceLength: 512, grpoGroupSize: 4 }, 128 * 1024 ** 3);
  assert.match(grpo.explanation, /4 prompts \(4 sampled sequences each\)/u);
  assert.ok(grpo.requiredBytes! > small.requiredBytes!, "GRPO estimates every sampled sequence");
  assert.equal(estimateTrainingMemory(shape, { ...quick, batchSize: 64, maxSequenceLength: 32_768 }, 16 * 1024 ** 3).level, "too-large");
  assert.equal(lossPath([{ iteration: 1, loss: 2 }], 100, 10), "");
  assert.equal(lossPath([{ iteration: 0, loss: 2 }, { iteration: 10, loss: 1 }], 100, 10), "0.0,0.0 100.0,10.0");
});

// ── Add-on detection ──

const probe = (overrides: Partial<PythonProbe> = {}, packages: Record<string, string | null> = {}): PythonProbe => ({
  event: "probe", protocol: 1, python: "3.14.6", executable: "/p/python3", prefix: "/p", virtualEnvironment: true, machine: "arm64",
  packages: { mlx: "0.32.2", "mlx-lm": "0.31.3", torch: null, numpy: "2.5.3", safetensors: "0.8.0", sentencepiece: "0.2.2", transformers: "5.17.0", ...packages },
  ...overrides,
});

test("the probe assessment names what is missing", () => {
  assert.equal(compareVersions("0.31.3", "0.31.0"), 1);
  assert.equal(compareVersions("0.9", "0.31.0"), -1);
  const good = assessPythonProbe(probe());
  assert.equal(good.training.ok, true);
  assert.equal(good.ggufConversion.ok, false);
  assert.match(good.ggufConversion.reason!, /torch/u);
  assert.equal(assessPythonProbe(probe({}, { torch: "2.14.0" })).ggufConversion.ok, true);
  assert.match(assessPythonProbe(probe({}, { "mlx-lm": null })).training.reason!, /no mlx-lm/u);
  assert.match(assessPythonProbe(probe({}, { "mlx-lm": "0.20.1" })).training.reason!, /too old/u);
  assert.match(assessPythonProbe(probe({ python: "3.9.6" })).training.reason!, /3\.9\.6 is too old/u);
  assert.match(assessPythonProbe(probe({ machine: "x86_64" })).training.reason!, /arm64/u);
});

test("speech training is its own capability and its pinned packages carry no audio-device library", () => {
  const without = assessPythonProbe(probe());
  assert.equal(without.audioTraining?.ok, false);
  assert.match(without.audioTraining!.reason!, /mlx-audio, miniaudio/u);
  assert.equal(assessPythonProbe(probe({}, { "mlx-audio": "0.4.8", miniaudio: "1.71" })).audioTraining?.ok, true);
  assert.match(assessPythonProbe(probe({ machine: "x86_64" }, { "mlx-audio": "0.4.8", miniaudio: "1.71" })).audioTraining!.reason!, /arm64/u);
  const names = addonPackages(false, true).map((item) => item.name);
  assert.deepEqual(addonPackages(false, false), addonPackages(false), "audio packages are opt-in");
  for (const name of ["mlx-audio", "miniaudio", "cffi", "scipy"]) assert.ok(names.includes(name), name);
  assert.ok(!names.includes("sounddevice") && !names.includes("pyaudio"), "nothing that can open a microphone");
  assert.deepEqual(addonRequirementArguments(AUDIO_TRAINING_ADDON_PACKAGES), ["mlx-audio==0.4.8", "miniaudio==1.71", "cffi==2.1.0", "scipy==1.18.0"]);
});

/** A fake interpreter: the fixture with a shebang for this Node, plus its mode file. */
async function fakePython(folder: string, mode: Record<string, unknown> = {}): Promise<string> {
  await mkdir(folder, { recursive: true });
  const source = await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8");
  const path = join(folder, "python3");
  await writeFile(path, `#!${process.execPath}\n${source}`);
  await chmod(path, 0o755);
  await writeFile(join(folder, "fake-train-python.mode.json"), JSON.stringify(mode));
  return path;
}

test("detection probes a real process and refuses what is not a Python with mlx-lm", async () => {
  const worker = join(root, "worker.py");
  await writeFile(worker, "# not used by the fake\n");
  const python = await fakePython(join(root, "py-good"));
  const assessment = await probePython({ python, workerScript: worker, env: process.env });
  assert.equal(assessment.python, "3.14.6");
  assert.equal(assessment.training.ok, true);
  const old = await fakePython(join(root, "py-old"), { mlxLm: "0.19.0" });
  assert.equal((await probePython({ python: old, workerScript: worker, env: process.env })).training.ok, false);
  await assert.rejects(probePython({ python: "python3", workerScript: worker, env: process.env }), /full path/u);
  await assert.rejects(probePython({ python: worker, workerScript: worker, env: process.env }), /not an executable/u);
  const liar = join(root, "liar");
  await writeFile(liar, "#!/bin/sh\necho hello\n");
  await chmod(liar, 0o755);
  await assert.rejects(probePython({ python: liar, workerScript: worker, env: process.env }), /expected form/u);
});

// ── Job state machine ──

const baseJob: TrainingJob = { id: "codeword-a1b2c3", kind: "train", name: "codeword", state: "queued", createdAt: 1, updatedAt: 1, attempt: 0 };

test("the job reducer follows events, commands and exits, and ignores stale attempts", async () => {
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "validation", iteration: 1 }).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "validation", iteration: 1, validReward: 0.5 }).success, true);
  let job = reduceTrainingJob(baseJob, { type: "started", attempt: 1 }, 2);
  assert.equal(job.state, "running");
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: { event: "progress", iteration: 1, iterations: 10, trainLoss: 4, learningRate: 1e-4, iterationsPerSecond: 1, tokensPerSecond: 100, trainedTokens: 100, peakMemoryBytes: 5, elapsedSeconds: 1 } }, 3);
  assert.equal(job.iteration, 1);
  assert.deepEqual(job.trainLoss, [{ iteration: 1, loss: 4 }]);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: { event: "progress", iteration: 2, iterations: 10, trainLoss: 3, trainReward: 0.75, learningRate: 1e-4, iterationsPerSecond: 1, tokensPerSecond: 100, trainedTokens: 100, peakMemoryBytes: 5, elapsedSeconds: 1 } }, 3.5);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: { event: "validation", iteration: 2, validReward: 0.5 } }, 3.6);
  assert.equal(job.trainReward, 0.75);
  assert.equal(job.validReward, 0.5);
  const jobPath = join(root, "reward-job.json");
  const writer = new TrainingJobStore(jobPath, () => 7);
  await writer.load();
  writer.put(job);
  await writer.flush();
  const reader = new TrainingJobStore(jobPath, () => 8);
  await reader.load();
  const restored = reader.get(job.id)!;
  assert.equal(restored.state, "interrupted");
  assert.equal(restored.trainReward, 0.75);
  assert.equal(restored.validReward, 0.5);
  const resumed = reduceTrainingJob(restored, { type: "command", command: "resume" }, 9);
  assert.equal(resumed.state, "queued");
  assert.equal(resumed.trainReward, 0.75);
  assert.equal(resumed.validReward, 0.5);
  const stale = reduceTrainingJob(job, { type: "event", attempt: 0, event: { event: "error", message: "old" } }, 4);
  assert.equal(stale, job, "an older attempt's event is ignored");
  job = reduceTrainingJob(job, { type: "command", command: "pause" }, 5);
  assert.equal(job.state, "pausing");
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: { event: "paused", iteration: 3 } }, 6);
  assert.equal(job.state, "paused");
  job = reduceTrainingJob(job, { type: "command", command: "resume" }, 7);
  assert.equal(job.state, "queued");
  job = reduceTrainingJob(job, { type: "started", attempt: 2 }, 8);
  const crashed = reduceTrainingJob(job, { type: "exit", attempt: 2, code: 139, signal: null, restart: "later" }, 9);
  assert.equal(crashed.state, "restarting");
  const blocked = reduceTrainingJob(job, { type: "exit", attempt: 2, code: null, signal: "SIGKILL", restart: "blocked" }, 9);
  assert.equal(blocked.state, "failed");
  assert.match(blocked.detail!, /several times \(signal SIGKILL\)/u);
  assert.equal(reduceTrainingJob(job, { type: "interrupted" }, 10).state, "interrupted");
  const done = reduceTrainingJob(job, { type: "event", attempt: 2, event: { event: "completed", iteration: 10 } }, 11);
  assert.equal(done.state, "completed");
  assert.equal(reduceTrainingJob(done, { type: "exit", attempt: 2, code: 0, signal: null, restart: "none" }, 12), done, "exit after completion changes nothing");
});

// ── Supervisor with a fake trainer ──

interface Harness {
  readonly supervisor: ReturnType<typeof createTrainingSupervisor>;
  readonly dataRoot: string;
  readonly python: string;
  readonly dataset: string;
}

async function harness(
  name: string,
  mode: Record<string, unknown> = {},
  extra: {
    engine?: string;
    converter?: string;
    models?: OrvletEngineModel[];
    sampleGpu?: TrainingSupervisorOptions["sampleGpu"];
    sampleInferenceMemory?: TrainingSupervisorOptions["sampleInferenceMemory"];
    sampleAvailableMemory?: TrainingSupervisorOptions["sampleAvailableMemory"];
  } = {},
): Promise<Harness> {
  const dataRoot = join(root, name, "data");
  const modelFolder = join(root, name, "base-model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify(qwenConfig));
  await writeFile(join(modelFolder, "model.safetensors"), "x".repeat(1000));
  const python = await fakePython(join(root, name, "py"), mode);
  const worker = join(root, name, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const dataset = join(root, name, "codeword.jsonl");
  await writeFile(dataset, Array.from({ length: 20 }, (_, index) => chat(`Codeword ${index}?`, "BLUE-HERON-42")).join("\n") + "\n");
  const models: OrvletEngineModel[] = extra.models ?? [
    { id: "orvlet/base", name: "base", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 1000, kind: "chat", readiness: "", quantization: "4bit" },
  ];
  const supervisor = createTrainingSupervisor({
    dataRoot,
    workerScript: worker,
    converterScript: extra.converter,
    engineExecutable: extra.engine ?? null,
    env: process.env,
    logger: { info: () => {}, warn: () => {} },
    models: async () => models,
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
    pythonCandidates: [],
    ...(extra.sampleGpu ? { sampleGpu: extra.sampleGpu, gpuSampleIntervalMs: 10 } : {}),
    ...(extra.sampleInferenceMemory ? { sampleInferenceMemory: extra.sampleInferenceMemory } : {}),
    // Tests never run sysctl: the pressure reading is a stub unless a test gives one.
    sampleAvailableMemory: extra.sampleAvailableMemory ?? (async () => 50),
  });
  return { supervisor, dataRoot, python, dataset };
}

async function waitForJob(h: Harness, id: string, states: readonly string[], timeoutMs = 20_000): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const result = await h.supervisor.handle({ op: "state" });
    const job = result.state?.jobs.find((item) => item.id === id);
    if (job && states.includes(job.state)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${job?.state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const quick = () => ({ ...presetHyperparameters("quick"), iterations: 8, saveEvery: 3, batchSize: 4 });

test("without the add-on nothing starts; with it a fine-tune runs, pauses, resumes and records its adapter", async () => {
  const h = await harness("happy", { stepMs: 40 });
  const refused = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "codeword", hyperparameters: quick() });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /Python add-on/u);
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const validation = await h.supervisor.handle({ op: "validateDataset", path: h.dataset });
  assert.equal(validation.validation?.ok, true);
  assert.equal(validation.validation?.examples, 20);
  const estimate = await h.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters: quick() });
  assert.equal(estimate.estimate?.qlora, true);

  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "codeword", hyperparameters: quick() });
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  const second = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "other", hyperparameters: quick() });
  assert.match(second.error ?? "", /still running/u, "one job at a time");

  await waitForJob(h, id, ["running"]);
  // Wait for a checkpoint, then pause.
  for (let tries = 0; tries < 200; tries += 1) {
    const job = (await h.supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id)!;
    if ((job.iteration ?? 0) >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await h.supervisor.handle({ op: "pause", jobId: id });
  const paused = await waitForJob(h, id, ["paused"]);
  assert.ok((paused.lastCheckpoint ?? 0) >= 3);
  assert.equal((await h.supervisor.handle({ op: "resume", jobId: id })).ok, true);
  const done = await waitForJob(h, id, ["completed"]);
  assert.equal(done.iteration, 8);
  assert.equal(done.dataset?.trainTokens, 640);
  const resumedConfig = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs", id, "job-attempt-2.json"), "utf8"));
  assert.equal(resumedConfig.startIteration, paused.lastCheckpoint);
  assert.match(resumedConfig.resumeAdapterFile, /\d{7}_adapters\.safetensors$/u);
  assert.equal(
    resumedConfig.resumeStateManifest,
    resumedConfig.resumeAdapterFile.replace(/_adapters\.safetensors$/u, "_trainstate.json"),
    "the worker is told which full-state manifest to verify",
  );

  const state = (await h.supervisor.handle({ op: "state" })).state!;
  const adapter = state.adapters.find((view) => view.record.id === id);
  assert.ok(adapter, "the finished adapter is in the library");
  assert.equal(adapter.record.baseModel, "orvlet/base");
  assert.equal(adapter.record.mlxLm, "0.31.3");
  assert.match(adapter.record.adapterSHA256, /^[0-9a-f]{64}$/u);
  const files = await readdir(adapter.path);
  assert.ok(!files.some((file) => /^\d{7}_/u.test(file)), "intermediate checkpoints are removed");

  // Fuse the adapter into a new model in the models folder.
  const fuse = await h.supervisor.handle({ op: "fuse", adapterId: id, name: "codeword fused" });
  assert.equal(fuse.ok, true, fuse.error);
  await waitForJob(h, fuse.jobId!, ["completed"]);
  const output = join(h.dataRoot, "models", "codeword-fused");
  assert.ok((await stat(join(output, "config.json"))).isFile());
  const derived = JSON.parse(await readFile(join(output, ".orvlet-model.json"), "utf8"));
  assert.deepEqual(derived.derivedFrom, { baseModel: "orvlet/base", adapter: id });
  // 20 examples at batch 4 keep no validation split: the fuse still succeeds and its report says why.
  const sidecars = (await readdir(output)).filter((file) => file.startsWith(".orvlet-training-evaluation-"));
  assert.equal(sidecars.length, 1, "the fused model carries its held-out report");
  const fusedReport = JSON.parse(await readFile(join(output, sidecars[0]!), "utf8"));
  assert.equal(fusedReport.evidenceVerified, false);
  assert.equal(fusedReport.measurements.reloadedFusedModel.status, "missing");
  assert.match(fusedReport.evaluation.reason, /No non-empty held-out/u);
  const reported = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((view) => view.record.id === id)!;
  assert.deepEqual(reported.evaluationReports?.map((report) => report.id), [fusedReport.id], "the adapter lists the same report");
  assert.match((await h.supervisor.handle({ op: "fuse", adapterId: id, name: "codeword fused" })).error!, /already exists/u);
  // GGUF export of an adapter needs PyTorch in the add-on.
  assert.match((await h.supervisor.handle({ op: "exportGguf", adapterId: id, name: "g", quantization: "Q8_0" })).error!, /torch/u);
  await h.supervisor.dispose();
});

test("a fuse measures base, adapter and reloaded output on the job's held-out split and binds the report to all hashes", async () => {
  const h = await harness("evaluated-fuse", { stepMs: 5 });
  await writeFile(h.dataset, Array.from({ length: 100 }, (_, index) => chat(`Codeword ${index}?`, "BLUE-HERON-42")).join("\n") + "\n");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "heldout", hyperparameters: { ...quick(), validationBatches: 2 } });
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  await waitForJob(h, id, ["completed"]);
  const fuse = await h.supervisor.handle({ op: "fuse", adapterId: id, name: "heldout fused" });
  assert.equal(fuse.ok, true, fuse.error);
  await waitForJob(h, fuse.jobId!, ["completed"]);
  const output = join(h.dataRoot, "models", "heldout-fused");
  const view = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((item) => item.record.id === id)!;
  const [report] = view.evaluationReports ?? [];
  assert.ok(report, "the adapter view lists the inspected report");
  assert.equal(report.evidenceVerified, true);
  assert.equal(report.evaluation.split, "validation");
  assert.equal(report.evaluation.splitRows, 10);
  assert.equal(report.evaluation.evaluatedRows, 8, "validationBatches × batchSize rows are measured");
  const split = await readFile(join(h.dataRoot, "training", "jobs", id, "data", "valid.jsonl"));
  assert.equal(report.evaluation.splitSHA256, createHash("sha256").update(split).digest("hex"));
  assert.deepEqual(
    Object.values(report.measurements).map((measurement) => measurement.status),
    ["measured", "measured", "measured"],
  );
  assert.equal(report.artifacts.adapter.sha256, view.record.adapterSHA256);
  assert.equal(report.artifacts.fusedModel.id, "heldout-fused");
  assert.equal(report.artifacts.fusedModel.sha256, await hashTrainingModelDirectory(output));
  assert.ok((await readdir(output)).includes(`.orvlet-training-evaluation-${report.id}.json`));
  await h.supervisor.dispose();
});

test("a failed held-out evaluation leaves the fused model usable with explicit missing measurements", async () => {
  const h = await harness("failed-evaluation", { stepMs: 5, evaluation: "fail" });
  await writeFile(h.dataset, Array.from({ length: 100 }, (_, index) => chat(`Codeword ${index}?`, "BLUE-HERON-42")).join("\n") + "\n");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "broken", hyperparameters: quick() });
  const id = started.jobId!;
  await waitForJob(h, id, ["completed"]);
  const fuse = await h.supervisor.handle({ op: "fuse", adapterId: id, name: "broken fused" });
  await waitForJob(h, fuse.jobId!, ["completed"]);
  const output = join(h.dataRoot, "models", "broken-fused");
  assert.ok((await stat(join(output, "config.json"))).isFile(), "the fused model is still installed");
  const [report] = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((item) => item.record.id === id)!.evaluationReports ?? [];
  assert.ok(report);
  assert.equal(report.evidenceVerified, false);
  for (const measurement of Object.values(report.measurements)) {
    assert.equal(measurement.status, "missing", "a failed measurement is never converted to a value");
  }
  await h.supervisor.dispose();
});

test("row 1423: Main refuses architectures mlx-lm cannot load and records support, components and greedy equivalence on Fuse", async () => {
  const h = await harness("architecture-support", {
    stepMs: 5,
    torch: "2.14.0",
    architectures: ["llama", "qwen3"],
    greedy: { adapter: [[1, 2, 3], [4, 5]], fused: [[1, 2, 3], [4, 6]] },
  });
  await writeFile(h.dataset, Array.from({ length: 100 }, (_, index) => chat(`Codeword ${index}?`, "BLUE-HERON-42")).join("\n") + "\n");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "supported", hyperparameters: { ...quick(), validationBatches: 2 } });
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  await waitForJob(h, id, ["completed"]);
  const fuse = await h.supervisor.handle({ op: "fuse", adapterId: id, name: "supported fused" });
  assert.equal(fuse.ok, true, fuse.error);
  await waitForJob(h, fuse.jobId!, ["completed"]);
  const [report] = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((item) => item.record.id === id)!.evaluationReports ?? [];
  assert.ok(report);
  assert.equal(report.evidenceVerified, true);
  assert.deepEqual(report.support, {
    modelType: "qwen3",
    architecture: null,
    training: "supported",
    trainingRuntime: "mlx-lm 0.31.3",
    inference: "model-library",
    ggufConversion: "unknown",
  });
  assert.deepEqual(report.outputEquivalence, {
    status: "measured",
    comparedPrompts: 2,
    identicalPrompts: 1,
    maxNewTokens: 32,
    temperature: 0,
    divergences: [{ prompt: 1, position: 1 }],
  });
  assert.equal(report.components?.baseModel.config.files[0], "config.json");
  assert.match(report.components?.baseModel.head.reason ?? "", /could not be read/u, "a weight file that is not safetensors is an explicit reason");
  assert.match(report.components?.fusedModel?.processor.reason ?? "", /no processor files/u);
  assert.equal(report.components?.adapterConfig.files[0], "adapter_config.json");

  // The base becomes an architecture this mlx-lm cannot load: every Python step is refused before it starts.
  const config = join(h.dataRoot, "..", "base-model", "config.json");
  await writeFile(config, JSON.stringify({ ...qwenConfig, model_type: "mystery_arch" }));
  const jobsBefore = (await h.supervisor.handle({ op: "state" })).state!.jobs.length;
  for (const request of [
    { op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "refused", hyperparameters: quick() },
    { op: "fuse", adapterId: id, name: "refused fused" },
    { op: "exportGguf", adapterId: id, name: "refused gguf", quantization: "Q8_0" },
  ] as const) {
    const refused = await h.supervisor.handle(request);
    assert.equal(refused.ok, false, request.op);
    assert.match(refused.error ?? "", /mystery_arch architecture, which mlx-lm 0\.31\.3 in the Python add-on cannot train\. It stays available for inference only\./u, request.op);
  }
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.length, jobsBefore, "no job or process was created");
  await h.supervisor.dispose();
});

test("row 1423: a GGUF export of an adapter reloads the 16-bit GGUF and binds its report to the exported file", async () => {
  const converterFolder = join(root, "gguf-check-converter");
  await mkdir(join(converterFolder, "gguf-py"), { recursive: true });
  const converter = join(converterFolder, "convert_hf_to_gguf.py");
  await writeFile(converter, "# fake converter\n");
  const engine = join(root, "fake-engine-gguf-check");
  await writeFile(engine, `#!/bin/sh\n[ "$1" = quantize ] || exit 3\nprintf 'GGUF-q' > "$5"\necho '{"object":"orvlet.quantize"}'\n`);
  await chmod(engine, 0o755);
  const h = await harness("gguf-check", { stepMs: 5, torch: "2.14.0", greedy: { adapter: [[1, 2, 3]], fused: [[1, 2, 3]] } }, { engine, converter });
  await writeFile(h.dataset, Array.from({ length: 100 }, (_, index) => chat(`Codeword ${index}?`, "BLUE-HERON-42")).join("\n") + "\n");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "gguf", hyperparameters: { ...quick(), validationBatches: 2 } });
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  await waitForJob(h, id, ["completed"]);

  // F16: the final file is the reloaded GGUF itself.
  const f16 = await h.supervisor.handle({ op: "exportGguf", adapterId: id, name: "codeword gguf", quantization: "F16" });
  assert.equal(f16.ok, true, f16.error);
  assert.equal((await waitForJob(h, f16.jobId!, ["completed", "failed"])).state, "completed");
  const folder = join(h.dataRoot, "models", "codeword-gguf");
  const file = join(folder, "codeword-gguf-F16.gguf");
  // Q4_K_M: the engine quantizes that GGUF; the quantized file is never presented as reloaded.
  const q4 = await h.supervisor.handle({ op: "exportGguf", adapterId: id, name: "codeword q4", quantization: "Q4_K_M" });
  assert.equal(q4.ok, true, q4.error);
  assert.equal((await waitForJob(h, q4.jobId!, ["completed", "failed"])).state, "completed");

  const reports = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((item) => item.record.id === id)!.evaluationReports ?? [];
  const exact = reports.find((report) => report.gguf?.quantization === "F16");
  const quantized = reports.find((report) => report.gguf?.quantization === "Q4_K_M");
  assert.ok(exact && quantized, "both GGUF exports are listed on the adapter");
  assert.equal(exact.evidenceVerified, true);
  assert.equal(exact.artifacts.fusedModel.id, "codeword-gguf");
  assert.equal(exact.artifacts.fusedModel.sha256, await hashTrainingModelDirectory(folder));
  assert.equal(exact.gguf?.source.sha256, createHash("sha256").update(await readFile(file)).digest("hex"), "the reloaded GGUF is the exported F16 file");
  assert.deepEqual(exact.gguf?.tensors, { status: "measured", compared: 310, identical: 310, maxAbsDifference: 0 });
  assert.equal(exact.gguf?.tokenizer.status, "measured");
  assert.deepEqual(exact.measurements.reloadedFusedModel, { status: "measured", value: 1.25 });
  assert.deepEqual(exact.gguf?.measurement, exact.measurements.reloadedFusedModel);
  assert.equal(exact.outputEquivalence?.status, "measured");
  assert.equal(exact.components?.fusedModel, undefined, "a GGUF keeps its configuration inside the file");
  assert.ok((await readdir(folder)).includes(`.orvlet-training-evaluation-${exact.id}.json`));

  assert.equal(quantized.evidenceVerified, true);
  assert.equal(quantized.artifacts.fusedModel.sha256, await hashTrainingModelDirectory(join(h.dataRoot, "models", "codeword-q4")));
  assert.deepEqual(quantized.gguf?.measurement, { status: "measured", value: 1.25 }, "the 16-bit source was reloaded and measured");
  assert.equal(quantized.measurements.reloadedFusedModel.status, "missing");
  assert.match(
    quantized.measurements.reloadedFusedModel.status === "missing" ? quantized.measurements.reloadedFusedModel.reason : "",
    /Q4_K_M file was quantized from the reloaded 16-bit GGUF and was not reloaded itself/u,
  );
  assert.equal(quantized.outputEquivalence?.status, "missing");
  assert.equal(quantized.gguf?.outputEquivalence.status, "measured");

  // Bytes that change after the export stop verifying the report.
  await writeFile(file, "changed");
  const changed = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((item) => item.record.id === id)!.evaluationReports ?? [];
  assert.equal(changed.find((report) => report.id === exact.id)?.evidenceVerified, false);
  await h.supervisor.dispose();
});

test("row 1423: a probe without the architecture list keeps the existing behavior and records unknown support", async () => {
  const h = await harness("architecture-unknown", { stepMs: 5 });
  await writeFile(join(h.dataRoot, "..", "base-model", "config.json"), JSON.stringify({ ...qwenConfig, model_type: "mystery_arch" }));
  await writeFile(h.dataset, Array.from({ length: 100 }, (_, index) => chat(`Codeword ${index}?`, "BLUE-HERON-42")).join("\n") + "\n");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "unknown", hyperparameters: { ...quick(), validationBatches: 2 } });
  assert.equal(started.ok, true, started.error);
  await waitForJob(h, started.jobId!, ["completed"]);
  const fuse = await h.supervisor.handle({ op: "fuse", adapterId: started.jobId!, name: "unknown fused" });
  assert.equal(fuse.ok, true, fuse.error);
  await waitForJob(h, fuse.jobId!, ["completed"]);
  const [report] = (await h.supervisor.handle({ op: "state" })).state!.adapters[0]!.evaluationReports ?? [];
  assert.equal(report?.support?.training, "unknown");
  assert.deepEqual(report?.outputEquivalence, { status: "missing", reason: "The worker did not compare greedy outputs." });
  await h.supervisor.dispose();
});

test("a crashed worker restarts from its checkpoint; repeated crashes stop it as failed", async () => {
  const once = await harness("crash-once", { crash: "once" });
  await once.supervisor.handle({ op: "usePython", path: once.python });
  const started = await once.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: once.dataset, name: "crashy", hyperparameters: quick() });
  const done = await waitForJob(once, started.jobId!, ["completed", "failed"]);
  assert.equal(done.state, "completed");
  assert.equal(done.attempt, 2, "one restart");
  await once.supervisor.dispose();

  const always = await harness("crash-always", { crash: "always" });
  await always.supervisor.handle({ op: "usePython", path: always.python });
  const loop = await always.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: always.dataset, name: "loop", hyperparameters: quick() });
  const failed = await waitForJob(always, loop.jobId!, ["failed"]);
  assert.match(failed.detail!, /several times/u);
  assert.equal(failed.attempt, 3, "three fast failures stop restarts");
  await always.supervisor.dispose();
});

test("stop ends a fine-tune; quitting interrupts one so it can be resumed", async () => {
  const h = await harness("stop", { stepMs: 50 });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const hp = { ...quick(), iterations: 400 };
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "stopped", hyperparameters: hp });
  await waitForJob(h, started.jobId!, ["running"]);
  await h.supervisor.handle({ op: "stop", jobId: started.jobId! });
  assert.equal((await waitForJob(h, started.jobId!, ["stopped"])).state, "stopped");

  const next = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "quit", hyperparameters: hp });
  await waitForJob(h, next.jobId!, ["running"]);
  await h.supervisor.dispose();
  const saved = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs.json"), "utf8")) as TrainingJob[];
  assert.equal(saved.find((job) => job.id === next.jobId)?.state, "interrupted");
});

test("quantize-only runs the engine's quantizer without Python", async () => {
  const engine = join(root, "fake-engine");
  await writeFile(engine, `#!/bin/sh\n[ "$1" = quantize ] || exit 3\nprintf 'GGUF-q' > "$5"\necho '{"object":"orvlet.quantize"}'\n`);
  await chmod(engine, 0o755);
  const gguf = join(root, "model-f16.gguf");
  await writeFile(gguf, "GGUF");
  const h = await harness("quantize", {}, {
    engine,
    models: [{ id: "orvlet/model-f16.gguf", name: "model-f16", source: "orvlet", format: "gguf", path: gguf, sizeBytes: 4, kind: "chat", readiness: "", quantization: "F16" }],
  });
  const result = await h.supervisor.handle({ op: "exportGguf", model: "orvlet/model-f16.gguf", name: "small", quantization: "Q4_K_M" });
  assert.equal(result.ok, true, result.error);
  const job = await waitForJob(h, result.jobId!, ["completed", "failed"]);
  assert.equal(job.state, "completed", job.detail);
  assert.equal(await readFile(join(h.dataRoot, "models", "small", "small-Q4_K_M.gguf"), "utf8"), "GGUF-q");
  assert.equal((await h.supervisor.handle({ op: "bogus" })).ok, false);
  await h.supervisor.dispose();
});

test("row 1561: exportGguf converts an unquantized Library safetensors model (no adapter) and refuses quantized folders", async () => {
  const converterFolder = join(root, "model-export-converter");
  await mkdir(converterFolder, { recursive: true });
  const converter = join(converterFolder, "convert_hf_to_gguf.py");
  await writeFile(converter, "# fake converter\n");
  const engine = join(root, "fake-engine-model-export");
  await writeFile(engine, `#!/bin/sh\n[ "$1" = quantize ] || exit 3\nprintf 'GGUF-q' > "$5"\necho '{"object":"orvlet.quantize"}'\n`);
  await chmod(engine, 0o755);
  const plain = join(root, "model-export-plain");
  const quantizedFolder = join(root, "model-export-quantized");
  for (const [folder, config] of [[plain, { model_type: "qwen3" }], [quantizedFolder, { model_type: "qwen3", quantization: { bits: 4 } }]] as const) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "config.json"), JSON.stringify(config));
    await writeFile(join(folder, "model.safetensors"), "w");
  }
  const entry = (id: string, path: string): OrvletEngineModel => ({ id, name: id, source: "orvlet", format: "safetensors", path, sizeBytes: 1, kind: "chat", readiness: "" });
  const h = await harness("model-export", { torch: "2.14.0" }, { engine, converter, models: [entry("orvlet/plain", plain), entry("orvlet/quantized", quantizedFolder)] });
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const f16 = await h.supervisor.handle({ op: "exportGguf", model: "orvlet/plain", name: "plain gguf", quantization: "F16" });
  assert.equal(f16.ok, true, f16.error);
  assert.equal((await waitForJob(h, f16.jobId!, ["completed", "failed"])).state, "completed");
  assert.match(await readFile(join(h.dataRoot, "models", "plain-gguf", "plain-gguf-F16.gguf"), "utf8"), /^GGUF f16 of /u);
  const q8 = await h.supervisor.handle({ op: "exportGguf", model: "orvlet/plain", name: "plain q8", quantization: "Q8_0" });
  assert.equal(q8.ok, true, q8.error);
  assert.equal((await waitForJob(h, q8.jobId!, ["completed", "failed"])).state, "completed");
  assert.equal(await readFile(join(h.dataRoot, "models", "plain-q8", "plain-q8-Q8_0.gguf"), "utf8"), "GGUF-q");
  const refused = await h.supervisor.handle({ op: "exportGguf", model: "orvlet/quantized", name: "no", quantization: "F16" });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /quantized/u);
  await h.supervisor.dispose();
});

test("low-bit exports (row 1327): GGUF Q3_K_M and Q2_K, and MLX quantize with Orvlet's record, all without Python", async () => {
  const engine = join(root, "fake-engine-lowbit");
  const log = join(root, "fake-engine-lowbit.log");
  // quantize: argument 7 is the type; quantize-mlx: argument 5 is the output folder.
  await writeFile(
    engine,
    `#!/bin/sh\necho "$@" >> "${log}"\nif [ "$1" = quantize ]; then printf 'GGUF-q' > "$5"; echo '{"object":"orvlet.quantize"}'; exit 0; fi\n` +
      `if [ "$1" = quantize-mlx ]; then mkdir -p "$5" && printf '{}' > "$5/config.json"; echo '{"object":"orvlet.quantize-mlx"}'; exit 0; fi\nexit 3\n`,
  );
  await chmod(engine, 0o755);
  const gguf = join(root, "lowbit-f16.gguf");
  await writeFile(gguf, "GGUF");
  const mlxFolder = join(root, "lowbit-mlx");
  await mkdir(mlxFolder, { recursive: true });
  const mlxFullPrecisionFolder = join(root, "lowbit-mlx-f16");
  await mkdir(mlxFullPrecisionFolder, { recursive: true });
  const h = await harness("lowbit", {}, {
    engine,
    models: [
      { id: "orvlet/lowbit-f16.gguf", name: "lowbit-f16", source: "orvlet", format: "gguf", path: gguf, sizeBytes: 4, kind: "chat", readiness: "", quantization: "F16" },
      {
        id: "mlx-community/Tiny-4bit", name: "Tiny-4bit", source: "huggingface", format: "mlx", path: mlxFolder, sizeBytes: 4, kind: "chat", readiness: "",
        license: { id: "apache-2.0", name: "Apache 2.0", category: "permissive", requiresAcceptance: false, summary: "" },
      },
      {
        id: "mlx-community/Tiny-f16", name: "Tiny-f16", source: "huggingface", format: "mlx", path: mlxFullPrecisionFolder, sizeBytes: 4, kind: "chat", readiness: "",
        license: { id: "apache-2.0", name: "Apache 2.0", category: "permissive", requiresAcceptance: false, summary: "" },
      },
    ],
  });
  for (const quantization of ["Q3_K_M", "Q2_K"] as const) {
    const result = await h.supervisor.handle({ op: "exportGguf", model: "orvlet/lowbit-f16.gguf", name: `small-${quantization}`, quantization });
    assert.equal(result.ok, true, result.error);
    assert.equal((await waitForJob(h, result.jobId!, ["completed", "failed"])).state, "completed");
  }
  const mlx = await h.supervisor.handle({ op: "quantizeMlx", model: "mlx-community/Tiny-4bit", name: "tiny 3bit", bits: 3, groupSize: 32 });
  assert.equal(mlx.ok, true, mlx.error);
  const job = await waitForJob(h, mlx.jobId!, ["completed", "failed"]);
  assert.equal(job.state, "completed", job.detail);
  assert.equal(job.bits, 3);
  const record = JSON.parse(await readFile(join(h.dataRoot, "models", "tiny-3bit", ".orvlet-model.json"), "utf8"));
  assert.deepEqual(record.derivedFrom, { baseModel: "mlx-community/Tiny-4bit", quantization: { bits: 3, groupSize: 32 } });
  assert.equal(record.license.id, "apache-2.0");
  const calls = (await readFile(log, "utf8")).trim().split("\n");
  assert.ok(calls.some((line) => line.includes("--type q3_k_m")) && calls.some((line) => line.includes("--type q2_k")));
  assert.ok(calls.some((line) => line.startsWith("quantize-mlx --input") && line.endsWith("--bits 3 --group-size 32")));
  const oq = await h.supervisor.handle({
    op: "quantizeMlx", model: "mlx-community/Tiny-f16", name: "tiny oq", bits: 3, groupSize: 64, method: "oq", oqLevel: "3.5",
  });
  assert.equal(oq.ok, true, oq.error);
  const oqJob = await waitForJob(h, oq.jobId!, ["completed", "failed"]);
  assert.equal(oqJob.state, "completed", oqJob.detail);
  const oqRecord = JSON.parse(await readFile(join(h.dataRoot, "models", "tiny-oq", ".orvlet-model.json"), "utf8"));
  assert.deepEqual(oqRecord.derivedFrom, { baseModel: "mlx-community/Tiny-f16", quantization: { method: "oQ", level: "3.5" } });
  assert.ok((await readFile(log, "utf8")).trim().split("\n").some((line) => line.startsWith("quantize-mlx --input") && line.endsWith("--oq-level 3.5")));
  const jang = await h.supervisor.handle({
    op: "quantizeMlx", model: "mlx-community/Tiny-f16", name: "tiny jang", bits: 4, groupSize: 64, method: "jang", jangProfile: "JANG_4M",
  });
  assert.equal(jang.ok, true, jang.error);
  assert.equal((await waitForJob(h, jang.jobId!, ["completed", "failed"])).state, "completed");
  const jangRecord = JSON.parse(await readFile(join(h.dataRoot, "models", "tiny-jang", ".orvlet-model.json"), "utf8"));
  assert.deepEqual(jangRecord.derivedFrom, { baseModel: "mlx-community/Tiny-f16", quantization: { method: "JANG", profile: "JANG_4M" } });
  assert.ok((await readFile(log, "utf8")).trim().split("\n").some((line) => line.startsWith("quantize-mlx --input") && line.endsWith("--jang-profile JANG_4M")));
  // Refused before a job starts: a GGUF for MLX quantize, 7 bits, an existing name.
  assert.equal((await h.supervisor.handle({ op: "quantizeMlx", model: "orvlet/lowbit-f16.gguf", name: "x", bits: 3 })).ok, false);
  assert.equal((await h.supervisor.handle({ op: "quantizeMlx", model: "mlx-community/Tiny-4bit", name: "y", bits: 7 })).ok, false);
  assert.equal((await h.supervisor.handle({ op: "quantizeMlx", model: "mlx-community/Tiny-4bit", name: "tiny 3bit", bits: 2 })).ok, false);
  assert.equal((await h.supervisor.handle({ op: "quantizeMlx", model: "mlx-community/Tiny-f16", name: "missing level", bits: 2, method: "oq" })).ok, false);
  assert.equal((await h.supervisor.handle({ op: "quantizeMlx", model: "mlx-community/Tiny-f16", name: "unexpected level", bits: 2, oqLevel: "2" })).ok, false);
  await h.supervisor.dispose();
});

test("recipe requantization (row 1712): Library and pinned Hub sources reach the engine's recipe mode with Orvlet's record", async () => {
  const engine = join(root, "fake-engine-recipe");
  const log = join(root, "fake-engine-recipe.log");
  // The output folder follows --output; a source named "fail" exits like a verifier refusal.
  await writeFile(
    engine,
    `#!/bin/sh\necho "$@" >> "${log}"\nout=""; prev=""; for a in "$@"; do if [ "$prev" = --output ]; then out="$a"; fi; prev="$a"; done\n` +
      `case "$*" in *fail*) echo '{"event":"error","code":"quantization_metadata_mismatch"}'; exit 1;; esac\n` +
      `mkdir -p "$out" && printf '{}' > "$out/config.json"; echo '{"object":"orvlet.quantize-mlx-recipe"}'; exit 0\n`,
  );
  await chmod(engine, 0o755);
  const recipe = join(root, "recipe-1712.json");
  await writeFile(recipe, JSON.stringify({ default: { bits: 4, group_size: 64 }, rules: [{ pattern: "lm_head", bits: 8, group_size: 64 }] }));
  const folder = join(root, "recipe-f16");
  await mkdir(folder, { recursive: true });
  const h = await harness("recipe", {}, {
    engine,
    models: [{
      id: "mlx-community/Tiny-f16", name: "Tiny-f16", source: "huggingface", format: "mlx", path: folder, sizeBytes: 4, kind: "chat", readiness: "",
      license: { id: "apache-2.0", name: "Apache 2.0", category: "permissive", requiresAcceptance: false, summary: "" },
    }],
  });
  const local = await h.supervisor.handle({ op: "quantizeMlxRecipe", model: "mlx-community/Tiny-f16", name: "tiny recipe", recipePath: recipe });
  assert.equal(local.ok, true, local.error);
  assert.equal((await waitForJob(h, local.jobId!, ["completed", "failed"])).state, "completed");
  const record = JSON.parse(await readFile(join(h.dataRoot, "models", "tiny-recipe", ".orvlet-model.json"), "utf8"));
  assert.equal(record.derivedFrom.baseModel, "mlx-community/Tiny-f16");
  assert.equal(record.derivedFrom.quantization.method, "recipe");
  assert.match(record.derivedFrom.quantization.recipeSha256, /^[0-9a-f]{64}$/u);
  assert.equal(record.license.id, "apache-2.0");
  const revision = "1cfa9a7208912126459214e8b04321603b3df60c";
  const hub = await h.supervisor.handle({
    op: "quantizeMlxRecipe", repository: "Qwen/Qwen3-4B", revision, name: "hub recipe", recipePath: recipe, freeDiskFloorGb: 0.5,
  });
  assert.equal(hub.ok, true, hub.error);
  assert.equal((await waitForJob(h, hub.jobId!, ["completed", "failed"])).state, "completed");
  const hubRecord = JSON.parse(await readFile(join(h.dataRoot, "models", "hub-recipe", ".orvlet-model.json"), "utf8"));
  assert.deepEqual([hubRecord.derivedFrom.repository, hubRecord.derivedFrom.revision], ["Qwen/Qwen3-4B", revision]);
  const calls = (await readFile(log, "utf8")).trim().split("\n");
  assert.ok(calls.some((line) => line.startsWith(`quantize-mlx --recipe ${recipe} --input ${folder} --output`)));
  assert.ok(calls.some((line) => line.includes(`--repository Qwen/Qwen3-4B --revision ${revision}`) && line.endsWith("--free-disk-floor-gb 0.5")));
  // A refused output (the engine's verifier) fails the job and writes no record.
  const failing = await h.supervisor.handle({ op: "quantizeMlxRecipe", model: "mlx-community/Tiny-f16", name: "fail recipe", recipePath: recipe });
  assert.equal(failing.ok, true, failing.error);
  assert.equal((await waitForJob(h, failing.jobId!, ["completed", "failed"])).state, "failed");
  await assert.rejects(readFile(join(h.dataRoot, "models", "fail-recipe", ".orvlet-model.json"), "utf8"));
  // Refused before a job starts: both sources, neither, a short revision, a missing recipe.
  assert.equal((await h.supervisor.handle({ op: "quantizeMlxRecipe", model: "mlx-community/Tiny-f16", repository: "Qwen/Qwen3-4B", revision, name: "a", recipePath: recipe })).ok, false);
  assert.equal((await h.supervisor.handle({ op: "quantizeMlxRecipe", name: "b", recipePath: recipe })).ok, false);
  assert.equal((await h.supervisor.handle({ op: "quantizeMlxRecipe", repository: "Qwen/Qwen3-4B", revision: "main", name: "c", recipePath: recipe })).ok, false);
  assert.equal((await h.supervisor.handle({ op: "quantizeMlxRecipe", model: "mlx-community/Tiny-f16", name: "d", recipePath: join(root, "missing.json") })).ok, false);
  await h.supervisor.dispose();
});

test("memory profiler (row 1108): requirement table, estimate on the job, memory now and GPU utilization", async () => {
  const { parseGpuUtilization } = await import("../packages/desktop/src/main/training/gpuUtilization.ts");
  const { trainingMemoryTable } = await import("../packages/shared/src/train-and-export/hyperparameters.ts");
  const { jobProgressText } = await import("../packages/ui/src/settings/model-library/trainShared.ts");
  assert.equal(parseGpuUtilization(`| "PerformanceStatistics" = {"Tiler Utilization %"=9,"Device Utilization %"=37,"Renderer Utilization %"=25}`), 37);
  assert.equal(parseGpuUtilization(`"Device Utilization %"=12 ... "Device Utilization %"=64`), 64, "the busiest GPU");
  assert.equal(parseGpuUtilization("no statistics"), undefined);
  assert.equal(parseGpuUtilization(`"Device Utilization %"=400`), undefined);

  const shape = trainingModelShape(qwenConfig, 335_000_000)!;
  const table = trainingMemoryTable(shape, presetHyperparameters("quick"), 16 * 1024 ** 3);
  assert.equal(table.length, 16, "4 sequence lengths × 2 batch sizes × checkpointing off and on");
  const at = (length: number, batch: number, checkpointing: boolean) =>
    table.find((cell) => cell.maxSequenceLength === length && cell.batchSize === batch && cell.gradientCheckpointing === checkpointing)!;
  assert.ok(at(4096, 4, false).requiredBytes! > at(512, 1, false).requiredBytes!);
  assert.ok(at(4096, 4, true).requiredBytes! < at(4096, 4, false).requiredBytes!);

  let samples = 0;
  const h = await harness("profiler", { stepMs: 60 }, { sampleGpu: async () => { samples += 1; return 42; } });
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const estimate = await h.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters: quick() });
  assert.equal(estimate.estimate?.table?.length, 16);
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "profiled", hyperparameters: quick() });
  assert.equal(started.ok, true, started.error);
  let seen: TrainingJob | undefined;
  for (let tries = 0; tries < 200 && !(seen?.gpuUtilization !== undefined && seen.activeMemoryBytes); tries += 1) {
    seen = (await h.supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === started.jobId);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(seen?.gpuUtilization, 42);
  assert.ok((seen?.activeMemoryBytes ?? 0) > 600_000_000);
  assert.equal(seen?.estimatedMemoryBytes, Math.round(estimate.estimate!.requiredBytes!));
  assert.match(jobProgressText(seen!), /memory .+ now · peak .+ \(estimated .+\) · GPU 42%/u);
  const done = await waitForJob(h, started.jobId!, ["completed"]);
  assert.equal(done.gpuUtilization, undefined, "no GPU figure once the job is not running");
  const saved = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs.json"), "utf8"));
  assert.ok(!JSON.stringify(saved).includes("gpuUtilization"), "the GPU sample is never saved");
  const before = samples;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(samples, before, "nothing is sampled without a running fine-tune");
  await h.supervisor.dispose();
});

test("memory profile (row 1108, v300 case): training and inference measured apart while both run, against estimates, with backend, phases and failures", async () => {
  const { foldInferenceSample, foldAvailableMemoryPercent, recordProfilerFailure, compareTrainingMemory } = await import("../packages/shared/src/train-and-export/memoryProfile.ts");
  const { inferenceSampleFromEngineStatus } = await import("../packages/desktop/src/main/training/inferenceMemory.ts");
  const { parseAvailableMemoryPercent } = await import("../packages/desktop/src/main/training/gpuUtilization.ts");
  const { jobMemoryProfileLines } = await import("../packages/ui/src/settings/model-library/trainShared.ts");
  const { orvletEngineStatusSchema } = await import("../packages/shared/src/orvlet-engine.ts");

  // Pure folds: inference is kept apart from training; the combined peak needs a loaded model.
  let profile = foldInferenceSample(undefined, { footprintBytes: 300, estimatedBytes: 0, pressureLevel: 0 }, { peakBytes: 1000, estimatedBytes: 2000 });
  assert.equal(profile.inference?.samples, 1);
  assert.equal(profile.inference?.overlapSamples, 0, "no model loaded: not an overlap");
  assert.equal(profile.combinedPeakBytes, undefined);
  profile = foldInferenceSample(profile, { model: "m", footprintBytes: 900, estimatedBytes: 800, mlxActiveBytes: 700, pressureLevel: 1 }, { peakBytes: 1000, estimatedBytes: 2000 });
  profile = foldInferenceSample(profile, { model: "m", footprintBytes: 850, estimatedBytes: 800, pressureLevel: 0 }, { peakBytes: 1200, estimatedBytes: 2000 });
  assert.deepEqual(
    { ...profile.inference },
    { samples: 3, overlapSamples: 2, model: "m", footprintBytes: 850, peakFootprintBytes: 900, estimatedBytes: 800, peakMlxActiveBytes: 700 },
  );
  assert.equal(profile.combinedPeakBytes, 2050, "training peak 1,200 + 850 inference at the same reading");
  assert.equal(profile.combinedEstimatedBytes, 2800);
  assert.equal(profile.pressure?.worstLevel, 1);
  profile = foldAvailableMemoryPercent(foldAvailableMemoryPercent(profile, 40), 22);
  assert.equal(profile.pressure?.lowestAvailablePercent, 22);
  profile = recordProfilerFailure(recordProfilerFailure(profile, "gpu", "ioreg failed", 5), "gpu", "ioreg failed again", 9);
  assert.deepEqual(profile.failures, [{ probe: "gpu", message: "ioreg failed again", at: 5, count: 2 }]);
  assert.deepEqual(
    compareTrainingMemory({ peakMemoryBytes: 1500, estimatedMemoryBytes: 3000, memoryProfile: profile }).map((row) => [row.label, row.measuredBytes, row.estimatedBytes, row.ratio]),
    [["Training", 1500, 3000, 0.5], ["Inference", 900, 800, 1.125], ["Both together", 2050, 2800, 2050 / 2800]],
  );
  assert.equal(parseAvailableMemoryPercent("37\n"), 37);
  assert.equal(parseAvailableMemoryPercent("137"), undefined);
  assert.equal(parseAvailableMemoryPercent("unknown oid"), undefined);

  // The engine's status becomes one inference reading; a missing footprint is a failure, not zero.
  const status = orvletEngineStatusSchema.parse({
    state: "ready",
    model: { id: "orvlet/qwen", name: "qwen", format: "mlx", contextTokens: 4096, weightsBytes: 1, loadedAt: 1, loadSeconds: 1, supportsTools: true },
    memory: { budgetBytes: 1, availableBytes: 1, reservedBytes: 500, reservedHostBytes: 20, mlxActiveBytes: 400, mlxCacheBytes: 0, mlxPeakBytes: 450, physicalBytes: 1, processFootprintBytes: 610 },
    conditions: { memoryPressure: 1, thermalState: 0, lowPowerMode: false },
    requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
  });
  assert.deepEqual(inferenceSampleFromEngineStatus(status), { ok: true, value: { model: "orvlet/qwen", footprintBytes: 610, estimatedBytes: 520, mlxActiveBytes: 400, pressureLevel: 1 } });
  assert.deepEqual(inferenceSampleFromEngineStatus({ ...status, memory: { ...status.memory, processFootprintBytes: null } }), { ok: false, reason: "The Orvlet Engine reported no process footprint." });
  assert.equal(inferenceSampleFromEngineStatus(undefined).ok, false);

  // The supervisor: a real fine-tune process (fake worker) while an inference runtime reports memory.
  let inferenceReads = 0;
  const h = await harness("memory-profile", { stepMs: 60 }, {
    sampleGpu: async () => ({ error: "ioreg failed: timed out after 2 s" }),
    sampleInferenceMemory: async () => {
      inferenceReads += 1;
      if (inferenceReads === 2) return { ok: false, reason: "The Orvlet Engine returned no status." };
      if (inferenceReads === 3) throw new Error("monitor request timed out");
      return { ok: true, value: { model: "orvlet/chat", footprintBytes: 1_500_000_000 + inferenceReads, estimatedBytes: 1_200_000_000, mlxActiveBytes: 1_100_000_000, pressureLevel: 0 } };
    },
    sampleAvailableMemory: async () => 37,
  });
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const estimate = await h.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters: quick() });
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "together", hyperparameters: quick() });
  assert.equal(started.ok, true, started.error);
  const done = await waitForJob(h, started.jobId!, ["completed"]);
  const memory = done.memoryProfile!;
  assert.deepEqual(memory.backend, { device: "Device(gpu, 0)", metal: true, deviceName: "Fake GPU", mlx: "0.32.2", mlxLm: "0.31.3" });
  assert.deepEqual(memory.phases, { imports: 0.4, load: 1.25, dataset: 0.05, train: 0.4, save: 0.01 });
  assert.ok((memory.inference?.overlapSamples ?? 0) >= 1, "inference was measured while the fine-tune ran");
  assert.equal(memory.inference?.model, "orvlet/chat");
  assert.ok((memory.inference?.peakFootprintBytes ?? 0) > 1_500_000_000);
  assert.equal(memory.inference?.estimatedBytes, 1_200_000_000);
  assert.ok((memory.combinedPeakBytes ?? 0) > 2_100_000_000, "training peak + inference footprint at one reading");
  assert.equal(memory.combinedEstimatedBytes, Math.round(estimate.estimate!.requiredBytes!) + 1_200_000_000);
  assert.equal(memory.pressure?.lowestAvailablePercent, 37);
  assert.equal(memory.pressure?.worstLevel, 0);
  const failures = new Map(memory.failures?.map((failure) => [failure.probe, failure]));
  assert.equal(failures.get("gpu")?.message, "ioreg failed: timed out after 2 s");
  assert.match(failures.get("inference")?.message ?? "", /monitor request timed out|returned no status/u);
  assert.equal(failures.has("pressure"), false);
  assert.equal(done.gpuUtilization, undefined);
  await h.supervisor.dispose();
  const saved = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs.json"), "utf8")) as TrainingJob[];
  const kept = saved.find((job) => job.id === started.jobId)!;
  assert.deepEqual(kept.memoryProfile?.backend, memory.backend, "the profile is saved with the job");
  assert.deepEqual(kept.memoryProfile?.phases, memory.phases);
  assert.ok(kept.memoryProfile?.failures?.some((failure) => failure.probe === "gpu"));
  const lines = jobMemoryProfileLines(kept);
  assert.ok(lines.includes("Backend: Device(gpu, 0) (Metal) · Fake GPU · MLX 0.32.2 · mlx-lm 0.31.3"), lines.join("\n"));
  assert.ok(lines.includes("Phases: imports 0.4 s · model load 1.3 s · dataset 0.1 s · train 0.4 s · save 0.0 s"), lines.join("\n"));
  assert.ok(lines.some((line) => /^Training memory: peak .+ measured vs .+ estimated \(\d+%\)$/u.test(line)), lines.join("\n"));
  assert.ok(lines.some((line) => /^Inference memory: peak .+ measured vs .+ reserved by the engine \(\d+%\) · Orvlet Engine with orvlet\/chat, \d+ readings? during the fine-tune$/u.test(line)), lines.join("\n"));
  assert.ok(lines.some((line) => /^Training and inference together: peak .+ measured vs .+ estimated/u.test(line)), lines.join("\n"));
  assert.ok(lines.includes("Memory pressure: worst normal · lowest 37% available"), lines.join("\n"));
  assert.ok(lines.some((line) => /^Profiler failure \(GPU utilization, \d+ times\): ioreg failed: timed out after 2 s$/u.test(line)), lines.join("\n"));

  // A worker that cannot read its backend keeps the reason instead of a guess.
  const failing = await harness("memory-profile-backend", { stepMs: 20, backendError: "AttributeError: module 'mlx.core' has no attribute 'metal'" });
  assert.equal((await failing.supervisor.handle({ op: "usePython", path: failing.python })).ok, true);
  const second = await failing.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: failing.dataset, name: "no-backend", hyperparameters: quick() });
  const failed = await waitForJob(failing, second.jobId!, ["completed"]);
  assert.equal(failed.memoryProfile?.backend, undefined);
  assert.equal(failed.memoryProfile?.failures?.find((failure) => failure.probe === "backend")?.message, "AttributeError: module 'mlx.core' has no attribute 'metal'");
  await failing.supervisor.dispose();
});

test("memory profile (row 1108): training and inference together is a combined peak, never below either peak; older sampled totals show no peak ratio", async () => {
  const { foldInferenceSample, compareTrainingMemory, trainingMemoryProfileSchema } = await import("../packages/shared/src/train-and-export/memoryProfile.ts");
  const { trainingJobSchema } = await import("../packages/shared/src/train-and-export/jobs.ts");
  const { jobMemoryProfileLines } = await import("../packages/ui/src/settings/model-library/trainShared.ts");
  const together = (rows: ReturnType<typeof compareTrainingMemory>) => rows.find((row) => row.label === "Both together");

  // The real-app numbers of the verification: training peak 1.14 GB, active 354 MB, Engine footprint 435 MB.
  const trainingPeak = 1_144_873_728;
  let profile = foldInferenceSample(undefined, { model: "m", footprintBytes: 435_000_000, estimatedBytes: 2_060_000_000 }, { peakBytes: trainingPeak, estimatedBytes: 2_362_000_000 });
  assert.equal(profile.combinedPeakBytes, trainingPeak + 435_000_000, "the training peak plus the engine footprint at that reading");
  assert.equal(profile.combinedBasis, "trainingPeakPlusFootprint");
  assert.equal(profile.combinedEstimatedBytes, 2_362_000_000 + 2_060_000_000);

  // Property: whatever the readings, the combined figure is never below the training peak or the engine's peak.
  let seed = 1108;
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  for (let run = 0; run < 200; run += 1) {
    let memory: ReturnType<typeof foldInferenceSample> | undefined;
    let peak = 0;
    for (let reading = 0; reading < 1 + Math.floor(random() * 12); reading += 1) {
      peak = Math.max(peak, Math.round(random() * 4e9));
      const loaded = random() < 0.7;
      memory = foldInferenceSample(memory, { ...(loaded ? { model: "m" } : {}), footprintBytes: Math.round(random() * 3e9), estimatedBytes: 1e9 }, { peakBytes: peak, estimatedBytes: 2e9 });
    }
    // The training peak may still rise after the last reading (the completion event reports it).
    const finalPeak = random() < 0.3 ? peak + Math.round(random() * 1e9) : peak;
    const row = together(compareTrainingMemory({ peakMemoryBytes: finalPeak, estimatedMemoryBytes: 2e9, memoryProfile: memory }));
    if (!memory?.inference?.overlapSamples) {
      assert.equal(row, undefined, "no reading with a model loaded: no combined figure");
      continue;
    }
    assert.ok(row?.measuredBytes !== undefined && row.ratio !== undefined, "a combined peak compared with the combined estimate");
    assert.ok(row.measuredBytes >= finalPeak, `combined ${row.measuredBytes} below the training peak ${finalPeak}`);
    assert.ok(row.measuredBytes >= memory.inference.peakFootprintBytes!, `combined ${row.measuredBytes} below the engine peak ${memory.inference.peakFootprintBytes}`);
  }

  // A job saved before the combined peak existed: its figure is a sampled sum of active memory, not a peak.
  const stored = trainingJobSchema.parse({
    id: "old-job",
    kind: "train",
    name: "old",
    state: "completed",
    createdAt: 1,
    updatedAt: 2,
    attempt: 1,
    peakMemoryBytes: trainingPeak,
    estimatedMemoryBytes: 2_362_000_000,
    memoryProfile: {
      inference: { samples: 8, overlapSamples: 8, model: "m", footprintBytes: 400_000_000, peakFootprintBytes: 415_000_000, estimatedBytes: 2_060_000_000 },
      combinedPeakBytes: 789_301_560,
      combinedEstimatedBytes: 4_422_968_240,
    },
  });
  const old = together(compareTrainingMemory(stored));
  assert.equal(old?.sampled, true);
  assert.equal(old?.ratio, undefined, "no ratio against a peak estimate");
  assert.equal(old?.estimatedBytes, undefined);
  const lines = jobMemoryProfileLines(stored);
  const line = lines.find((entry) => entry.startsWith("Training and inference together:"));
  assert.ok(line, lines.join("\n"));
  assert.doesNotMatch(line, /: peak|peak \d|%|estimated/u, "an older sampled total is not shown as a peak or compared with the estimate");
  assert.match(line, /^Training and inference together: highest sampled total 753 MB \(training active memory plus engine footprint at the same 5 s reading; not a peak\)$/u);

  // A new job's line is a peak with its ratio, and it is never below the training peak line.
  const fresh = trainingJobSchema.parse({ ...stored, id: "new-job", memoryProfile: profile });
  const freshLine = jobMemoryProfileLines(fresh).find((entry) => entry.startsWith("Training and inference together:"));
  assert.match(freshLine ?? "", /^Training and inference together: peak 1\.5 GB measured vs 4\.1 GB estimated \(36%\)/u);

  // A job resumed by this build replaces the older sampled total instead of mixing the two.
  const resumed = foldInferenceSample(trainingMemoryProfileSchema.parse(stored.memoryProfile), { model: "m", footprintBytes: 100, estimatedBytes: 50 }, { peakBytes: 200, estimatedBytes: 300 });
  assert.equal(resumed.combinedBasis, "trainingPeakPlusFootprint");
  assert.equal(resumed.combinedPeakBytes, 300);
  assert.equal(resumed.combinedEstimatedBytes, 350);
});

// ── The adapter as an engine load setting (TypeScript side) ──

test("the adapter crosses the Host request, load options, presets and engine options", async () => {
  const { hostOrvletEngineRequestSchema, orvletEngineOptionsSchema, orvletEngineStatusSchema } = await import("../packages/shared/src/orvlet-engine.ts");
  const { orvletEngineLoadOptionsSchema, orvletEnginePresetSchema } = await import("../packages/shared/src/orvlet-engine-runtime.ts");
  const { buildOrvletEngineOptions } = await import("../packages/desktop/src/main/orvletEngine.ts");
  const { describePreset, formToPreset, presetToForm, loadedModelDetails } = await import("../packages/ui/src/settings/local-models/engineRuntimeShared.ts");
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId: "5b0e2f8e-7d6a-4c35-9d7b-2a6f0f4f8a11", operation: "load", model: "m", adapter: "codeword-a1b2c3" }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId: "5b0e2f8e-7d6a-4c35-9d7b-2a6f0f4f8a11", operation: "load", model: "m", adapter: "../x" }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ adapter: "codeword-a1b2c3" }).success, true);
  const preset = orvletEnginePresetSchema.parse({ model: "mlx-community/Qwen3-0.6B-4bit", alias: "codeword", adapter: "codeword-a1b2c3" });
  assert.match(describePreset(preset), /adapter codeword-a1b2c3/u);
  assert.deepEqual(formToPreset(presetToForm(preset)), { preset });
  const options = buildOrvletEngineOptions({}, "/data", "/home");
  assert.equal(options.adaptersDirectory, "/data/adapters");
  assert.equal(orvletEngineOptionsSchema.safeParse(options).success, true);
  const status = orvletEngineStatusSchema.parse({
    state: "ready",
    model: { id: "m", name: "m", format: "mlx", contextTokens: 4096, weightsBytes: 1, loadedAt: 1, loadSeconds: 1, supportsTools: true, adapter: "codeword-a1b2c3" },
    memory: { budgetBytes: 1, availableBytes: 1, reservedBytes: 0, mlxActiveBytes: 0, mlxCacheBytes: 0, mlxPeakBytes: 0, physicalBytes: 1 },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
  });
  assert.ok(loadedModelDetails(status.model!).includes("adapter codeword-a1b2c3"));
});

test("quitting while a fine-tune is still preparing never starts its worker afterwards", async () => {
  const dir = join(root, "quit-while-preparing");
  const store = new TrainingJobStore(join(dir, "jobs.json"));
  await store.load();
  store.put({ ...baseJob, adapterId: baseJob.id, hyperparameters: quick(), iterations: 8 });
  let releasePython: (path: string) => void = () => {};
  const python = new Promise<string>((resolve) => (releasePython = resolve));
  let signalPythonLookupStarted: () => void = () => {};
  const pythonLookupStarted = new Promise<void>((resolve) => (signalPythonLookupStarted = resolve));
  let started = 0;
  const runner = new TrainingRunner({
    store,
    startProcess: () => {
      started += 1;
      throw new Error("no worker may start after quit");
    },
    env: process.env,
    workerScript: join(dir, "worker.py"),
    now: Date.now,
    logger: { info: () => {}, warn: () => {} },
    jobDirectory: (id) => join(dir, "jobs", id),
    adapterDirectory: (id) => join(dir, "adapters", id),
    python: () => {
      signalPythonLookupStarted();
      return python;
    },
    onTrainingCompleted: async () => {},
  });
  await mkdir(join(dir, "jobs", baseJob.id), { recursive: true });
  const running = runner.runTraining(baseJob.id, { modelPath: join(dir, "model") });
  await pythonLookupStarted;
  await runner.dispose();
  releasePython("/fake/python3");
  await running;
  assert.equal(started, 0);
  assert.equal(store.get(baseJob.id)?.state, "interrupted");
});


test("preference data and DPO/GRPO settings are validated without changing legacy SFT", () => {
  const pair = { prompt: "Name a fruit", chosen: "Apple", rejected: "Hammer" };
  assert.equal(validateTrainingDataset(JSON.stringify(pair)).format, "preference");
  assert.equal(validateTrainingDataset(JSON.stringify({ ...pair, rejected: pair.chosen })).ok, false);
  assert.equal(validateTrainingDataset(JSON.stringify({ ...pair, chosen: "" })).ok, false);
  const hp = presetHyperparameters("quick");
  const legacy = Object.fromEntries(Object.entries(hp).filter(([key]) => !["method", "dpoBeta", "grpoGroupSize", "grpoTemperature", "grpoClipEpsilon", "grpoKlCoefficient", "grpoEpochs"].includes(key)));
  assert.equal(trainingHyperparametersSchema.parse(legacy).method, "sft");
  assert.equal(trainingHyperparametersSchema.safeParse({ ...hp, method: "dpo", dpoBeta: 0 }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...hp, method: "grpo", grpoTemperature: 2.1 }).success, false);
  const form = { ...presetForm("quick"), method: "dpo", dpoBeta: "0.2" };
  const parsed = parseHyperparameters(form);
  assert.ok("value" in parsed);
  assert.equal(parsed.value.method, "dpo");
  assert.equal(parsed.value.dpoBeta, 0.2);
  const grpo = parseHyperparameters({ ...presetForm("quick"), method: "grpo", grpoGroupSize: "6", grpoEpochs: "3" });
  assert.ok("value" in grpo);
  assert.equal(grpo.value.method, "grpo");
  assert.equal(grpo.value.grpoGroupSize, 6);
  assert.equal(grpo.value.grpoEpochs, 3);
});


test("Main admits DPO preference data and records its method, and refuses mismatched datasets", async () => {
  const h = await harness("dpo");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const hp = { ...quick(), method: "dpo" as const, dpoBeta: 0.2 };
  const wrong = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "wrong", hyperparameters: hp });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error!, /Preference datasets require DPO/u);
  await writeFile(h.dataset, Array.from({ length: 20 }, (_, i) => JSON.stringify({ prompt: `Question ${i}`, chosen: "yes", rejected: "no" })).join("\n") + "\n");
  const wrongSft = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "wrong", hyperparameters: quick() });
  assert.equal(wrongSft.ok, false);
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "preference", hyperparameters: hp });
  assert.equal(started.ok, true, started.error);
  await waitForJob(h, started.jobId!, ["completed"]);
  const state = (await h.supervisor.handle({ op: "state" })).state!;
  const adapter = state.adapters.find((view) => view.record.id === started.jobId)!;
  assert.equal(adapter.record.hyperparameters.method, "dpo");
  assert.equal(adapter.record.hyperparameters.dpoBeta, 0.2);
  await h.supervisor.dispose();
});

test("Main admits GRPO only for completion data before allocating a job", async () => {
  const h = await harness("grpo", { stepMs: 5 });
  try {
    await h.supervisor.handle({ op: "usePython", path: h.python });
    const hyperparameters = { ...quick(), method: "grpo" as const };
    const rejected = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "wrong GRPO data", hyperparameters });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error!, /completion data/u);
    assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.length, 0);
    await writeFile(h.dataset, Array.from({ length: 20 }, (_, i) => JSON.stringify({ prompt: `Question ${i}`, completion: `Answer ${i}` })).join("\n") + "\n");
    const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "completion GRPO", hyperparameters });
    assert.equal(started.ok, true, started.error);
    await waitForJob(h, started.jobId!, ["completed"]);
    const job = (await h.supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === started.jobId)!;
    assert.equal(job.hyperparameters?.method, "grpo");
  } finally { await h.supervisor.dispose(); }
});

test("row 1431: Main admits decision training only with prepared data, provenance and a known base license", async () => {
  const licensedModel: OrvletEngineModel = {
    id: "orvlet/base", name: "base", source: "orvlet", format: "mlx", path: join(root, "decision", "base-model"), sizeBytes: 1000, kind: "chat", readiness: "", quantization: "4bit",
    license: { id: "apache-2.0", name: "Apache 2.0", category: "permissive", requiresAcceptance: false, summary: "Permissive" },
  };
  const h = await harness("decision", {}, { models: [licensedModel] });
  try {
    await h.supervisor.handle({ op: "usePython", path: h.python });
    const paths = [join(h.dataRoot, "decision-train.json"), join(h.dataRoot, "decision-valid.json"), join(h.dataRoot, "decision-test.json")];
    for (const [split, path] of paths.entries()) await writeFile(path, JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ instruction: `Decision ${split} input ${i}`, answer: "A" }))));
    const reviewed = await h.supervisor.handle({ op: "reviewDatasetAssembly", plan: {
      sources: paths.map((path, i) => ({ path, split: ["train", "valid", "test"][i], mapping: { format: "completions", prompt: "instruction", completion: "answer" } })),
      mode: "assigned", seed: 7, validPercent: 10, testPercent: 10, createMissingHoldouts: false, excludedRows: [],
    } });
    assert.equal(reviewed.assemblyReview?.ok, true, reviewed.error);
    const prepared = await h.supervisor.handle({ op: "prepareDatasetAssembly", reviewId: reviewed.assemblyReview!.id });
    assert.ok(prepared.preparedDataset, prepared.error);
    const hp = { ...quick(), method: "decision" as const, decisionBrierCoefficient: 0.5 };
    const provenance = { rightsBasis: "owned" as const, labelSource: "Fixture cases", labelOwner: "Orvlet contributors", labelMethod: "Human-authored", rightsConfirmed: true as const, noJevOutputs: true as const };
    const unprovenanced = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", preparedDatasetId: prepared.preparedDataset!.id, name: "unprovenanced", hyperparameters: hp });
    assert.equal(unprovenanced.ok, false, "decision training without recorded provenance is refused before a job exists");
    const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", preparedDatasetId: prepared.preparedDataset!.id, name: "decision adapter", hyperparameters: hp, decisionProvenance: provenance });
    assert.equal(started.ok, true, started.error);
    await waitForJob(h, started.jobId!, ["completed"]);
    const adapter = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((view) => view.record.id === started.jobId)!;
    assert.equal(adapter.record.hyperparameters.method, "decision");
    assert.equal(adapter.record.decision?.objective, "orvlet-candidate-logloss-brier-v1");
    assert.equal(adapter.record.decision?.preparedManifestSHA256, prepared.preparedDataset!.manifestSHA256);
    const manifest = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs", started.jobId!, "data", "dataset-manifest.json"), "utf8"));
    assert.equal(adapter.record.decision?.protectedTestSHA256, manifest.splits.test.sha256);
    assert.equal(adapter.record.decision?.provenance.labelOwner, "Orvlet contributors");
    assert.equal(adapter.record.decision?.baseModelLicense.id, "apache-2.0");
  } finally { await h.supervisor.dispose(); }

  const unlicensed = await harness("decision-unlicensed");
  try {
    await unlicensed.supervisor.handle({ op: "usePython", path: unlicensed.python });
    const paths = [join(unlicensed.dataRoot, "decision-train.json"), join(unlicensed.dataRoot, "decision-valid.json"), join(unlicensed.dataRoot, "decision-test.json")];
    for (const [split, path] of paths.entries()) await writeFile(path, JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ instruction: `Decision ${split} input ${i}`, answer: "A" }))));
    const reviewed = await unlicensed.supervisor.handle({ op: "reviewDatasetAssembly", plan: {
      sources: paths.map((path, i) => ({ path, split: ["train", "valid", "test"][i], mapping: { format: "completions", prompt: "instruction", completion: "answer" } })),
      mode: "assigned", seed: 7, validPercent: 10, testPercent: 10, createMissingHoldouts: false, excludedRows: [],
    } });
    const prepared = await unlicensed.supervisor.handle({ op: "prepareDatasetAssembly", reviewId: reviewed.assemblyReview!.id });
    const refused = await unlicensed.supervisor.handle({
      op: "startTraining", model: "orvlet/base", preparedDatasetId: prepared.preparedDataset!.id, name: "decision adapter",
      hyperparameters: { ...quick(), method: "decision" as const },
      decisionProvenance: { rightsBasis: "owned" as const, labelSource: "Fixture cases", labelOwner: "Orvlet contributors", labelMethod: "Human-authored", rightsConfirmed: true as const, noJevOutputs: true as const },
    });
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /no known license record/u);
    assert.equal((await unlicensed.supervisor.handle({ op: "state" })).state!.jobs.length, 0);
  } finally { await unlicensed.supervisor.dispose(); }
});

test("power policy checkpoints and resumes only training jobs it owns", async () => {
  const h = await harness("power", { stepMs: 30 });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  h.supervisor.applyPowerPolicy({ backgroundPaused: true, reasons: ["quiet"] });
  const blocked = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "power", hyperparameters: quick() });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error!, /power policy/u);
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [] });
  const start = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "power", hyperparameters: { ...quick(), iterations: 30 } });
  assert.equal(start.ok, true, start.error);
  await waitForJob(h, start.jobId!, ["running"]);
  h.supervisor.applyPowerPolicy({ backgroundPaused: true, reasons: ["quiet"] });
  const paused = await waitForJob(h, start.jobId!, ["paused"]);
  assert.match(paused.detail!, /Paused for power/u);
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [] });
  await waitForJob(h, start.jobId!, ["completed"]);
  const second = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "manual", hyperparameters: { ...quick(), iterations: 30 } });
  await waitForJob(h, second.jobId!, ["running"]);
  h.supervisor.applyPowerPolicy({ backgroundPaused: true, reasons: ["battery"] });
  await waitForJob(h, second.jobId!, ["paused"]);
  // An explicit user Pause takes ownership even if power has already paused this job.
  await h.supervisor.handle({ op: "pause", jobId: second.jobId! });
  h.supervisor.applyPowerPolicy({ backgroundPaused: false, reasons: [] });
  await new Promise((resolve) => setTimeout(resolve, 700));
  const state = (await h.supervisor.handle({ op: "state" })).state!;
  assert.equal(state.jobs.find((job) => job.id === second.jobId)?.state, "paused");
  await h.supervisor.dispose();
});

test("saving Performance with a stopped engine releases stale Quiet pauses without resuming user pauses", async () => {
  const h = await harness("stopped-power", { stepMs: 30 });
  try {
    await h.supervisor.handle({ op: "usePython", path: h.python });
    const start = () => h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "stopped power", hyperparameters: { ...quick(), iterations: 30 } });
    const first = await start();
    assert.equal(first.ok, true, first.error);
    await waitForJob(h, first.jobId!, ["running"]);
    h.supervisor.applyPowerPolicy({ backgroundPaused: true, reasons: ["quiet"] });
    await waitForJob(h, first.jobId!, ["paused"]);
    h.supervisor.applySavedPowerMode("performance", true);
    h.supervisor.applySavedPowerMode("balanced", false);
    await new Promise((resolve) => setTimeout(resolve, 600));
    let state = (await h.supervisor.handle({ op: "state" })).state!;
    assert.equal(state.jobs.find((job) => job.id === first.jobId)?.state, "paused", "active native policy stays authoritative; Balanced does not invent current conditions");
    h.supervisor.applySavedPowerMode("performance", false);
    await waitForJob(h, first.jobId!, ["completed"]);
    const second = await start();
    assert.equal(second.ok, true, second.error);
    await waitForJob(h, second.jobId!, ["running"]);
    h.supervisor.applyPowerPolicy({ backgroundPaused: true, reasons: ["quiet"] });
    await waitForJob(h, second.jobId!, ["paused"]);
    await h.supervisor.handle({ op: "pause", jobId: second.jobId! });
    h.supervisor.applySavedPowerMode("performance", false);
    await new Promise((resolve) => setTimeout(resolve, 600));
    state = (await h.supervisor.handle({ op: "state" })).state!;
    const manual = state.jobs.find((job) => job.id === second.jobId)!;
    assert.equal(manual.state, "paused");
    assert.doesNotMatch(manual.detail ?? "", /Paused for power/u);
  } finally { await h.supervisor.dispose(); }
});

test("prepared multi-source datasets reach real supervisor jobs without reshuffling or holdout leakage", async () => {
  const h = await harness("prepared-handoff");
  try {
    await h.supervisor.handle({ op: "usePython", path: h.python });
    const paths = [join(h.dataRoot, "source-train.json"), join(h.dataRoot, "source-valid.json"), join(h.dataRoot, "source-test.json")];
    for (const [split, path] of paths.entries()) await writeFile(path, JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ instruction: `Split ${split} input ${i}`, answer: `Answer ${i}` }))));
    const reviewed = await h.supervisor.handle({ op: "reviewDatasetAssembly", plan: {
      sources: paths.map((path, i) => ({ path, split: ["train", "valid", "test"][i], mapping: { format: "completions", prompt: "instruction", completion: "answer" } })),
      mode: "assigned", seed: 42, validPercent: 10, testPercent: 10, createMissingHoldouts: false, excludedRows: [],
    } });
    assert.equal(reviewed.assemblyReview?.ok, true, reviewed.error);
    const prepared = await h.supervisor.handle({ op: "prepareDatasetAssembly", reviewId: reviewed.assemblyReview!.id });
    assert.ok(prepared.preparedDataset, prepared.error);
    const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", preparedDatasetId: prepared.preparedDataset!.id, name: "prepared snapshot", hyperparameters: quick() });
    assert.equal(started.ok, true, started.error);
    const id = started.jobId!;
    await waitForJob(h, id, ["completed"]);
    const data = join(h.dataRoot, "training", "jobs", id, "data");
    const manifest = JSON.parse(await readFile(join(data, "dataset-manifest.json"), "utf8"));
    assert.equal(manifest.manifestSHA256, prepared.preparedDataset!.manifestSHA256);
    for (const [i, split] of ["train", "valid", "test"].entries()) {
      const content = await readFile(join(data, `${split}.jsonl`), "utf8");
      assert.equal(content.trim().split("\n").length, 8);
      assert.match(content, new RegExp(`Split ${i} input`));
      assert.equal(content, await readFile(join(h.dataRoot, "training", "prepared", prepared.preparedDataset!.id, `${split}.jsonl`), "utf8"));
    }
    const job = (await h.supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id)!;
    assert.equal(job.datasetSHA256, manifest.manifestSHA256);
    const grpo = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", preparedDatasetId: prepared.preparedDataset!.id, name: "prepared GRPO", hyperparameters: { ...quick(), method: "grpo" as const } });
    assert.equal(grpo.ok, true, grpo.error);
    await waitForJob(h, grpo.jobId!, ["completed"]);
    const mismatch = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", preparedDatasetId: prepared.preparedDataset!.id, name: "wrong method", hyperparameters: { ...quick(), method: "dpo" } });
    assert.match(mismatch.error!, /Preference/u);
    await writeFile(join(h.dataRoot, "training", "prepared", prepared.preparedDataset!.id, "train.jsonl"), "tampered");
    const corrupted = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", preparedDatasetId: prepared.preparedDataset!.id, name: "corrupt", hyperparameters: quick() });
    assert.match(corrupted.error!, /changed or is invalid/u);
    assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.length, 2);
  } finally { await h.supervisor.dispose(); }
});

test("row 1556: resume events and exact checkpoints are validated, recorded and labelled truthfully", async () => {
  const checkpoint = trainingWorkerEventSchema.safeParse({ event: "checkpoint", iteration: 4, file: "0000004_adapters.safetensors", exactState: true });
  assert.equal(checkpoint.success, true);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "checkpoint", iteration: 4, file: "0000004_trainstate.json" }).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "resume", mode: "exact", iteration: 4, reasons: [], detail: "ok" }).success, true);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "resume", mode: "fabricated", iteration: 4, reasons: [], detail: "x" }).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "resume", mode: "exact", iteration: 4, reasons: ["has space"], detail: "x" }).success, false);

  let job = reduceTrainingJob(baseJob, { type: "started", attempt: 1 }, 2);
  assert.equal(trainingResumeLabel(job), undefined, "a job that never resumed shows no label");
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: { event: "checkpoint", iteration: 4, file: "0000004_adapters.safetensors", exactState: true } }, 3);
  assert.equal(job.lastCheckpoint, 4);
  assert.equal(job.lastCheckpointExact, true);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: { event: "checkpoint", iteration: 8, file: "0000008_adapters.safetensors" } }, 4);
  assert.equal(job.lastCheckpointExact, false, "an adapter-only checkpoint is never reported as exact");

  const exact = reduceTrainingJob(job, { type: "event", attempt: 1, event: { event: "resume", mode: "exact", iteration: 8, reasons: [], detail: "restored" } }, 5);
  assert.deepEqual(trainingResumeLabel(exact), {
    mode: "exact",
    text: "Exact resume from iteration 8: optimizer, scheduler, random stream and data position restored.",
  });
  const restart = reduceTrainingJob(job, {
    type: "event",
    attempt: 1,
    event: { event: "resume", mode: "optimizerRestart", iteration: 8, reasons: ["noTrainingState"], detail: "adapter-only" },
  }, 5);
  const label = trainingResumeLabel(restart)!;
  assert.equal(label.mode, "optimizerRestart");
  assert.match(label.text, /fresh optimizer \(not an exact resume\).*adapter only/u);

  const directory = await mkdtemp(join(tmpdir(), "orvlet-checkpoints-"));
  try {
    for (const name of [
      "0000004_adapters.safetensors",
      "0000004_trainstate.json",
      "0000004_trainstate.safetensors",
      "adapters.safetensors",
      "adapter_config.json",
      "0000008_notes.txt",
    ]) {
      await writeFile(join(directory, name), "x");
    }
    await removeCheckpoints(directory);
    assert.deepEqual((await readdir(directory)).sort(), ["0000008_notes.txt", "adapter_config.json", "adapters.safetensors"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Real worker, real MLX (row 1556). Needs an interpreter with MLX, mlx-lm, tokenizers and numpy. The
// interpreter is ORVLET_TRAIN_TEST_PYTHON, else the first known MLX environment on this Mac. When none
// exists the test is skipped with that exact reason, and ORVLET_TRAIN_REQUIRE_REAL=1 turns the skip into a
// failure so a missing environment can never pass silently.
const realTrainingPython = (() => {
  const candidates = [process.env.ORVLET_TRAIN_TEST_PYTHON, `${process.env.HOME}/git/mlx-lm/.venv-1623/bin/python`].filter(
    (value): value is string => Boolean(value),
  );
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["-c", "import mlx.core, mlx_lm, tokenizers, numpy"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return undefined;
})();

test("row 1556: a real MLX interpreter is available when the real-MLX tests are required", () => {
  if (process.env.ORVLET_TRAIN_REQUIRE_REAL === "1") {
    assert.ok(realTrainingPython, "ORVLET_TRAIN_REQUIRE_REAL=1 but no interpreter with MLX, mlx-lm, tokenizers and numpy was found");
  }
});

test("row 1556: the supervisor's runner pauses a real MLX fine-tune and resumes it exactly", {
  skip: realTrainingPython ? false : "no interpreter with MLX and mlx-lm found; set ORVLET_TRAIN_TEST_PYTHON (or ORVLET_TRAIN_REQUIRE_REAL=1 to fail instead)",
}, async () => {
  const python = realTrainingPython!;
  const worker = join(process.cwd(), "packages/desktop/native/train-worker");
  const dir = join(root, "real-exact-resume");
  const modelDirectory = join(dir, "model");
  const sourceData = join(dir, "source-data");
  await mkdir(dir, { recursive: true });
  const built = spawnSync(python, [join(worker, "tests/tiny_training_fixture_row1556.py"), modelDirectory, sourceData], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);

  // The pause is requested the moment the runner sees iteration PAUSE_AT (a worker event, not a timer) and
  // the job is long enough that the worker cannot finish inside that one round trip; the test asserts the
  // pause landed with iterations left rather than hoping it did.
  const TOTAL = 60;
  const PAUSE_AT = 5;
  const hyperparameters = {
    ...presetHyperparameters("quick"),
    iterations: TOTAL,
    saveEvery: 10,
    batchSize: 2,
    numLayers: 2,
    rank: 4,
    scale: 8,
    dropout: 0.1,
    learningRate: 1e-2,
    maxSequenceLength: 64,
    validationBatches: 2,
    stepsPerEval: 1000,
    maskPrompt: false,
    seed: 5,
  };
  const exitedStates = new Set(["completed", "failed"]);
  const run = async (name: string, pauseAt?: number) => {
    const jobId = `${name}-aaaaaa`;
    const jobRoot = join(dir, "jobs", jobId);
    await mkdir(join(jobRoot, "data"), { recursive: true });
    for (const file of ["train.jsonl", "valid.jsonl"]) await writeFile(join(jobRoot, "data", file), await readFile(join(sourceData, file)));
    const store = new TrainingJobStore(join(dir, `${name}-jobs.json`));
    await store.load();
    store.put({ ...baseJob, id: jobId, name, adapterId: jobId, baseModel: "tiny", hyperparameters, iterations: TOTAL });
    const realStart = (await import("../packages/desktop/src/main/training/trainingProcess.ts")).startTrainingProcess;
    let pauseRequested = false;
    // eslint-disable-next-line prefer-const -- the runner is created after the wrapper that refers to it
    let runner: TrainingRunner;
    const startProcess: typeof realStart = (options) =>
      realStart({
        ...options,
        onLine: (line) => {
          options.onLine?.(line);
          if (pauseAt === undefined || pauseRequested) return;
          try {
            const event = JSON.parse(line) as { event?: string; iteration?: number };
            if (event.event === "progress" && (event.iteration ?? 0) >= pauseAt) {
              pauseRequested = true;
              runner.pause(jobId);
            }
          } catch {
            // not a JSON worker line
          }
        },
      });
    runner = new TrainingRunner({
      store,
      startProcess,
      env: process.env,
      workerScript: join(worker, "orvlet_train.py"),
      now: Date.now,
      logger: { info: () => {}, warn: () => {} },
      jobDirectory: () => jobRoot,
      adapterDirectory: (id) => join(dir, "adapters", id),
      python: async () => python,
      onTrainingCompleted: async () => {},
    });
    const first = runner.runTraining(jobId, { modelPath: modelDirectory });
    if (pauseAt === undefined) {
      await first;
      return { job: store.get(jobId)!, adapter: join(dir, "adapters", jobId), runner };
    }
    await first;
    const paused = store.get(jobId)!;
    assert.equal(paused.state, "paused", `${paused.detail ?? ""} (the pause must land before the ${TOTAL}-iteration job ends)`);
    assert.ok(paused.lastCheckpoint! >= pauseAt && paused.lastCheckpoint! <= TOTAL - 5, `paused at ${paused.lastCheckpoint}`);
    assert.equal(paused.lastCheckpointExact, true, "the pause checkpoint holds full state");
    assert.equal(paused.resume, undefined, "the first attempt was not a resume");
    assert.equal(runner.apply(jobId, { type: "command", command: "resume" })?.state, "queued");
    await runner.runTraining(jobId, { modelPath: modelDirectory, userResumed: true });
    return { job: store.get(jobId)!, adapter: join(dir, "adapters", jobId), runner, pausedAt: paused.lastCheckpoint! };
  };

  const uninterrupted = await run("full");
  assert.ok(exitedStates.has(uninterrupted.job.state));
  assert.equal(uninterrupted.job.state, "completed", uninterrupted.job.detail);
  const interrupted = await run("part", PAUSE_AT);
  assert.equal(interrupted.job.state, "completed", interrupted.job.detail);
  assert.equal(interrupted.job.resume?.mode, "exact");
  assert.equal(interrupted.job.resume?.iteration, interrupted.pausedAt);
  assert.equal(trainingResumeLabel(interrupted.job)?.mode, "exact");
  assert.equal(interrupted.job.lastCheckpointExact, true);
  assert.equal(uninterrupted.job.resume, undefined);
  const reference = new Map(uninterrupted.job.trainLoss!.map((point) => [point.iteration, point.loss]));
  const resumedPoints = interrupted.job.trainLoss!.filter((point) => point.iteration > interrupted.pausedAt);
  assert.ok(resumedPoints.length >= TOTAL - interrupted.pausedAt - 1, "iterations after the pause were trained by the resumed attempt");
  for (const point of resumedPoints) {
    assert.ok(Math.abs(point.loss - reference.get(point.iteration)!) <= 1e-6, `loss at iteration ${point.iteration}`);
  }
  // The final adapter and optimizer arrays agree within the declared backend tolerance (same MLX build and
  // device; the Python test requires, and the recorded runs observed, a difference of exactly 0).
  const readTensors = async (path: string) => {
    const bytes = await readFile(path);
    const headerLength = Number(bytes.readBigUInt64LE(0));
    const header = JSON.parse(bytes.subarray(8, 8 + headerLength).toString("utf8")) as Record<string, { dtype: string; shape: number[]; data_offsets: [number, number] }>;
    const tensors = new Map<string, number[]>();
    for (const [name, entry] of Object.entries(header)) {
      if (name === "__metadata__") continue;
      const raw = bytes.subarray(8 + headerLength + entry.data_offsets[0], 8 + headerLength + entry.data_offsets[1]);
      const values: number[] = [];
      if (entry.dtype === "F32") for (let at = 0; at < raw.length; at += 4) values.push(raw.readFloatLE(at));
      else if (entry.dtype === "U64") for (let at = 0; at < raw.length; at += 8) values.push(Number(raw.readBigUInt64LE(at)));
      else if (entry.dtype === "F16" || entry.dtype === "BF16") values.push(...Array.from(raw));
      else assert.fail(`unexpected dtype ${entry.dtype} for ${name}`);
      tensors.set(name, values);
    }
    return tensors;
  };
  for (const file of [`${String(TOTAL).padStart(7, "0")}_adapters.safetensors`, `${String(TOTAL).padStart(7, "0")}_trainstate.safetensors`]) {
    const a = await readTensors(join(uninterrupted.adapter, file));
    const b = await readTensors(join(interrupted.adapter, file));
    assert.deepEqual([...a.keys()].sort(), [...b.keys()].sort(), file);
    let largest = 0;
    for (const [name, values] of a) {
      const other = b.get(name)!;
      assert.equal(values.length, other.length, `${file} ${name}`);
      values.forEach((value, index) => {
        largest = Math.max(largest, Math.abs(value - other[index]!));
      });
    }
    assert.ok(largest <= 1e-6, `${file}: largest difference ${largest}`);
  }
});

test("row 2808: Configure shows a Mac plan, warns about the running engine, and the finished job compares plan with run", async () => {
  const GIB = 1024 ** 3;
  const idle = await harness("plan-idle", { stepMs: 20 }, { sampleInferenceMemory: async () => undefined });
  assert.equal((await idle.supervisor.handle({ op: "usePython", path: idle.python })).ok, true);
  const alone = await idle.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters: quick(), meanExampleTokens: 200 });
  const plan = alone.estimate?.plan;
  assert.ok(plan, "the estimate carries a plan");
  // One canonical shape (specs/model-studio-plan-row2808.md): the estimate planner's figures, canonical names.
  assert.equal(plan.throughputBasis, "rough-default");
  assert.equal(plan.predictedPeakBytes, Math.round(alone.estimate!.requiredBytes!));
  assert.ok(plan.predictedStepSeconds > 0 && plan.predictedTotalSeconds > 0);
  assert.equal(plan.engineFootprintBytes, 0);
  assert.equal(plan.engineModel, undefined);
  assert.equal(plan.fitsWithEngine, true);
  assert.ok(!plan.warnings.some((warning) => warning.includes("running engine")), plan.warnings.join(" "));

  // A 64 GB Mac (the harness) with an engine holding 60 GB cannot also train.
  const busy = await harness("plan-busy", { stepMs: 20 }, {
    sampleInferenceMemory: async () => ({ ok: true, value: { model: "orvlet/huge", footprintBytes: 60 * GIB, estimatedBytes: 58 * GIB, mlxActiveBytes: 50 * GIB, pressureLevel: 0 } }),
  });
  assert.equal((await busy.supervisor.handle({ op: "usePython", path: busy.python })).ok, true);
  const warned = (await busy.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters: quick() })).estimate!.plan!;
  assert.equal(warned.fitsWithEngine, false);
  assert.ok(warned.warnings.some((warning) => /will not fit alongside the running engine.*orvlet\/huge/u.test(warning)), warned.warnings.join(" "));
  assert.equal(warned.engineFootprintBytes, 60 * GIB);
  assert.equal(warned.engineModel, "orvlet/huge");

  // The started job keeps its plan and the comparison reads the measured run.
  const started = await idle.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: idle.dataset, name: "planned", hyperparameters: quick(), meanExampleTokens: 200 });
  assert.equal(started.ok, true, started.error);
  const done = await waitForJob(idle, started.jobId!, ["completed"]);
  assert.ok(done.plan, "the job saved its plan");
  assert.equal(done.plan.predictedPeakBytes, done.estimatedMemoryBytes);
  const phases = measuredTrainingSeconds(done);
  const rows = comparePlanWithRun(done.plan, {
    peakMemoryBytes: done.peakMemoryBytes,
    trainedSeconds: done.trainedSeconds ?? phases.loopSeconds,
    ...(phases.totalSeconds !== undefined ? { totalSeconds: phases.totalSeconds } : {}),
    iteration: done.iteration,
  });
  assert.ok(rows.some((row) => row.label === "Peak memory" && row.measured !== undefined), "an ended planned job is compared with its measured run");
  assert.ok(rows.some((row) => row.label === "Total time" && row.measured !== undefined));
  // The next plan learns this Mac's measured speed from the finished job.
  const next = (await idle.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters: quick(), meanExampleTokens: 200 })).estimate!.plan!;
  assert.equal(next.throughputBasis, "measured-history");
  assert.equal(next.calibrationJobs, 1);
});
