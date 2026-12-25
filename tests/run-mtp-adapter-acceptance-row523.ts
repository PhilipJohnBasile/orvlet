// Real product-path acceptance for row 523 (not part of the default test run; needs an MLX Python, the installed
// Qwen3.5 MTPLX checkpoint and a built Orvlet Engine).
//
//   pnpm exec tsx tests/run-mtp-adapter-acceptance-row523.ts <work-dir> <out-dir> <model dir> <python-with-mlx-lm> <engine binary>
//
// Main's TrainingSupervisor (the same path as the `trainAndExport` IPC handler) reviews and prepares a three-way
// dataset, admits the checkpoint, starts `startMtpAdapterTraining`, pauses at a step boundary, resumes from the MTP
// checkpoint and waits for the validated MTP library entry. The real Orvlet Engine then loads the same checkpoint
// with `mtpDepth: 2`, first without and then with `mtpAdapter`, and the script records whether greedy outputs stay
// identical and the MTP acceptance the engine reports. The dataset is text from this repository's own specs
// (Apache-2.0, Orvlet contributors).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TrainingJob } from "../packages/shared/src/train-and-export/index.ts";
import { MTP_DEFAULT_HYPERPARAMETERS } from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const [workArg, outArg, modelArg, python, engineBinary] = process.argv.slice(2);
if (!workArg || !outArg || !modelArg || !python || !engineBinary) throw new Error("usage: <work-dir> <out-dir> <model dir> <python> <engine binary>");
const work = resolve(workArg);
const out = resolve(outArg);
const modelPath = resolve(modelArg.replace(/^~/u, process.env.HOME ?? "~"));
mkdirSync(work, { recursive: true });
mkdirSync(out, { recursive: true });
const workerScript = resolve("packages/desktop/native/train-worker/orvlet_train.py");
const receipt: Record<string, unknown> = { row: 523, startedAt: new Date().toISOString(), modelPath, python };
const log = (entry: Record<string, unknown>) => console.log(`[row523] ${JSON.stringify(entry)}`);

// ── Dataset: paragraphs of this repository's specs, split into prompt (first half) and completion ──
const paragraphs: string[] = [];
for (const name of readdirSync(resolve("specs")).filter((file) => file.endsWith(".md")).sort()) {
  for (const block of readFileSync(resolve("specs", name), "utf8").split(/\n\s*\n/u)) {
    const text = block.replace(/\s+/gu, " ").trim();
    if (text.length > 240 && text.length < 900 && !text.startsWith("|") && !text.startsWith("```")) paragraphs.push(text);
  }
}
const unique = [...new Set(paragraphs)];
assert.ok(unique.length >= 140, `need 140 paragraphs, found ${unique.length}`);
const rows = (from: number, count: number) => unique.slice(from, from + count).map((text) => {
  const cut = text.lastIndexOf(" ", Math.floor(text.length / 2));
  return { prompt: `Continue this passage from the Orvlet specification:\n${text.slice(0, cut)}`, answer: text.slice(cut + 1) };
});
const splits = { train: rows(0, 100), valid: rows(100, 16), test: rows(116, 16) };
const sourcePaths: Record<string, string> = {};
for (const [split, entries] of Object.entries(splits)) {
  sourcePaths[split] = join(work, `mtp-${split}.json`);
  writeFileSync(sourcePaths[split]!, JSON.stringify(entries));
}

// ── The engine's catalog id for the checkpoint (the adapter binds to it) ──
const token = randomBytes(32).toString("hex");
const engineHome = join(work, "engine-home");
const dataRoot = join(work, "data-root");
const adaptersDirectory = join(dataRoot, "adapters");
mkdirSync(adaptersDirectory, { recursive: true });
let engine: Awaited<ReturnType<typeof startOrvletEngineProcess>> | undefined;
const startEngine = async () =>
  startOrvletEngineProcess({
    executablePath: engineBinary,
    token,
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home: engineHome, modelsDirectory: join(process.env.HOME!, ".orvlet", "models"), stateDirectory: join(engineHome, "state"), adaptersDirectory },
    logger: { info() {}, warn: (message: string) => console.warn(message) },
    startTimeoutMs: 60_000,
  });

let passed = false;
const supervisorHolder: { value?: ReturnType<typeof createTrainingSupervisor> } = {};
try {
  engine = await startEngine();
  const listed = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as Array<{ id: string; path?: string; format?: string }>;
  const catalog = listed.find((model) => model.path === modelPath || model.id.includes("Qwen3.5-4B-MTPLX-Optimized-Speed"));
  assert.ok(catalog, `the engine lists the MTPLX checkpoint: ${listed.map((model) => model.id).join(", ")}`);
  receipt.engineModel = catalog;
  await engine.stop();
  engine = undefined;

  // ── Main's training owner ──
  const models: OrvletEngineModel[] = [{ id: catalog.id, name: "Qwen3.5-4B MTPLX", source: "lmstudio", format: "mlx", path: modelPath, sizeBytes: 1, kind: "chat", readiness: "ready", quantization: "4bit" } as OrvletEngineModel];
  const supervisor = createTrainingSupervisor({
    dataRoot,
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
  supervisorHolder.value = supervisor;
  const jobOf = async (id: string) => (await supervisor.handle({ op: "state" })).state!.jobs.find((job) => job.id === id);
  const wait = async (id: string, states: readonly string[], predicate: (job: TrainingJob) => boolean = () => true, timeoutMs = 1_200_000): Promise<TrainingJob> => {
    const began = Date.now();
    for (;;) {
      const job = await jobOf(id);
      if (job && states.includes(job.state) && predicate(job)) return job;
      if (job && ["failed", "stopped", "completed"].includes(job.state) && !states.includes(job.state)) throw new Error(`job ${id} ${job.state}: ${job.detail ?? ""}`);
      if (Date.now() - began > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} ${job?.iteration ?? ""}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  const reviewed = await supervisor.handle({ op: "reviewDatasetAssembly", plan: {
    sources: (["train", "valid", "test"] as const).map((split) => ({ path: sourcePaths[split]!, split, mapping: { format: "completions" as const, prompt: "prompt", completion: "answer" } })),
    mode: "assigned", seed: 523, validPercent: 10, testPercent: 10, createMissingHoldouts: false, excludedRows: [],
  } });
  assert.equal(reviewed.assemblyReview?.ok, true, reviewed.error);
  const prepared = await supervisor.handle({ op: "prepareDatasetAssembly", reviewId: reviewed.assemblyReview!.id });
  assert.ok(prepared.preparedDataset, prepared.error);
  receipt.preparedDataset = prepared.preparedDataset;

  const plain = await supervisor.handle({ op: "startMtpAdapterTraining", model: catalog.id, preparedDatasetId: prepared.preparedDataset!.id, name: "x", hyperparameters: { ...MTP_DEFAULT_HYPERPARAMETERS, rank: 0 } as never });
  receipt.invalidHyperparametersRefused = plain.ok === false;
  const hyperparameters = { ...MTP_DEFAULT_HYPERPARAMETERS, iterations: 100, saveEvery: 25, stepsPerEval: 25, seed: 523 };
  const started = await supervisor.handle({ op: "startMtpAdapterTraining", model: catalog.id, preparedDatasetId: prepared.preparedDataset!.id, name: "mtp-head-specs", hyperparameters });
  assert.equal(started.ok, true, started.error);
  const jobId = started.jobId!;
  await wait(jobId, ["running"], (job) => (job.iteration ?? 0) >= 30);
  assert.equal((await supervisor.handle({ op: "pause", jobId })).ok, true);
  const paused = await wait(jobId, ["paused"]);
  log({ check: "paused", iteration: paused.iteration, lastCheckpoint: paused.lastCheckpoint, trainable: paused.mtpTraining });
  assert.equal((await supervisor.handle({ op: "resume", jobId })).ok, true);
  const done = await wait(jobId, ["completed"]);
  const state = (await supervisor.handle({ op: "state" })).state!;
  const view = state.mtpAdapters?.find((item) => item.record.id === jobId);
  assert.ok(view, "the completed job is recorded as an MTP adapter");
  assert.equal(state.adapters.some((item) => item.record.id === jobId), false, "not listed as an ordinary adapter");
  receipt.job = { id: jobId, pausedAtIteration: paused.iteration, pausedCheckpoint: paused.lastCheckpoint, resume: done.resume ?? null, iteration: done.iteration, trainLoss: done.trainLoss, validLoss: done.validLoss, mtpTraining: done.mtpTraining, detail: done.detail, peakMemoryBytes: done.peakMemoryBytes ?? null };
  receipt.mtpAdapterRecord = view.record;
  log({ check: "recorded", record: view.record });
  copyFileSync(join(view.path, "orvlet-mtp-adapter.json"), join(out, "orvlet-mtp-adapter.json"));
  copyFileSync(join(view.path, ".orvlet-mtp-adapter-record.json"), join(out, "orvlet-mtp-adapter-record.json"));
  writeFileSync(join(out, "worker.log"), readFileSync(join(dataRoot, "training", "jobs", jobId, "worker.log"), "utf8"));
  await supervisor.dispose();
  supervisorHolder.value = undefined;

  // ── Engine: load with mtpDepth 2, without and with the recorded MTP adapter ──
  engine = await startEngine();
  const prompts = splits.test.slice(0, 6).map((entry) => entry.prompt);
  const results: Record<string, unknown> = {};
  for (const mode of ["base", "adapter"] as const) {
    const loaded = await engine.request("load", { model: catalog.id, contextTokens: 4096, mtpDepth: 2, ...(mode === "adapter" ? { mtpAdapter: jobId } : {}) }, { timeoutMs: 600_000 });
    const outputs: string[] = [];
    const usage: unknown[] = [];
    for (const prompt of prompts) {
      const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: catalog.id, messages: [{ role: "user", content: prompt }], max_tokens: 64, temperature: 0, chat_template_kwargs: { enable_thinking: false } }),
      });
      const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }>; error?: unknown; usage?: unknown; orvlet?: unknown; timings?: unknown };
      usage.push({ usage: body.usage ?? null, orvlet: body.orvlet ?? null, timings: body.timings ?? null });
      if (!response.ok) throw new Error(`chat ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
      outputs.push(body.choices?.[0]?.message?.content ?? "");
    }
    const status = (await engine.request("status", {}, { timeoutMs: 30_000 }).catch((error: unknown) => ({ error: String(error) }))) as Record<string, unknown>;
    results[mode] = { loaded, outputs, usage, status };
    await engine.request("unload", {}, { timeoutMs: 60_000 }).catch(() => undefined);
  }
  writeFileSync(join(out, "engine-results.json"), `${JSON.stringify(results, null, 2)}\n`);
  const base = results.base as { outputs: string[] };
  const adapted = results.adapter as { outputs: string[] };
  receipt.engine = { prompts: prompts.length, identicalGreedyOutputs: base.outputs.filter((text, index) => text === adapted.outputs[index]).length };
  log({ check: "engine", ...(receipt.engine as object) });
  // A refused mismatch: the adapter cannot load without an MTP depth.
  const refused = await engine.request("load", { model: catalog.id, contextTokens: 4096, mtpAdapter: jobId }, { timeoutMs: 120_000 }).then(() => null, (error: unknown) => String(error));
  receipt.engineRefusesAdapterWithoutDepth = refused;
  assert.ok(refused, "the engine refuses mtpAdapter without mtpDepth");
  await engine.stop();
  engine = undefined;
  passed = true;
} catch (error) {
  receipt.error = error instanceof Error ? error.stack ?? error.message : String(error);
  log({ error: receipt.error });
} finally {
  await engine?.stop().catch(() => undefined);
  await supervisorHolder.value?.dispose();
  receipt.passed = passed;
  receipt.finishedAt = new Date().toISOString();
  writeFileSync(join(out, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
}
process.exit(passed ? 0 : 1);
