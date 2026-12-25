// Row 1563: the distributed coordinator is reachable through TrainingSupervisor's validated request path
// (the same `handle` that Main's `trainAndExport` IPC handler calls), with a real Python add-on and real MLX ranks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { TRAINING_PRESETS, distributedRunSummarySchema, trainingRequestSchema } from "../packages/shared/src/train-and-export/index.ts";

const WORKER_DIR = resolve(import.meta.dirname, "../packages/desktop/native/train-worker");
const MODEL = process.env.ORVLET_TEST_SFT_MODEL ?? join(homedir(), ".orvlet/models/mlx-community--SmolLM-135M-Instruct-fp16");
const PYTHON = process.env.ORVLET_TEST_MLXLM_PYTHON ?? join(homedir(), "venvs/mtplx-253/bin/python");

function canRun(python: string, code: string): boolean {
  try {
    execFileSync(python, ["-c", code], { stdio: "ignore", timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
}
const skip = existsSync(PYTHON) && canRun(PYTHON, "import mlx.core, mlx_lm, numpy") ? false : "no Python with mlx-lm available";
const skipModel = skip || (existsSync(join(MODEL, "model.safetensors")) ? false : "no licensed local model on disk");

const model = { id: "orvlet/smollm-135m", name: "SmolLM 135M", source: "orvlet", format: "mlx", path: MODEL, sizeBytes: 269_060_153, kind: "chat", readiness: "ready" };

function makeSupervisor(dataRoot: string) {
  return createTrainingSupervisor({
    dataRoot,
    workerScript: join(WORKER_DIR, "orvlet_train.py"),
    converterScript: undefined,
    engineExecutable: null,
    env: { HOME: process.env.HOME ?? homedir(), LANG: "en_US.UTF-8" },
    logger: { info: () => undefined, warn: () => undefined },
    models: async () => [model] as never,
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [],
    sampleGpu: async () => 0,
    sampleAvailableMemory: async () => 80,
  });
}

const selfcheckRequest = (requestId: string, steps: number) => ({
  op: "runDistributedTraining" as const,
  requestId,
  workload: { kind: "selfcheck" as const },
  ranks: [
    { route: "local" as const, host: null },
    { route: "local" as const, host: null },
  ],
  steps,
  learningRate: 0.2,
  seed: 7,
  checkpointEvery: 2,
});

test("request schema validates ranks, routes and remote paths", () => {
  const base = selfcheckRequest("0b6c1d8e-76a0-4a52-9b3a-1d6d7e6e0a11", 4);
  assert.equal(trainingRequestSchema.safeParse(base).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, ranks: [base.ranks[0]] }).success, false, "one rank is not distributed");
  assert.equal(trainingRequestSchema.safeParse({ ...base, ranks: [base.ranks[0], { route: "ssh", host: "mac-b.local" }] }).success, false, "ssh needs the remote paths");
  assert.equal(
    trainingRequestSchema.safeParse({ ...base, ranks: [base.ranks[0], { route: "ssh", host: "mac-b.local" }], remote: { python: "/usr/bin/python3", workerScript: "/x/rank.py" } }).success,
    true,
  );
  assert.equal(trainingRequestSchema.safeParse({ ...base, ranks: [base.ranks[0], { route: "ssh", host: "-oProxyCommand=x" }], remote: { python: "/p", workerScript: "/s" } }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, ranks: [base.ranks[0], { route: "local", host: "mac-b" }] }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, extra: 1 }).success, false);
});

test("a run needs the chosen Python add-on and starts nothing without it", { skip, timeout: 120_000 }, async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-dist-ipc-"));
  const owner = makeSupervisor(dataRoot);
  try {
    const result = await owner.handle(selfcheckRequest("1b6c1d8e-76a0-4a52-9b3a-1d6d7e6e0a11", 2), 5);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /Choose a Python with mlx-lm/u);
    assert.deepEqual((await owner.handle({ op: "listDistributedRuns" }, 5)).distributedRuns, []);
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("TrainingSupervisor runs, lists, cancels and fences distributed jobs through its request path", { skip, timeout: 600_000 }, async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-dist-ipc-"));
  const owner = makeSupervisor(dataRoot);
  try {
    const used = await owner.handle({ op: "usePython", path: PYTHON }, 5);
    assert.equal(used.ok, true, used.error ?? "");
    assert.equal(used.assessment?.training.ok, true);

    // A completed two-rank run equals the single-rank reference and leaves a committed checkpoint.
    const reference = JSON.parse(
      execFileSync(PYTHON, [join(WORKER_DIR, "orvlet_distributed_rank_row1563.py"), "--reference", JSON.stringify({ seed: 7, steps: 4, learningRate: 0.2 })], { encoding: "utf8" }),
    ) as { losses: number[] };
    const done = await owner.handle(selfcheckRequest("2b6c1d8e-76a0-4a52-9b3a-1d6d7e6e0a11", 4), 5);
    assert.equal(done.ok, true, done.error ?? "");
    const run = distributedRunSummarySchema.parse(done.distributedRun);
    assert.equal(run.status, "completed", run.reason ?? "");
    assert.equal(run.stepsApplied, 4);
    assert.equal(run.ranks.length, 2);
    assert.ok(run.lastLoss! < run.firstLoss!);
    assert.ok(run.journal.some((entry) => entry.kind === "checkpoint-committed"));
    assert.match(run.finalParamsDigest ?? "", /^[0-9a-f]{64}$/u, "the run reports its final parameter digest");
    const latest = JSON.parse(await readFile(join(run.checkpointDir, "latest.json"), "utf8")) as { step: number; worldSize: number };
    assert.deepEqual([latest.step, latest.worldSize], [4, 2]);
    const listed = await owner.handle({ op: "listDistributedRuns" }, 5);
    assert.deepEqual(listed.distributedRuns?.map((item) => item.jobId), [run.jobId]);
    assert.ok(Math.abs(run.firstLoss! - reference.losses[0]!) < 1e-5);

    // A run that was "running" when Orvlet stopped is reported as interrupted, not as running forever.
    const stale = { ...run, jobId: "dist-20200101000000-aaaaaa", status: "running", finishedAt: null, startedAt: 1_000 };
    await mkdir(join(dataRoot, "training", "distributed", stale.jobId), { recursive: true });
    await writeFile(join(dataRoot, "training", "distributed", stale.jobId, "summary.json"), JSON.stringify(stale));
    const withStale = await owner.handle({ op: "listDistributedRuns" }, 5);
    const interrupted = withStale.distributedRuns?.find((item) => item.jobId === stale.jobId);
    assert.equal(interrupted?.status, "failed");
    assert.match(interrupted?.reason ?? "", /interrupted/u);

    // A long run is observable while it runs, excludes other training, and is cancelled by its own window only.
    const requestId = "3b6c1d8e-76a0-4a52-9b3a-1d6d7e6e0a11";
    const longRun = owner.handle(selfcheckRequest(requestId, 100_000), 5);
    let progress: { status: string; stepsApplied: number } | undefined;
    for (let attempt = 0; attempt < 400 && !(progress && progress.stepsApplied > 0); attempt++) {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 100));
      progress = (await owner.handle({ op: "listDistributedRuns" }, 5)).distributedRuns?.find((item) => item.status === "running");
    }
    assert.equal(progress?.status, "running", "the running summary is persisted while the job runs");
    const second = await owner.handle(selfcheckRequest("4b6c1d8e-76a0-4a52-9b3a-1d6d7e6e0a11", 2), 5);
    assert.equal(second.ok, false);
    assert.match(second.error ?? "", /distributed training run is still running|already running/u);
    const fineTune = await owner.handle(
      { op: "startTraining", model: model.id, datasetPath: "/tmp/none.jsonl", name: "x", hyperparameters: TRAINING_PRESETS.quick.hyperparameters },
      5,
    );
    assert.equal(fineTune.ok, false);
    assert.match(fineTune.error ?? "", /distributed training run is still running/u, "fine-tuning is refused while a distributed run is active");
    const wrongWindow = await owner.handle({ op: "cancelDistributedTraining", requestId }, 99);
    assert.equal(wrongWindow.ok, false);
    const cancelled = await owner.handle({ op: "cancelDistributedTraining", requestId }, 5);
    assert.equal(cancelled.ok, true, cancelled.error ?? "");
    const finished = await longRun;
    assert.equal(finished.ok, true);
    assert.equal(finished.distributedRun?.status, "cancelled");
    assert.ok((finished.distributedRun?.stepsApplied ?? 0) >= 1);
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a Library model is fine-tuned with LoRA on two ranks through the supervisor", { skip: skipModel, timeout: 900_000 }, async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-dist-ipc-sft-"));
  const owner = makeSupervisor(dataRoot);
  try {
    await owner.handle({ op: "usePython", path: PYTHON }, 5);
    const dataset = join(dataRoot, "sentences.jsonl");
    const lines = [
      "The coordinator averages gradients weighted by the number of tokens.",
      "Each rank holds a disjoint shard of the declared dataset revision.",
      "A checkpoint records the parameters so that a failed rank can recover.",
      "Leases and fencing tokens stop a stale worker from changing the result.",
    ];
    await writeFile(dataset, lines.map((text) => JSON.stringify({ text })).join("\n") + "\n");
    const result = await owner.handle(
      {
        op: "runDistributedTraining",
        requestId: "5b6c1d8e-76a0-4a52-9b3a-1d6d7e6e0a11",
        workload: { kind: "sft-lora", model: model.id, datasetPath: dataset, loraRank: 8, loraScale: 20, numLayers: 4, maxSequenceLength: 64, device: "cpu" },
        ranks: [
          { route: "local", host: null },
          { route: "local", host: null },
        ],
        steps: 4,
        learningRate: 0.02,
        seed: 7,
        checkpointEvery: 2,
      },
      5,
    );
    assert.equal(result.ok, true, result.error ?? "");
    const run = distributedRunSummarySchema.parse(result.distributedRun);
    assert.equal(run.status, "completed", run.reason ?? "");
    assert.equal(run.workload, "sft-lora");
    assert.equal(run.modelId, model.id);
    assert.equal(run.stepsApplied, 4);
    assert.ok(run.lastLoss! < run.firstLoss!, `loss ${run.firstLoss} -> ${run.lastLoss}`);
    console.log(`# supervisor SFT/LoRA run ${run.jobId}: loss ${run.firstLoss!.toFixed(4)} -> ${run.lastLoss!.toFixed(4)}, digest ${run.finalParamsDigest}`);
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
