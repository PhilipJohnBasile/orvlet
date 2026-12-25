// Row 523 (specs/train-mtp-adapters.md, "Train and export product path"): MTP-head adapter training
// through Main's TrainingSupervisor with a scripted worker (tests/fixtures/fake-train-python.mjs,
// `mtp-train`). Admission refusals, the job file the worker receives, pause and resume arguments,
// manifest validation and tamper refusal, the distinct MTP library entry, and the engine load option.
// Nothing here trains a model; the real run is tests/run-mtp-adapter-acceptance-row523.ts.
// Run with: pnpm exec tsx --test tests/train-mtp-adapter-product-row523.test.ts
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  MTP_DEFAULT_HYPERPARAMETERS,
  mtpHyperparametersSchema,
  trainingRequestSchema,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import { hostOrvletEngineRequestSchema, type OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { orvletEngineLoadOptionsSchema } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-mtp-523-"));
after(() => rm(root, { recursive: true, force: true }));

async function fakePython(folder: string, mode: Record<string, unknown> = {}): Promise<string> {
  await mkdir(folder, { recursive: true });
  const source = await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8");
  const path = join(folder, "python3");
  await writeFile(path, `#!${process.execPath}\n${source}`);
  await chmod(path, 0o755);
  await writeFile(join(folder, "fake-train-python.mode.json"), JSON.stringify(mode));
  return path;
}

async function harness(name: string, mode: Record<string, unknown> = {}) {
  const base = join(root, name);
  const dataRoot = join(base, "data");
  const mtpFolder = join(base, "qwen35-mtp");
  const plainFolder = join(base, "qwen3-plain");
  await mkdir(mtpFolder, { recursive: true });
  await mkdir(plainFolder, { recursive: true });
  await writeFile(join(mtpFolder, "config.json"), JSON.stringify({ model_type: "qwen3_5", hidden_size: 8, num_hidden_layers: 2, mtp_num_hidden_layers: 1, num_experts: 0, vocab_size: 20 }));
  await writeFile(join(mtpFolder, "mtp.safetensors"), "x".repeat(64));
  await writeFile(join(plainFolder, "config.json"), JSON.stringify({ model_type: "qwen3", hidden_size: 8, num_hidden_layers: 2, vocab_size: 20 }));
  const python = await fakePython(join(base, "py"), mode);
  const worker = join(base, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const models: OrvletEngineModel[] = [
    { id: "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed", name: "Qwen3.5 MTP", source: "orvlet", format: "mlx", path: mtpFolder, sizeBytes: 100, kind: "chat", readiness: "", quantization: "4bit" },
    { id: "mlx-community/Qwen3-0.6B-4bit", name: "Qwen3 plain", source: "orvlet", format: "mlx", path: plainFolder, sizeBytes: 100, kind: "chat", readiness: "", quantization: "4bit" },
  ];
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
    sampleAvailableMemory: async () => 50,
  });
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  const sources = [] as string[];
  for (const split of ["train", "valid", "test"] as const) {
    const path = join(base, `${split}.json`);
    await writeFile(path, JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ prompt: `MTP ${split} prompt ${i}`, answer: `answer ${split} ${i}` }))));
    sources.push(path);
  }
  const reviewed = await supervisor.handle({ op: "reviewDatasetAssembly", plan: {
    sources: sources.map((path, i) => ({ path, split: (["train", "valid", "test"] as const)[i]!, mapping: { format: "completions" as const, prompt: "prompt", completion: "answer" } })),
    mode: "assigned", seed: 5, validPercent: 10, testPercent: 10, createMissingHoldouts: false, excludedRows: [],
  } });
  assert.equal(reviewed.assemblyReview?.ok, true, reviewed.error);
  const prepared = await supervisor.handle({ op: "prepareDatasetAssembly", reviewId: reviewed.assemblyReview!.id });
  assert.ok(prepared.preparedDataset, prepared.error);
  return { supervisor, dataRoot, models, preparedId: prepared.preparedDataset!.id, manifestSHA256: prepared.preparedDataset!.manifestSHA256 };
}

async function waitFor(h: Awaited<ReturnType<typeof harness>>, id: string, states: readonly string[], timeoutMs = 20_000): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const job = (await h.supervisor.handle({ op: "state" })).state?.jobs.find((item) => item.id === id);
    if (job && states.includes(job.state)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} ${job?.detail ?? ""}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const hp = { ...MTP_DEFAULT_HYPERPARAMETERS, iterations: 12, saveEvery: 4, batchSize: 2 };

test("the request schema takes only the MTP worker's settings and a prepared dataset", () => {
  const request = { op: "startMtpAdapterTraining", model: "m", preparedDatasetId: "047ab4ab-4fa7-4c49-bb1e-401ea8f67240", name: "mtp", hyperparameters: hp };
  assert.equal(trainingRequestSchema.safeParse(request).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...request, preparedDatasetId: undefined, datasetPath: "/tmp/x.jsonl" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...request, hyperparameters: { ...hp, method: "dpo" } }).success, false, "no method switch is accepted");
  assert.equal(mtpHyperparametersSchema.safeParse({ ...hp, rank: 0 }).success, false);
});

test("the engine load option needs an MTP depth and no assistant", () => {
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ mtpDepth: 2, mtpAdapter: "mtp-a1b2c3" }).success, true);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ mtpAdapter: "mtp-a1b2c3" }).success, false);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ mtpDepth: 2, mtpAdapter: "mtp-a1b2c3", mtpAssistant: "google/gemma-4-assistant" }).success, false);
  const host = { type: "orvlet-engine-request", requestId: "11111111-1111-4111-8111-111111111111", operation: "load", model: "m" } as const;
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...host, mtpDepth: 2, mtpAdapter: "mtp-a1b2c3" }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...host, mtpAdapter: "mtp-a1b2c3" }).success, false);
});

test("admission refuses a model without a Qwen3.5 MTP head before any job exists", async () => {
  const h = await harness("refuse");
  try {
    const refused = await h.supervisor.handle({ op: "startMtpAdapterTraining", model: "mlx-community/Qwen3-0.6B-4bit", preparedDatasetId: h.preparedId, name: "plain", hyperparameters: hp });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /Qwen3\.5 text checkpoint with its own MTP head/u);
    assert.equal((await h.supervisor.handle({ op: "state" })).state?.jobs.length, 0);
  } finally {
    await h.supervisor.dispose();
  }
});

test("an MTP job runs mtp-train, pauses, resumes from its checkpoint and is recorded as a distinct MTP adapter", async () => {
  const h = await harness("happy", { stepMs: 40 });
  try {
    const started = await h.supervisor.handle({ op: "startMtpAdapterTraining", model: "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed", preparedDatasetId: h.preparedId, name: "head adapter", hyperparameters: hp });
    assert.equal(started.ok, true, started.error);
    const id = started.jobId!;
    const jobDir = join(h.dataRoot, "training", "jobs", id);
    assert.deepEqual((await readdir(join(jobDir, "data"))).sort(), ["train.jsonl", "valid.jsonl"], "the protected test split is not copied");
    for (;;) {
      const job = (await h.supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id)!;
      if ((job.iteration ?? 0) >= 5) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await h.supervisor.handle({ op: "pause", jobId: id });
    const paused = await waitFor(h, id, ["paused"]);
    assert.ok((paused.lastCheckpoint ?? 0) >= 5);
    assert.equal(paused.mtpTraining?.trainableParameters, 122880);
    const firstJob = JSON.parse(await readFile(join(jobDir, "job.json"), "utf8"));
    assert.equal(firstJob.baseModel, "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed");
    assert.equal(firstJob.startIteration, undefined);
    assert.equal((await h.supervisor.handle({ op: "resume", jobId: id })).ok, true);
    const done = await waitFor(h, id, ["completed", "failed"]);
    assert.equal(done.state, "completed", done.detail);
    assert.equal(done.resume?.mode, "optimizerRestart");
    const resumedJob = JSON.parse(await readFile(join(jobDir, "job.json"), "utf8"));
    assert.equal(resumedJob.startIteration, paused.lastCheckpoint);
    assert.match(resumedJob.resumeAdapterFile, /_mtp-adapters\.safetensors$/u);
    const state = (await h.supervisor.handle({ op: "state" })).state!;
    assert.equal(state.adapters.length, 0, "an MTP adapter is never listed as an ordinary adapter");
    assert.equal(state.mtpAdapters?.length, 1);
    const record = state.mtpAdapters![0]!.record;
    assert.equal(record.id, id);
    assert.equal(record.baseModel, "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed");
    assert.deepEqual(record.targets, ["mtp.fc"]);
    assert.equal(record.preparedManifestSHA256, h.manifestSHA256);
    // A changed weights file drops the entry from the library instead of loading it.
    await writeFile(join(state.mtpAdapters![0]!.path, "mtp-adapters.safetensors"), "changed");
    assert.equal((await h.supervisor.handle({ op: "state" })).state!.mtpAdapters?.length, 0);
  } finally {
    await h.supervisor.dispose();
  }
});

test("a manifest whose checksum does not match fails the job and records nothing", async () => {
  const h = await harness("tamper", { mtpTamper: true, stepMs: 5 });
  try {
    const started = await h.supervisor.handle({ op: "startMtpAdapterTraining", model: "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed", preparedDatasetId: h.preparedId, name: "tampered", hyperparameters: { ...hp, iterations: 3, saveEvery: 10 } });
    const done = await waitFor(h, started.jobId!, ["completed", "failed"]);
    assert.equal(done.state, "failed");
    assert.match(done.detail ?? "", /not recorded: .*checksum/u);
    assert.equal((await h.supervisor.handle({ op: "state" })).state!.mtpAdapters?.length, 0);
  } finally {
    await h.supervisor.dispose();
  }
});

test("a worker compatibility refusal (exit 3) fails the job with its message", async () => {
  const h = await harness("worker-refuse", { mtpRefuse: true });
  try {
    const started = await h.supervisor.handle({ op: "startMtpAdapterTraining", model: "Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed", preparedDatasetId: h.preparedId, name: "refused", hyperparameters: hp });
    const done = await waitFor(h, started.jobId!, ["completed", "failed"]);
    assert.equal(done.state, "failed");
    assert.match(done.detail ?? "", /one Qwen MTP layer/u);
  } finally {
    await h.supervisor.dispose();
  }
});
