// Row 1555 (specs/train-training-modes-row1555.md): the adapter type and optimizer are part of the
// strict public training request, are admitted only for models that support them, reach the worker's
// job file, and move the memory estimate the way the measured runs do. A fake trainer process stands
// in for the worker here; the real worker and real models are covered by
// tests/orvlet-training-modes-row1555.test.py and the row's receipt.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  adapterRecordSchema,
  admitTrainingMode,
  estimateTrainableParameters,
  estimateTrainableStateBytes,
  estimateTrainingMemory,
  methodModeRefusal,
  presetHyperparameters,
  reduceTrainingJob,
  trainingHyperparametersSchema,
  trainingModelShape,
  trainingRequestSchema,
  trainingWorkerEventSchema,
  type TrainingHyperparameters,
  type TrainingJob,
  type TrainingModelShape,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { readTrainingModelShape, safetensorsDtypeBytes } from "../packages/desktop/src/main/training/trainingData.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import {
  adapterTypeLabel,
  jobTrainingModeLine,
  mlxQuantizableModels,
  parseHyperparameters,
  presetForm,
  trainableModels,
} from "../packages/ui/src/settings/model-library/trainShared.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-train-modes-"));
after(() => rm(root, { recursive: true, force: true }));

const quick = (): TrainingHyperparameters => ({ ...presetHyperparameters("quick"), iterations: 6, saveEvery: 3, batchSize: 4 });
const dense = { model_type: "llama", hidden_size: 576, num_hidden_layers: 30, intermediate_size: 1536, vocab_size: 49_152, torch_dtype: "bfloat16" };

/** A safetensors file whose header declares tensors of one dtype (the data bytes are filler). */
async function writeSafetensors(path: string, dtype: "F16" | "BF16" | "F32" | "U32", elements = 100): Promise<void> {
  const size = { F16: 2, BF16: 2, F32: 4, U32: 4 }[dtype] * elements;
  const header = JSON.stringify({ "model.layers.0.weight": { dtype, shape: [elements], data_offsets: [0, size] } });
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(Buffer.byteLength(header)));
  await writeFile(path, Buffer.concat([length, Buffer.from(header), Buffer.alloc(size)]));
}

// ── Schema, defaults and legacy settings ──

test("settings saved before row 1555 mean LoRA with Adam, and unknown values are refused", () => {
  const { fineTuneType: _a, optimizer: _b, ...legacy } = quick();
  const parsed = trainingHyperparametersSchema.parse(legacy);
  assert.equal(parsed.fineTuneType, "lora");
  assert.equal(parsed.optimizer, "adam");
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick(), fineTuneType: "qlora" }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick(), optimizer: "lion" }).success, false);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick(), surprise: 1 }).success, false, "the request stays strict");
  // A saved adapter record from an older build still parses and reads as LoRA.
  const record = adapterRecordSchema.parse({
    format: "orvlet.adapter", version: 1, id: "old-adapter", name: "old", baseModel: "orvlet/base", datasetName: "d", datasetSHA256: "a".repeat(64),
    trainExamples: 1, validExamples: 0, hyperparameters: legacy, iterations: 1, finalTrainLoss: null, finalValidLoss: null, peakMemoryBytes: null,
    trainedSeconds: null, tokensPerSecond: null, mlxLm: null, python: null, createdAt: 1, adapterSHA256: "b".repeat(64),
  });
  assert.equal(record.hyperparameters.fineTuneType, "lora");
  assert.equal(adapterTypeLabel(record.hyperparameters), "LoRA rank 8");
});

test("each method admits only the adapter types its loop trains", () => {
  for (const method of ["sft", "dpo"] as const) {
    for (const fineTuneType of ["lora", "dora", "full"] as const) {
      assert.equal(methodModeRefusal({ method, fineTuneType }), undefined, `${method} ${fineTuneType}`);
    }
  }
  assert.equal(methodModeRefusal({ method: "grpo", fineTuneType: "lora" }), undefined);
  for (const fineTuneType of ["dora", "full"] as const) {
    const refusal = trainingHyperparametersSchema.safeParse({ ...quick(), method: "grpo", fineTuneType });
    assert.equal(refusal.success, false);
    assert.match(refusal.error!.issues[0]!.message, /GRPO trains LoRA only/u);
    assert.deepEqual(refusal.error!.issues[0]!.path, ["fineTuneType"]);
  }
  const packed = trainingHyperparametersSchema.safeParse({ ...quick(), fineTuneType: "full", sequencePacking: true });
  assert.equal(packed.success, false);
  assert.match(packed.error!.issues[0]!.message, /Sequence packing trains LoRA or DoRA only/u);
  assert.equal(trainingHyperparametersSchema.safeParse({ ...quick(), fineTuneType: "dora", sequencePacking: true }).success, true);
  // The strict public request refuses the same combination before Main touches anything.
  const request = trainingRequestSchema.safeParse({
    op: "startTraining", model: "orvlet/base", datasetPath: "/data.jsonl", name: "n", hyperparameters: { ...quick(), method: "grpo", fineTuneType: "full" },
  });
  assert.equal(request.success, false);
});

// ── Admission against the exact model ──

test("full fine-tuning needs unquantized weights and DoRA needs dense layers", () => {
  const fp16 = trainingModelShape(dense, 270_000_000)!;
  const quantized = trainingModelShape({ ...dense, quantization: { group_size: 64, bits: 4 } }, 80_000_000)!;
  const moe = trainingModelShape({ model_type: "mixtral", hidden_size: 1024, num_hidden_layers: 16, vocab_size: 32_000, num_local_experts: 8 }, 1)!;
  const qwenMoe = trainingModelShape({ model_type: "qwen3_moe", hidden_size: 1024, num_hidden_layers: 16, vocab_size: 32_000, num_experts: 128 }, 1)!;
  assert.equal(moe.mixtureOfExperts, true);
  assert.equal(qwenMoe.mixtureOfExperts, true);
  assert.equal(fp16.mixtureOfExperts, undefined);

  const hp = (fineTuneType: "lora" | "dora" | "full") => ({ ...quick(), fineTuneType });
  assert.deepEqual(admitTrainingMode(hp("lora"), fp16), { ok: true });
  assert.deepEqual(admitTrainingMode(hp("dora"), fp16), { ok: true });
  assert.deepEqual(admitTrainingMode(hp("full"), fp16), { ok: true });
  assert.deepEqual(admitTrainingMode(hp("lora"), quantized), { ok: true });
  assert.deepEqual(admitTrainingMode(hp("dora"), quantized), { ok: true }, "DoRA over a quantized base is QDoRA");
  const full = admitTrainingMode(hp("full"), quantized);
  assert.equal(full.ok, false);
  assert.equal(full.ok === false && full.code, "quantized-full");
  assert.match(full.ok === false ? full.message : "", /4-bit quantized/u);
  const expertDora = admitTrainingMode(hp("dora"), moe);
  assert.equal(expertDora.ok === false && expertDora.code, "mixture-of-experts-dora");
  assert.deepEqual(admitTrainingMode(hp("lora"), moe), { ok: true });
  // An unreadable config admits LoRA only: nothing else can be verified.
  assert.deepEqual(admitTrainingMode(hp("lora"), undefined), { ok: true });
  for (const type of ["dora", "full"] as const) {
    const unknown = admitTrainingMode(hp(type), undefined);
    assert.equal(unknown.ok === false && unknown.code, "shape-unknown");
  }
  assert.equal(admitTrainingMode({ ...quick(), method: "dpo", fineTuneType: "full" }, fp16).ok, true);
});

test("the shape reader takes the weights' own dtype from the safetensors headers, not torch_dtype", async () => {
  const folder = join(root, "fp16-model");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "config.json"), JSON.stringify(dense));
  await writeSafetensors(join(folder, "model.safetensors"), "F16", 1000);
  const shape = (await readTrainingModelShape(folder))!;
  assert.equal(shape.weightDtype, "float16", "config says bfloat16, the file says F16");
  assert.equal(shape.weightBytesPerParameter, 2);
  assert.deepEqual([...(await safetensorsDtypeBytes(join(folder, "model.safetensors")))], [["F16", 2000]]);
  const wide = join(root, "fp32-model");
  await mkdir(wide, { recursive: true });
  await writeFile(join(wide, "config.json"), JSON.stringify({ ...dense, torch_dtype: "float16" }));
  await writeSafetensors(join(wide, "model.safetensors"), "F32", 1000);
  const fp32 = (await readTrainingModelShape(wide))!;
  assert.equal(fp32.weightDtype, "float32");
  assert.equal(fp32.weightBytesPerParameter, 4);
  const garbage = join(root, "garbage.safetensors");
  await writeFile(garbage, "not a safetensors file");
  assert.equal((await safetensorsDtypeBytes(garbage)).size, 0);
});

// ── Memory estimate follows the mode ──

test("the estimate counts the selected mode's parameters, optimizer state and DoRA's retained weights", () => {
  const shape: TrainingModelShape = {
    weightsBytes: 270_000_000, hiddenSize: 576, layers: 30, vocabularySize: 49_152, intermediateSize: 1536, weightDtype: "float16", weightBytesPerParameter: 2,
  };
  const base = { ...quick(), numLayers: -1, rank: 8, batchSize: 8, maxSequenceLength: 512 };
  const lora = estimateTrainableParameters(shape, { ...base, fineTuneType: "lora" });
  const dora = estimateTrainableParameters(shape, { ...base, fineTuneType: "dora" });
  const full = estimateTrainableParameters(shape, { ...base, fineTuneType: "full" });
  // rank 8 x (4 x (576 + 576) + 3 x (576 + 1536)) per layer
  assert.equal(lora, 30 * 8 * (4 * 1152 + 3 * 2112));
  // DoRA adds one magnitude per output row of the seven projections: 4 x 576 + 2 x 1536 + 576.
  assert.equal(dora - lora, 30 * (4 * 576 + 2 * 1536 + 576));
  // Full fine-tuning trains the projection weights and both layer norms.
  assert.equal(full, 30 * (4 * 576 * 576 + 3 * 576 * 1536 + 2 * 576));
  assert.ok(full > 40 * lora);

  const state = (fineTuneType: "lora" | "dora" | "full", optimizer: TrainingHyperparameters["optimizer"]) =>
    estimateTrainableStateBytes(shape, { ...base, fineTuneType, optimizer });
  assert.ok(state("full", "adam") > state("full", "muon"), "two moments cost more than one buffer");
  assert.equal(state("full", "adam"), state("full", "adamw"));
  assert.ok(state("full", "sgd") === state("full", "muon") && state("full", "sgd") > state("full", "adafactor"));
  assert.ok(state("lora", "adam") < state("dora", "adam"));
  // Float16 full fine-tuning trains float32 masters (specs/train-training-modes-row1555.md).
  const bf16 = { ...shape, weightDtype: "bfloat16" as const };
  assert.ok(estimateTrainableStateBytes(shape, { ...base, fineTuneType: "full" }) > estimateTrainableStateBytes(bf16, { ...base, fineTuneType: "full" }));

  const need = (fineTuneType: "lora" | "dora" | "full", overrides: Partial<TrainingHyperparameters> = {}) =>
    estimateTrainingMemory(shape, { ...base, fineTuneType, ...overrides }, 128 * 1024 ** 3).requiredBytes!;
  assert.ok(need("lora") < need("dora"), "DoRA keeps a dense weight per adapted layer");
  assert.ok(need("dora") < need("full"));
  assert.ok(need("full", { gradientCheckpointing: true }) < need("full"));
  assert.ok(need("full", { optimizer: "sgd" }) < need("full", { optimizer: "adam" }));
});

// ── Worker events and job records ──

test("the worker's mode report is a validated event that lands on the job and renders as a line", () => {
  const report = {
    event: "mode", fineTuneType: "dora", optimizer: "adamw", trainableParameters: 346_368, totalParameters: 134_861_376, trainableTensors: 84,
    trainableBytes: 1_385_472, adapterModules: 28, magnitudeModules: 28, trainedLayers: 4, quantizedBase: false,
  } as const;
  assert.equal(trainingWorkerEventSchema.safeParse(report).success, true);
  assert.equal(trainingWorkerEventSchema.safeParse({ ...report, fineTuneType: "qlora" }).success, false);
  assert.equal(trainingWorkerEventSchema.safeParse({ ...report, trainableParameters: 0 }).success, false, "an empty mode is not a mode");
  let job: TrainingJob = { id: "dora-a1b2c3", kind: "train", name: "dora", state: "queued", createdAt: 1, updatedAt: 1, attempt: 0 };
  job = reduceTrainingJob(job, { type: "started", attempt: 1 }, 2);
  job = reduceTrainingJob(job, { type: "event", attempt: 1, event: trainingWorkerEventSchema.parse(report) }, 3);
  assert.equal(job.trainingMode?.fineTuneType, "dora");
  assert.equal(job.trainingMode?.trainableParameters, 346_368);
  assert.equal(jobTrainingModeLine(job), "DoRA · AdamW · 0.3M of 135M parameters trainable (0.3%) · 28 adapter layers");
  const full = reduceTrainingJob(job, {
    type: "event", attempt: 1,
    event: trainingWorkerEventSchema.parse({ ...report, fineTuneType: "full", adapterModules: 0, magnitudeModules: 0, trainableParameters: 106_202_880, float32MasterWeights: true }),
  }, 4);
  assert.match(jobTrainingModeLine(full)!, /^Full fine-tuning · AdamW · 106M of 135M parameters trainable \(79%\) · 4 layers trained in place$/u);
});

// ── The form ──

test("the form carries the selected type and optimizer and reports a stale combination by field", () => {
  const form = presetForm("quick");
  assert.equal(form.fineTuneType, "lora");
  assert.equal(form.optimizer, "adam");
  assert.deepEqual(parseHyperparameters({ ...form, fineTuneType: "dora", optimizer: "muon" }), { value: { ...presetHyperparameters("quick"), fineTuneType: "dora", optimizer: "muon" } });
  const stale = parseHyperparameters({ ...form, method: "grpo", fineTuneType: "dora" });
  assert.deepEqual(stale, { error: "fineTuneType: GRPO trains LoRA only: its frozen reference policy is the base model only while the adapter's output can be switched off, which DoRA's magnitude vector prevents." });
  assert.match((parseHyperparameters({ ...form, optimizer: "lion" }) as { error: string }).error, /^optimizer:/u);
});

// ── Supervisor: admission and the worker's job file ──

async function harness(name: string, options: { quantized?: boolean; moe?: boolean } = {}) {
  const dataRoot = join(root, name, "data");
  const modelFolder = join(root, name, "base-model");
  await mkdir(modelFolder, { recursive: true });
  const config = {
    ...dense,
    ...(options.quantized ? { quantization: { group_size: 64, bits: 4 } } : {}),
    ...(options.moe ? { model_type: "qwen3_moe", num_experts: 8 } : {}),
  };
  await writeFile(join(modelFolder, "config.json"), JSON.stringify(config));
  await writeSafetensors(join(modelFolder, "model.safetensors"), options.quantized ? "U32" : "F16", 4000);
  const folder = join(root, name, "py");
  await mkdir(folder, { recursive: true });
  const python = join(folder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  await writeFile(join(folder, "fake-train-python.mode.json"), JSON.stringify({ stepMs: 5 }));
  const worker = join(root, name, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const dataset = join(root, name, "rows.jsonl");
  const rows = Array.from({ length: 20 }, (_, index) => JSON.stringify({ messages: [{ role: "user", content: `Q${index}?` }, { role: "assistant", content: "A" }] }));
  await writeFile(dataset, `${rows.join("\n")}\n`);
  const models: OrvletEngineModel[] = [
    { id: "orvlet/base", name: "base", source: "orvlet", format: options.quantized ? "mlx" : "safetensors", path: modelFolder, sizeBytes: 8000, kind: "chat", readiness: "", ...(options.quantized ? { quantization: "4bit" } : {}) },
  ];
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env,
    logger: { info: () => {}, warn: () => {} }, models: async () => models, modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3,
    backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
    pythonCandidates: [], sampleAvailableMemory: async () => 50,
  });
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  return { supervisor, dataRoot, dataset, modelFolder };
}

async function waitFor(supervisor: Awaited<ReturnType<typeof harness>>["supervisor"], id: string, states: readonly string[]): Promise<TrainingJob> {
  for (let tries = 0; tries < 400; tries += 1) {
    const job = (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id);
    if (job && states.includes(job.state)) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`job ${id} did not reach ${states.join("/")}`);
}

test("a DoRA job reaches the worker's job file with its optimizer, and the estimate states the admission", async () => {
  const h = await harness("dora-job");
  const hyperparameters = { ...quick(), fineTuneType: "dora", optimizer: "adamw" } as const;
  const estimate = await h.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters });
  assert.equal(estimate.estimate?.fineTuneType, "dora");
  assert.equal(estimate.estimate?.optimizer, "adamw");
  assert.deepEqual(estimate.estimate?.admission, { ok: true });
  const lora = await h.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters: { ...hyperparameters, fineTuneType: "lora" } });
  assert.ok(estimate.estimate!.requiredBytes! > lora.estimate!.requiredBytes!, "the DoRA estimate is larger than LoRA's for the same settings");

  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "dora", hyperparameters });
  assert.equal(started.ok, true, started.error);
  const done = await waitFor(h.supervisor, started.jobId!, ["completed", "failed"]);
  assert.equal(done.state, "completed", done.detail);
  assert.equal(done.hyperparameters?.fineTuneType, "dora");
  assert.equal(done.hyperparameters?.optimizer, "adamw");
  const file = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs", started.jobId!, "job.json"), "utf8"));
  assert.equal(file.hyperparameters.fineTuneType, "dora");
  assert.equal(file.hyperparameters.optimizer, "adamw");
  const adapter = (await h.supervisor.handle({ op: "state" })).state!.adapters.find((view) => view.record.id === started.jobId)!;
  assert.equal(adapter.record.hyperparameters.fineTuneType, "dora");
  assert.equal(adapterTypeLabel(adapter.record.hyperparameters), "DoRA rank 8");
});

test("full fine-tuning of a quantized model is refused with the reason and creates no job", async () => {
  const h = await harness("quantized-full", { quantized: true });
  const hyperparameters = { ...quick(), fineTuneType: "full" } as const;
  const estimate = await h.supervisor.handle({ op: "estimate", model: "orvlet/base", hyperparameters });
  assert.equal(estimate.estimate?.admission.ok, false);
  const start = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "full", hyperparameters });
  assert.equal(start.ok, false);
  assert.match(start.error!, /Full fine-tuning needs unquantized weights, and this model is 4-bit quantized/u);
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.length, 0);
  // LoRA and DoRA over the same quantized base stay available (QLoRA / QDoRA).
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "qdora", hyperparameters: { ...quick(), fineTuneType: "dora" } });
  assert.equal(started.ok, true, started.error);
  await waitFor(h.supervisor, started.jobId!, ["completed", "failed"]);
});

test("DoRA over a mixture-of-experts model is refused, and a resumed job is checked against the model as it is now", async () => {
  const moe = await harness("moe-dora", { moe: true });
  const refused = await moe.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: moe.dataset, name: "d", hyperparameters: { ...quick(), fineTuneType: "dora" } });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /mixture-of-experts/u);

  const h = await harness("stale-resume");
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "full", hyperparameters: { ...quick(), fineTuneType: "full", iterations: 60 } });
  assert.equal(started.ok, true, started.error);
  await waitFor(h.supervisor, started.jobId!, ["running"]);
  await h.supervisor.handle({ op: "pause", jobId: started.jobId! });
  await waitFor(h.supervisor, started.jobId!, ["paused"]);
  // The model folder is replaced by a quantized one: the saved full fine-tune settings are now stale.
  await writeFile(join(h.modelFolder, "config.json"), JSON.stringify({ ...dense, quantization: { group_size: 64, bits: 4 } }));
  const resumed = await h.supervisor.handle({ op: "resume", jobId: started.jobId! });
  assert.equal(resumed.ok, false);
  assert.match(resumed.error!, /saved settings are no longer valid for orvlet\/base: Full fine-tuning needs unquantized weights/u);
  assert.equal((await waitFor(h.supervisor, started.jobId!, ["paused"])).state, "paused", "the paused job is left as it was");
});

test("unquantized safetensors models are offered for fine-tuning, but not for engine quantization", () => {
  const model = (id: string, format: OrvletEngineModel["format"], kind: OrvletEngineModel["kind"] = "chat") =>
    ({ id, name: id, source: "orvlet", format, path: "/m", sizeBytes: 1, kind, readiness: "" }) as OrvletEngineModel;
  const models = [model("b-safe", "safetensors"), model("a-mlx", "mlx"), model("c-gguf", "gguf"), model("d-embed", "safetensors", "embedding")];
  assert.deepEqual(trainableModels(models).map((item) => item.id), ["a-mlx", "b-safe"]);
  assert.deepEqual(mlxQuantizableModels(models).map((item) => item.id), ["a-mlx"]);
});
