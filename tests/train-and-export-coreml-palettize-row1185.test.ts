// Core ML palettization (specs/coreml-palettization-row-1185.md): the request schema, the add-on
// capability, Main's job with a fake Python worker (job file, output record, summary, refusals and
// the no-overwrite boundary). No real Python, coremltools, model or network is used.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  assessPythonProbe,
  reduceTrainingJob,
  trainingRequestSchema,
  trainingWorkerEventSchema,
  type PythonProbe,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-coreml-palettize-row1185-"));
after(() => rm(root, { recursive: true, force: true }));

const probe = (packages: Record<string, string | null> = {}): PythonProbe => ({
  event: "probe",
  protocol: 1,
  python: "3.13.14",
  executable: "/p/python3",
  prefix: "/p",
  virtualEnvironment: true,
  machine: "arm64",
  packages: { "mlx-lm": "0.31.3", mlx: "0.32.2", torch: "2.14.0", numpy: "2.5.4", safetensors: "0.8.0", tokenizers: "0.23.2", coremltools: "9.0", ...packages },
});

test("the request schema accepts both modes and refuses foreign bit widths, groups and PTQ steps", () => {
  const base = { op: "palettizeCoreml", model: "library/minilm", name: "minilm 4bit", mode: "ptq", bits: 4, groupSize: 32, textPath: "/data/sentences.txt" };
  assert.equal(trainingRequestSchema.safeParse(base).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, mode: "trainingAware", steps: 100 }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, groupSize: 0 }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, steps: 100 }).success, false, "PTQ has no steps");
  assert.equal(trainingRequestSchema.safeParse({ ...base, bits: 5 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, groupSize: 8 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, mode: "kmeans" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, textPath: "sentences.txt" }).success, false, "relative text path");
  assert.equal(trainingRequestSchema.safeParse({ ...base, mode: "trainingAware", steps: 0 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, oqLevel: "4" }).success, false, "strict object");
});

test("the probe assessment names coremltools, torch and the minimum coremltools version", () => {
  assert.equal(assessPythonProbe(probe()).coremlPalettization?.ok, true);
  assert.match(assessPythonProbe(probe({ coremltools: null })).coremlPalettization!.reason!, /needs coremltools/u);
  assert.match(assessPythonProbe(probe({ coremltools: null, torch: null })).coremlPalettization!.reason!, /coremltools, torch/u);
  assert.match(assessPythonProbe(probe({ coremltools: "7.2" })).coremlPalettization!.reason!, /7\.2 is too old/u);
  assert.equal(assessPythonProbe({ ...probe(), machine: "x86_64" }).coremlPalettization?.ok, false);
});

test("a completed event's summary becomes the job detail", () => {
  const job: TrainingJob = { id: "p1", kind: "palettize", name: "x", state: "running", createdAt: 1, updatedAt: 1, attempt: 1 };
  const event = trainingWorkerEventSchema.parse({ event: "completed", outputDirectory: "/m/x", summary: "held-out mean cosine 0.98" });
  const done = reduceTrainingJob(job, { type: "event", attempt: 1, event }, 2);
  assert.equal(done.state, "completed");
  assert.equal(done.detail, "held-out mean cosine 0.98");
  assert.equal(trainingWorkerEventSchema.safeParse({ event: "completed", summary: "x".repeat(4001) }).success, false);
});

async function fakePython(folder: string, mode: Record<string, unknown>): Promise<string> {
  await mkdir(folder, { recursive: true });
  const source = await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8");
  const path = join(folder, "python3");
  await writeFile(path, `#!${process.execPath}\n${source}`);
  await chmod(path, 0o755);
  await writeFile(join(folder, "fake-train-python.mode.json"), JSON.stringify(mode));
  return path;
}

async function harness(name: string, mode: Record<string, unknown> = {}) {
  const dataRoot = join(root, name, "data");
  const source = join(root, name, "minilm");
  await mkdir(join(source, "1_Pooling"), { recursive: true });
  await writeFile(join(source, "config.json"), JSON.stringify({ model_type: "bert", hidden_size: 384 }));
  await writeFile(join(source, "tokenizer.json"), "{}");
  await writeFile(join(source, "sentence_bert_config.json"), JSON.stringify({ max_seq_length: 256 }));
  await writeFile(join(source, "model.safetensors"), "weights");
  const text = join(root, name, "sentences.txt");
  await writeFile(text, Array.from({ length: 25 }, (_, index) => `Sentence number ${index} about the local workbench.`).join("\n") + "\n");
  const python = await fakePython(join(root, name, "py"), { torch: "2.14.0", coremltools: "9.0", ...mode });
  const worker = join(root, name, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const models: OrvletEngineModel[] = [
    { id: "library/minilm", name: "minilm", source: "library", format: "safetensors", path: source, sizeBytes: 7, kind: "embedding", readiness: "", license: { id: "apache-2.0", name: "Apache-2.0", link: "https://example.invalid/license" } },
    { id: "library/quantized", name: "quantized", source: "library", format: "mlx", path: source, sizeBytes: 7, kind: "embedding", readiness: "" },
    { id: "orvlet/chat", name: "chat", source: "orvlet", format: "safetensors", path: source, sizeBytes: 7, kind: "chat", readiness: "" },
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
    backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
    pythonCandidates: [],
    sampleAvailableMemory: async () => 50,
  });
  return { supervisor, dataRoot, python, source, text };
}

async function waitForJob(supervisor: ReturnType<typeof createTrainingSupervisor>, id: string): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const result = await supervisor.handle({ op: "state" });
    const job = result.state?.jobs.find((item) => item.id === id);
    if (job && (job.state === "completed" || job.state === "failed")) return job;
    if (Date.now() - started > 20_000) throw new Error(`job ${id} stayed ${job?.state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("Main runs the palettization job through the add-on, records the recipe and never overwrites", async () => {
  const h = await harness("ptq");
  try {
    const noAddon = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/minilm", name: "minilm 4bit", mode: "ptq", bits: 4, groupSize: 32, textPath: h.text });
    assert.equal(noAddon.ok, false);
    assert.match(noAddon.error!, /Python/u);
    assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);

    const wrongKind = await h.supervisor.handle({ op: "palettizeCoreml", model: "orvlet/chat", name: "x", mode: "ptq", bits: 4, groupSize: 32, textPath: h.text });
    assert.match(wrongKind.error!, /sentence-embedding model/u);
    const quantized = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/quantized", name: "x", mode: "ptq", bits: 4, groupSize: 32, textPath: h.text });
    assert.match(quantized.error!, /safetensors/u);
    const noText = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/minilm", name: "x", mode: "ptq", bits: 4, groupSize: 32, textPath: join(root, "missing.txt") });
    assert.match(noText.error!, /one sentence per line/u);

    const started = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/minilm", name: "minilm 4bit", mode: "trainingAware", bits: 4, groupSize: 32, textPath: h.text, steps: 40 });
    assert.equal(started.ok, true, started.error);
    const job = await waitForJob(h.supervisor, started.jobId!);
    assert.equal(job.state, "completed", job.detail);
    assert.equal(job.kind, "palettize");
    assert.equal(job.bits, 4);
    assert.equal(job.palettizeMode, "trainingAware");
    assert.equal(job.palettizeGroupSize, 32);
    assert.match(job.detail ?? "", /held-out mean cosine to fp32 0\.9876 on 5 sentences/u);
    const output = join(h.dataRoot, "models", "minilm-4bit");
    assert.equal(job.outputPath, output);

    const jobFile = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs", job.id, "palettize.json"), "utf8"));
    assert.deepEqual(jobFile, { sourceDirectory: h.source, outputDirectory: output, mode: "trainingAware", bits: 4, groupSize: 32, textPath: h.text, steps: 40 });
    assert.ok((await stat(join(output, "model.mlmodelc", "weights", "weight.bin"))).isFile());
    const report = JSON.parse(await readFile(join(output, "palettization.json"), "utf8"));
    assert.equal(report.steps, 40);
    const record = JSON.parse(await readFile(join(output, ".orvlet-model.json"), "utf8"));
    assert.deepEqual(record.derivedFrom, { baseModel: "library/minilm", palettization: { method: "coreml-dkm", bits: 4, granularity: "per_grouped_channel", groupSize: 32 } });
    assert.equal(record.license.id, "apache-2.0");
    // The source is untouched and the output name cannot be reused.
    assert.equal(await readFile(join(h.source, "model.safetensors"), "utf8"), "weights");
    const again = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/minilm", name: "minilm 4bit", mode: "ptq", bits: 4, groupSize: 0, textPath: h.text });
    assert.equal(again.ok, false);
    assert.match(again.error!, /already exists/u);

    const perTensor = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/minilm", name: "minilm 2bit", mode: "ptq", bits: 2, groupSize: 0, textPath: h.text });
    const second = await waitForJob(h.supervisor, perTensor.jobId!);
    assert.equal(second.state, "completed", second.detail);
    const secondRecord = JSON.parse(await readFile(join(h.dataRoot, "models", "minilm-2bit", ".orvlet-model.json"), "utf8"));
    assert.deepEqual(secondRecord.derivedFrom.palettization, { method: "coreml-kmeans", bits: 2, granularity: "per_tensor" });
    assert.equal(secondRecord.derivedFrom.baseModel, "library/minilm");
  } finally {
    await h.supervisor.dispose();
  }
});

test("a worker failure fails the job with the worker's message and installs nothing", async () => {
  const h = await harness("failing", { palettize: "fail" });
  try {
    assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
    const started = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/minilm", name: "broken", mode: "ptq", bits: 4, groupSize: 16, textPath: h.text });
    assert.equal(started.ok, true, started.error);
    const job = await waitForJob(h.supervisor, started.jobId!);
    assert.equal(job.state, "failed");
    assert.match(job.detail ?? "", /Palettizing: RuntimeError: fake palettization failure/u);
    assert.equal(await stat(join(h.dataRoot, "models", "broken")).catch(() => "absent"), "absent");
  } finally {
    await h.supervisor.dispose();
  }
});

test("the add-on without coremltools refuses the job before any process starts", async () => {
  const h = await harness("no-coremltools", { coremltools: null });
  try {
    assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
    const refused = await h.supervisor.handle({ op: "palettizeCoreml", model: "library/minilm", name: "x", mode: "ptq", bits: 4, groupSize: 32, textPath: h.text });
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /needs coremltools/u);
    assert.equal((await h.supervisor.handle({ op: "state" })).state?.jobs.length, 0);
  } finally {
    await h.supervisor.dispose();
  }
});
