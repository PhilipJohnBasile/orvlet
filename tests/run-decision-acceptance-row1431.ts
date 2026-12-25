// Real product-path acceptance for row 1431 (not part of the default test run; needs an MLX Python, a local
// MLX text model and a built Orvlet Engine).
//
//   pnpm exec tsx tests/run-decision-acceptance-row1431.ts <work-dir> <out-dir> <model dir> <python-with-mlx-lm> <engine binary>
//
// Everything Main does goes through createTrainingSupervisor with the real train worker, the real Python and the
// real model, the same path as the `trainAndExport` IPC handler: review and prepare a three-way dataset, start a
// `method: "decision"` job with a recorded provenance declaration, pause it at a step boundary, resume it, and wait
// for the recorded adapter. Then the frozen adapter is loaded by the real Orvlet Engine through its `adapter` load
// setting and scored through `POST /v1/systemone` (batched candidate logits) on validation prompts, compared with an
// independent mlx-lm reload of the same adapter file, and finally `orvlet_decision_eval_row1431.py --frozen` reads the
// protected test split exactly once. The labels are a rule-generated fixture authored for this test, not human ratings.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { presetHyperparameters, type TrainingJob } from "../packages/shared/src/train-and-export/index.ts";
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
const workerDir = resolve("packages/desktop/native/train-worker");
const workerScript = join(workerDir, "orvlet_train.py");
let MODEL_ID = "mlx-community/Qwen3-0.6B-4bit";
const receipt: Record<string, unknown> = { row: 1431, startedAt: new Date().toISOString(), model: MODEL_ID, modelPath, python };
const log = (entry: Record<string, unknown>) => console.log(`[row1431] ${JSON.stringify(entry)}`);

// ── Fixture: a rule-labelled download-policy task (authored as test data; not human ratings) ──
const PROMPT_START = "Decide each question using the supplied state. Reply with only the letter of the best option.\n<state>\n";
const QUESTION = "Should Orvlet start this model download now?";
const CRITERIA: Array<[string, string]> = [
  ["start", "Start the download now"],
  ["wait", "Wait until the network is not metered"],
  ["refuse", "Refuse because the disk does not have room"],
];
function state(free: number, size: number, metered: boolean): string {
  return `Free disk space: ${free} GB. Download size: ${size} GB. Network: ${metered ? "metered mobile hotspot" : "unmetered home Wi-Fi"}.`;
}
function prompt(text: string): string {
  const options = CRITERIA.map(([key, description], index) => `${"ABC"[index]}: ${key} — ${description}`).join("\n");
  return `${PROMPT_START}${text}\n</state>\n<question>\n${QUESTION}\n</question>\n<options>\n${options}\n</options>\nAnswer: `;
}
function label(free: number, size: number, metered: boolean): string {
  if (size > free) return "C";
  return metered ? "B" : "A";
}
let seed = 1431;
const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
const seen = new Set<string>();
function rows(count: number) {
  const result: Array<{ state: string; prompt: string; answer: string }> = [];
  while (result.length < count) {
    const free = 1 + Math.floor(random() * 200);
    const size = 1 + Math.floor(random() * 120);
    const metered = random() < 0.4;
    const text = state(free, size, metered);
    if (seen.has(text)) continue;
    seen.add(text);
    result.push({ state: text, prompt: prompt(text), answer: label(free, size, metered) });
  }
  return result;
}
const splits = { train: rows(160), valid: rows(24), test: rows(48) };
const sourcePaths: Record<string, string> = {};
for (const [split, entries] of Object.entries(splits)) {
  const path = join(work, `decision-${split}.json`);
  writeFileSync(path, JSON.stringify(entries.map((entry) => ({ prompt: entry.prompt, answer: entry.answer }))));
  sourcePaths[split] = path;
}
const counts = (entries: Array<{ answer: string }>) => Object.fromEntries(["A", "B", "C"].map((letter) => [letter, entries.filter((entry) => entry.answer === letter).length]));
receipt.fixture = {
  task: "download policy (rule labelled: size > free -> refuse, else metered -> wait, else start)",
  rows: { train: splits.train.length, valid: splits.valid.length, test: splits.test.length },
  labelCounts: { train: counts(splits.train), valid: counts(splits.valid), test: counts(splits.test) },
  sourceSHA256: Object.fromEntries(Object.entries(sourcePaths).map(([split, path]) => [split, createHash("sha256").update(readFileSync(path)).digest("hex")])),
};
for (const [split, path] of Object.entries(sourcePaths)) copyFileSync(path, join(out, `fixture-${split}.json`));

// ── The engine's catalog id for the base (the Model library's id, which adapters bind to) ──
const dataRoot = join(work, "data-root");
const adaptersDirectory = join(dataRoot, "adapters");
mkdirSync(adaptersDirectory, { recursive: true });
const token = randomBytes(32).toString("hex");
const engineHome = join(work, "engine-home");
mkdirSync(engineHome, { recursive: true });
let engine: Awaited<ReturnType<typeof startOrvletEngineProcess>> | undefined = await startOrvletEngineProcess({
  executablePath: engineBinary,
  token,
  engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home: engineHome, modelsDirectory: join(process.env.HOME!, ".orvlet", "models"), stateDirectory: join(engineHome, "state"), adaptersDirectory },
  logger: { info() {}, warn: (message: string) => console.warn(message) },
  startTimeoutMs: 60_000,
});
const listedModels = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as Array<{ id: string; path?: string }>;
const catalogModel = listedModels.find((model) => model.path === modelPath || model.id.endsWith("Qwen3-0.6B-4bit"));
if (!catalogModel) throw new Error(`The engine does not list ${modelPath}: ${listedModels.map((model) => model.id).join(", ")}`);
MODEL_ID = catalogModel.id;
receipt.model = MODEL_ID;

// ── Main's training owner ──
const models: OrvletEngineModel[] = [{
  id: MODEL_ID, name: "Qwen3-0.6B-4bit", source: "lmstudio", format: "mlx", path: modelPath, sizeBytes: 1, kind: "chat", readiness: "ready", quantization: "4bit",
  license: { id: "apache-2.0", name: "Apache 2.0", category: "permissive", requiresAcceptance: false, summary: "Qwen3-0.6B is released under Apache 2.0." },
} as OrvletEngineModel];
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
const jobOf = async (id: string) => (await supervisor.handle({ op: "state" })).state!.jobs.find((job) => job.id === id);
async function wait(id: string, states: readonly string[], predicate: (job: TrainingJob) => boolean = () => true, timeoutMs = 1_500_000): Promise<TrainingJob> {
  const began = Date.now();
  for (;;) {
    const job = await jobOf(id);
    if (job && states.includes(job.state) && predicate(job)) return job;
    if (job && ["failed", "stopped", "completed"].includes(job.state) && !states.includes(job.state)) throw new Error(`job ${id} ${job.state}: ${job.error ?? job.detail ?? ""}`);
    if (Date.now() - began > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} ${job?.iteration ?? ""}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

let passed = false;
try {
  const used = await supervisor.handle({ op: "usePython", path: python });
  assert.equal(used.ok, true, used.error);
  const reviewed = await supervisor.handle({ op: "reviewDatasetAssembly", plan: {
    sources: (["train", "valid", "test"] as const).map((split) => ({ path: sourcePaths[split]!, split, mapping: { format: "completions" as const, prompt: "prompt", completion: "answer" } })),
    mode: "assigned", seed: 1431, validPercent: 10, testPercent: 10, createMissingHoldouts: false, excludedRows: [],
  } });
  assert.equal(reviewed.assemblyReview?.ok, true, reviewed.error ?? JSON.stringify(reviewed.assemblyReview?.problems));
  const prepared = await supervisor.handle({ op: "prepareDatasetAssembly", reviewId: reviewed.assemblyReview!.id });
  assert.ok(prepared.preparedDataset, prepared.error);
  receipt.preparedDataset = prepared.preparedDataset;
  log({ check: "prepared", ...prepared.preparedDataset });

  const hyperparameters = { ...presetHyperparameters("quick"), method: "decision" as const, decisionBrierCoefficient: 0.5, iterations: 200, saveEvery: 50, stepsPerEval: 50, batchSize: 8, learningRate: 2e-4, numLayers: 8, maxSequenceLength: 512, seed: 1431 };
  const provenance = {
    rightsBasis: "owned" as const,
    labelSource: "Rule-generated download-policy fixture (tests/run-decision-acceptance-row1431.ts)",
    labelOwner: "Orvlet contributors",
    labelMethod: "Deterministic rule authored as test data; not human ratings",
    rightsConfirmed: true as const,
    noJevOutputs: true as const,
  };
  const refused = await supervisor.handle({ op: "startTraining", model: MODEL_ID, preparedDatasetId: prepared.preparedDataset!.id, name: "decision-refused", hyperparameters });
  assert.equal(refused.ok, false, "decision training without provenance must be refused");
  receipt.refusedWithoutProvenance = refused.error;
  const started = await supervisor.handle({ op: "startTraining", model: MODEL_ID, preparedDatasetId: prepared.preparedDataset!.id, name: "download-policy-decision", hyperparameters, decisionProvenance: provenance });
  assert.equal(started.ok, true, started.error);
  const jobId = started.jobId!;
  const running = await wait(jobId, ["running"], (job) => (job.iteration ?? 0) >= 10);
  const paused = await supervisor.handle({ op: "pause", jobId });
  assert.equal(paused.ok, true, paused.error);
  const atPause = await wait(jobId, ["paused"]);
  log({ check: "paused", iteration: atPause.iteration, lastCheckpoint: atPause.lastCheckpoint, runningIteration: running.iteration });
  const resumed = await supervisor.handle({ op: "resume", jobId });
  assert.equal(resumed.ok, true, resumed.error);
  const done = await wait(jobId, ["completed"]);
  receipt.job = { id: jobId, pausedAtIteration: atPause.iteration, pausedCheckpoint: atPause.lastCheckpoint, resume: done.resume ?? null, finalState: done.state, attempt: done.attempt, iteration: done.iteration, iterations: done.iterations, trainLoss: done.trainLoss, validLoss: done.validLoss, trainingMode: done.trainingMode ?? null, dataset: done.dataset ?? null, trainedSeconds: done.trainedSeconds ?? null, peakMemoryBytes: done.peakMemoryBytes ?? null };
  const state = (await supervisor.handle({ op: "state" })).state!;
  const adapter = state.adapters.find((view) => view.record.id === jobId);
  assert.ok(adapter, "the completed job is recorded in the adapter library");
  receipt.adapterRecord = adapter.record;
  log({ check: "completed", adapter: adapter.record.id, sha: adapter.record.adapterSHA256, finalTrainLoss: adapter.record.finalTrainLoss, finalValidLoss: adapter.record.finalValidLoss });
  assert.equal(adapter.record.decision?.preparedManifestSHA256, prepared.preparedDataset!.manifestSHA256);
  const adapterDirectory = join(adaptersDirectory, jobId);
  const jobData = join(dataRoot, "training", "jobs", jobId, "data");
  const workerLog = (() => { try { return readFileSync(join(dataRoot, "training", "jobs", jobId, "worker.log"), "utf8"); } catch { return null; } })();
  if (workerLog) writeFileSync(join(out, "worker.log"), workerLog);

  // ── Reload: an independent mlx-lm reload of the adapter file vs the base, on validation prompts only ──
  const probe = splits.valid.slice(0, 12);
  writeFileSync(join(work, "probe.json"), JSON.stringify(probe.map((entry) => ({ prompt: entry.prompt, completion: entry.answer }))));
  const reloadScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(workerDir)})
from orvlet_decision import _encoded_rows, _candidate_probabilities
from mlx_lm.utils import load
import mlx.core as mx
rows = [ {"prompt": r["prompt"], "answer": r["completion"], "labels": ("A","B","C")} for r in json.load(open(${JSON.stringify(join(work, "probe.json"))})) ]
out = {}
for name, adapter in (("base", None), ("adapter", ${JSON.stringify(adapterDirectory)})):
    model, tok = load(${JSON.stringify(modelPath)}, adapter_path=adapter, tokenizer_config={"trust_remote_code": False})
    probs, targets = _candidate_probabilities(model, _encoded_rows(rows, tok, 4096), mx)
    out[name] = [[float(x) for x in p] for p in probs]
    out["targets"] = list(targets)
    del model; mx.clear_cache()
print(json.dumps(out))
`;
  const reload = spawnSync(python, ["-I", "-c", reloadScript], { encoding: "utf8", env: { HOME: process.env.HOME, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" }, maxBuffer: 64 * 1024 * 1024 });
  if (reload.status !== 0) throw new Error(`mlx-lm reload failed: ${reload.stderr.slice(-2000)}`);
  const reloaded = JSON.parse(reload.stdout.trim().split("\n").pop()!) as { base: number[][]; adapter: number[][]; targets: number[] };

  // ── Engine: the same adapter as a load setting, scored through POST /v1/systemone ──
  const engineModel = MODEL_ID;
  const score = async (entry: (typeof probe)[number]) => {
    const response = await fetch(`http://127.0.0.1:${engine!.port}/v1/systemone`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: engineModel, state: entry.state, scoring: "batched_candidate_logits", questions: { download: { type: "choice", instructions: QUESTION, criteria: Object.fromEntries(CRITERIA) } } }),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new Error(`systemone ${response.status}: ${JSON.stringify(body)}`);
    return body;
  };
  const engineScores: Record<string, unknown[]> = {};
  for (const mode of ["base", "adapter"] as const) {
    await engine!.request("load", { model: engineModel, contextTokens: 4096, ...(mode === "adapter" ? { adapter: jobId } : {}) }, { timeoutMs: 300_000 });
    engineScores[mode] = [];
    for (const entry of probe) engineScores[mode]!.push(await score(entry));
    await engine!.request("unload", {}, { timeoutMs: 60_000 }).catch(() => undefined);
  }
  writeFileSync(join(out, "systemone-responses.json"), `${JSON.stringify(engineScores, null, 2)}\n`);
  // The response keys probabilities by criterion; candidate order is the request's (A start, B wait, C refuse).
  const probabilitiesOf = (body: Record<string, unknown>): number[] | null => {
    const probabilities = (body as { answers?: { download?: { probabilities?: Record<string, number> } } }).answers?.download?.probabilities;
    if (!probabilities) return null;
    const vector = CRITERIA.map(([key]) => probabilities[key]);
    return vector.every((value): value is number => typeof value === "number") ? vector : null;
  };
  let maxDelta = 0;
  let engineAdapterCorrect = 0;
  let engineBaseCorrect = 0;
  let baseAdapterDelta = 0;
  for (const [index, entry] of probe.entries()) {
    const engineAdapter = probabilitiesOf(engineScores.adapter![index] as Record<string, unknown>);
    const engineBase = probabilitiesOf(engineScores.base![index] as Record<string, unknown>);
    assert.ok(engineAdapter && engineBase, `systemone returned a 3-way distribution: ${JSON.stringify(engineScores.adapter![index]).slice(0, 400)}`);
    for (let k = 0; k < 3; k += 1) {
      maxDelta = Math.max(maxDelta, Math.abs(engineAdapter[k]! - reloaded.adapter[index]![k]!));
      baseAdapterDelta = Math.max(baseAdapterDelta, Math.abs(engineAdapter[k]! - engineBase[k]!));
    }
    const argmax = (vector: number[]) => vector.indexOf(Math.max(...vector));
    if ("ABC"[argmax(engineAdapter)] === entry.answer) engineAdapterCorrect += 1;
    if ("ABC"[argmax(engineBase)] === entry.answer) engineBaseCorrect += 1;
  }
  receipt.reload = {
    probe: `${probe.length} validation prompts (the protected test split is not opened here)`,
    maxProbabilityDeltaEngineAdapterVsMlxLmReload: maxDelta,
    maxProbabilityDeltaEngineAdapterVsEngineBase: baseAdapterDelta,
    engineAdapterCorrect, engineBaseCorrect,
  };
  log({ check: "reload", ...(receipt.reload as object) });
  assert.ok(maxDelta < 0.05, `the engine-loaded adapter matches the mlx-lm reload (max probability delta ${maxDelta})`);
  assert.ok(baseAdapterDelta > 0.05, "the adapter changes the engine's candidate distribution");
  await engine!.stop();
  engine = undefined;

  // ── One-shot protected-test evaluation of the frozen base and reloaded adapter ──
  const evaluation = spawnSync(python, ["-E", "-s", "-B", join(workerDir, "orvlet_decision_eval_row1431.py"), "--frozen", "--base-model-id", MODEL_ID, "--model-path", modelPath, "--adapter-directory", adapterDirectory, "--prepared-dataset", jobData], {
    encoding: "utf8", cwd: workerDir, env: { HOME: process.env.HOME, PYTHONPATH: workerDir }, maxBuffer: 16 * 1024 * 1024,
  });
  writeFileSync(join(out, "holdout-eval.stderr.log"), evaluation.stderr);
  if (evaluation.status !== 0) throw new Error(`holdout evaluation failed (${evaluation.status}): ${evaluation.stderr.slice(-2000)}`);
  const report = JSON.parse(evaluation.stdout.trim().split("\n").pop()!);
  writeFileSync(join(out, "holdout-quality-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  receipt.holdout = report;
  log({ check: "holdout", examples: report.examples, base: report.base, adapter: report.adapter });
  const again = spawnSync(python, ["-E", "-s", "-B", join(workerDir, "orvlet_decision_eval_row1431.py"), "--frozen", "--base-model-id", MODEL_ID, "--model-path", modelPath, "--adapter-directory", adapterDirectory, "--prepared-dataset", jobData], {
    encoding: "utf8", cwd: workerDir, env: { HOME: process.env.HOME, PYTHONPATH: workerDir },
  });
  receipt.secondEvaluation = { exitCode: again.status, stderr: again.stderr.trim().slice(-300) };
  assert.notEqual(again.status, 0, "a second evaluation of the consumed holdout is refused");
  copyFileSync(join(adapterDirectory, ".orvlet-adapter.json"), join(out, "orvlet-adapter.json"));
  copyFileSync(join(jobData, "dataset-manifest.json"), join(out, "dataset-manifest.json"));
  passed = true;
} catch (error) {
  receipt.error = error instanceof Error ? error.message : String(error);
  log({ error: receipt.error });
} finally {
  await engine?.stop().catch(() => undefined);
  await supervisor.dispose();
  receipt.passed = passed;
  receipt.finishedAt = new Date().toISOString();
  writeFileSync(join(out, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
}
execFileSync("true");
process.exit(passed ? 0 : 1);
