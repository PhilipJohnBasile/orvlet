// Run with: pnpm exec tsx --test tests/train-vlm-grpo-row1635.test.ts
// specs/train-vlm-grpo-row-1635.md: the shared GRPO vision-language contract (admission, report
// consistency) and Main's supervisor/runner driving `vlm-grpo-train` then `vlm-grpo-evaluate` through
// a fake interpreter (no model, no MLX, no network): refusal before spawning, train then independent
// evaluation, a report that disagrees with itself, Resume rerunning the GRPO request.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after } from "node:test";
import {
  admitVisionLanguageGrpo,
  parseVlmGrpoEvaluationReport,
  trainingRequestSchema,
  VLM_GRPO_DEFAULT_HYPERPARAMETERS,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-vlm-grpo-"));
after(() => rm(root, { recursive: true, force: true }));
const license = { spdx: "orvlet-generated-fixture", source: "generated" };
const jsonl = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const question = (id: string, extra: Record<string, unknown> = {}) => ({ id, modality: "image-text", image: "images/a.png", prompt: "How many?", answer: "3", license, ...extra });
const smolvlm = { modelType: "smolvlm", hasVisionConfig: true, hasImageToken: true, hasChatTemplate: true, presentFiles: ["config.json", "tokenizer.json", "tokenizer_config.json", "preprocessor_config.json"] };

test("shared admission: GRPO qualification is its own list; records need an image and a verifiable answer", () => {
  const ok = admitVisionLanguageGrpo({ model: smolvlm, hyperparameters: VLM_GRPO_DEFAULT_HYPERPARAMETERS, trainRecords: [question("t1"), question("t2")], evalRecords: [question("e1")] });
  assert.equal(ok.admitted, true, JSON.stringify(ok.rejections));
  const codes = (result: { rejections: readonly { code: string }[] }) => [...new Set(result.rejections.map((r) => r.code))].sort();
  assert.deepEqual(codes(admitVisionLanguageGrpo({ model: { ...smolvlm, modelType: "qwen3_vl" }, hyperparameters: VLM_GRPO_DEFAULT_HYPERPARAMETERS, trainRecords: [question("t1"), question("t2")], evalRecords: [question("e1")] })), ["unsupported-architecture"]);
  assert.deepEqual(codes(admitVisionLanguageGrpo({ model: { ...smolvlm, hasVisionConfig: false }, hyperparameters: VLM_GRPO_DEFAULT_HYPERPARAMETERS, trainRecords: [question("t1"), question("t2")], evalRecords: [question("e1")] })), ["not-vision-language"]);
  const mixed = admitVisionLanguageGrpo({
    model: smolvlm,
    hyperparameters: { ...VLM_GRPO_DEFAULT_HYPERPARAMETERS, groupSize: 1 },
    trainRecords: [question("t1", { modality: "text" }), question("t2", { license: { spdx: "proprietary", source: "x" } }), question("t3", { answer: "  " })],
    evalRecords: [question("t1")],
  });
  assert.deepEqual(codes(mixed), ["invalid-dataset", "invalid-hyperparameters", "modality-mismatch", "unlicensed-data"]);
  const small = admitVisionLanguageGrpo({ model: smolvlm, hyperparameters: { ...VLM_GRPO_DEFAULT_HYPERPARAMETERS, batchSize: 4 }, trainRecords: [question("t1")], evalRecords: [question("e1")] });
  assert.match(small.rejections.map((r) => r.message).join(" "), /full batch/u);
});

test("shared report parsing recomputes the gain and refuses a report that disagrees with itself", () => {
  const sha = "c".repeat(64);
  const report = {
    protocol: 1, method: "grpo", modelType: "smolvlm", adapterSha256: sha, frozenVisionDigest: sha, processorSha256: sha, evaluationDatasetSha256: sha,
    thresholds: { heldOutRewardGain: 0.1 },
    base: { examples: 10, rewardSum: 2, meanReward: 0.2 }, adapter: { examples: 10, rewardSum: 5, meanReward: 0.5 },
    deltas: { heldOutRewardGain: 0.3 },
    checks: { heldOutRewardGain: true, chatAnswered: true, allIterationsCompleted: true, appliedUpdates: true },
    training: { completedIterations: 4, requestedIterations: 4, appliedUpdates: 3, skippedBatches: 1, trainRewardFirst: 0.25, trainRewardLast: 0.5 },
    chat: { id: "e", question: "q", answer: "3", expected: "3", correct: true },
    passed: true,
    reload: { adapterTensorsCompared: 5, visionDigestEqual: true },
  };
  assert.equal(parseVlmGrpoEvaluationReport(report).passed, true);
  assert.throws(() => parseVlmGrpoEvaluationReport({ ...report, deltas: { heldOutRewardGain: 0.9 } }), /disagrees/u);
  assert.throws(() => parseVlmGrpoEvaluationReport({ ...report, adapter: { examples: 10, rewardSum: 2, meanReward: 0.25 } }), /disagrees/u);
  assert.throws(() => parseVlmGrpoEvaluationReport({ ...report, chat: { ...report.chat, answer: " " } }), /disagrees/u);
  assert.throws(() => parseVlmGrpoEvaluationReport({ ...report, passed: false }), /disagrees/u);
  assert.throws(() => parseVlmGrpoEvaluationReport({ ...report, extra: 1 }));
  assert.equal(trainingRequestSchema.safeParse({ op: "startVisionLanguageGrpoTraining", model: "m", datasetDirectory: "/d", name: "n", hyperparameters: { ...VLM_GRPO_DEFAULT_HYPERPARAMETERS, temperature: 5 } }).success, false);
});

async function fakePython(folder: string, mode: Record<string, unknown>): Promise<string> {
  await mkdir(folder, { recursive: true });
  const source = await readFile(new URL("./fixtures/fake-vlm-python.mjs", import.meta.url), "utf8");
  const path = join(folder, "python3");
  await writeFile(path, `#!${process.execPath}\n${source}`);
  await chmod(path, 0o755);
  await writeFile(join(folder, "fake-vlm-python.mode.json"), JSON.stringify(mode));
  return path;
}

async function harness(name: string, mode: Record<string, unknown> = {}, options: { modelType?: string } = {}) {
  const base = join(root, name);
  const dataRoot = join(base, "data");
  const modelFolder = join(base, "model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({ model_type: options.modelType ?? "smolvlm", vision_config: {}, image_token_id: 49190 }));
  for (const file of ["tokenizer.json", "tokenizer_config.json", "preprocessor_config.json", "chat_template.json", "model.safetensors"]) await writeFile(join(modelFolder, file), "x");
  const datasetDirectory = join(base, "dataset");
  await mkdir(join(datasetDirectory, "images"), { recursive: true });
  await writeFile(join(datasetDirectory, "train.jsonl"), jsonl([question("t1"), question("t2"), question("t3")]));
  await writeFile(join(datasetDirectory, "eval.jsonl"), jsonl([question("e1")]));
  const python = await fakePython(join(base, "py"), mode);
  const worker = join(base, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const models: OrvletEngineModel[] = [{ id: "orvlet/smolvlm", name: "smolvlm", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 10, kind: "chat", readiness: "", quantization: "bf16" } as OrvletEngineModel];
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env, logger: { info: () => {}, warn: () => {} },
    models: async () => models, modelsDirectory: async () => join(dataRoot, "models"), networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [], sampleAvailableMemory: async () => 50,
  });
  const hp = { ...VLM_GRPO_DEFAULT_HYPERPARAMETERS, iterations: 4 };
  const start = () => supervisor.handle({ op: "startVisionLanguageGrpoTraining", model: "orvlet/smolvlm", datasetDirectory, name: "counting", hyperparameters: hp });
  const job = async (id: string) => (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id);
  const wait = async (id: string, states: readonly string[], timeoutMs = 20_000) => {
    const started = Date.now();
    for (;;) {
      const current = await job(id);
      if (current && states.includes(current.state)) return current;
      if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${current?.state} (${current?.step ?? ""} ${current?.detail ?? ""})`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const jobFile = (id: string, file: string) => join(dataRoot, "training", "jobs", id, file);
  return { supervisor, python, start, wait, jobFile };
}

test("refuses before spawning: a model without GRPO qualification", async () => {
  const h = await harness("refuse", {}, { modelType: "qwen3_vl" });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const refused = await h.start();
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /unsupported-architecture/u);
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.length, 0, "a refused request leaves no job");
  await h.supervisor.dispose();
});

test("trains with vlm-grpo-train, evaluates with vlm-grpo-evaluate in a second process and keeps the reward summary", async () => {
  const h = await harness("happy", { stepMs: 20 });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const started = await h.start();
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  const done: TrainingJob = await h.wait(id, ["completed", "failed"]);
  assert.equal(done.state, "completed", done.detail);
  assert.equal(done.kind, "vlm");
  assert.equal(done.visionLanguage, undefined, "no SFT summary on a GRPO job");
  assert.equal(done.visionLanguageGrpo?.passed, true);
  assert.equal(done.visionLanguageGrpo?.adapter.rewardSum, 15);
  assert.equal(done.visionLanguageGrpo?.chatAnswer, "3");
  assert.match(done.detail!, /held-out reward 20% to 50%/u);
  const trained = JSON.parse(await readFile(h.jobFile(id, "fake-vlm-grpo-train-last-job.json"), "utf8"));
  assert.equal(trained.hyperparameters.groupSize, 4);
  assert.equal(JSON.parse(await readFile(h.jobFile(id, "vlm-request.json"), "utf8")).method, "grpo");
  assert.equal((await readFile(h.jobFile(id, "fake-vlm-grpo-evaluate-attempts.txt"), "utf8")).length, 1);
  await assert.rejects(readFile(h.jobFile(id, "fake-vlm-train-attempts.txt"), "utf8"), "the SFT subcommand never ran");
  // The engine's record for `load {model, adapter}` (image chat with the adapter, no fused copy).
  const adapterFolder = done.outputPath!;
  const record = JSON.parse(await readFile(join(adapterFolder, ".orvlet-vlm-adapter.json"), "utf8"));
  const weights = await readFile(join(adapterFolder, "adapters.safetensors"));
  assert.deepEqual(
    { format: record.format, version: record.version, id: record.id, baseModel: record.baseModel, method: record.method, evaluationPassed: record.evaluationPassed },
    { format: "orvlet.vlm-adapter", version: 1, id, baseModel: "orvlet/smolvlm", method: "grpo", evaluationPassed: true },
  );
  assert.equal(record.adapterSHA256, createHash("sha256").update(weights).digest("hex"));
  assert.equal(basename(adapterFolder), id, "the adapter id is the folder name the engine resolves");

  // Resume of a finished job is refused; removing it and resuming a stopped one reruns the GRPO request.
  await h.supervisor.dispose();
});

test("a report that disagrees with itself fails the job instead of showing success; a failing gain is not passed", async () => {
  const tampered = await harness("tampered", { evaluation: "tampered" });
  await tampered.supervisor.handle({ op: "usePython", path: tampered.python });
  const id = (await tampered.start()).jobId!;
  const failed = await tampered.wait(id, ["failed", "completed"]);
  assert.equal(failed.state, "failed");
  assert.match(failed.detail ?? failed.error ?? "", /disagrees/u);
  const tamperedFolder = join(root, "tampered", "data", "adapters", id);
  assert.ok((await readFile(join(tamperedFolder, "adapters.safetensors"))).length > 0, "the trained weights are there");
  await assert.rejects(readFile(join(tamperedFolder, ".orvlet-vlm-adapter.json"), "utf8"), "a failed job's adapter is never loadable in the engine");
  await tampered.supervisor.dispose();

  const weak = await harness("weak", { evaluation: "fail" });
  await weak.supervisor.handle({ op: "usePython", path: weak.python });
  const weakId = (await weak.start()).jobId!;
  const done = await weak.wait(weakId, ["completed", "failed"]);
  assert.equal(done.state, "completed");
  assert.equal(done.visionLanguageGrpo?.passed, false);
  assert.match(done.detail!, /did NOT pass: heldOutRewardGain/u);
  await weak.supervisor.dispose();
});

test("Resume of a failed GRPO job reruns vlm-grpo-train from iteration 0 with the saved request", async () => {
  const h = await harness("resume", { evaluation: "tampered" });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const id = (await h.start()).jobId!;
  await h.wait(id, ["failed"]);
  await writeFile(join(join(root, "resume", "py"), "fake-vlm-python.mode.json"), JSON.stringify({}));
  const resumed = await h.supervisor.handle({ op: "resume", jobId: id });
  assert.equal(resumed.ok, true, resumed.error);
  const done = await h.wait(id, ["completed"]);
  assert.equal(done.attempt, 2);
  assert.equal(done.visionLanguageGrpo?.passed, true);
  assert.equal((await readFile(h.jobFile(id, "fake-vlm-grpo-train-attempts.txt"), "utf8")).length, 2);
  await h.supervisor.dispose();
});

test("shared admission: one to four images, the four reward kinds, and script rewards need a reward script", () => {
  const records = [
    question("t1", { image: undefined, images: ["images/a.png", "images/b.png"], reward: { type: "regex", pattern: "3\\.?" } }),
    question("t2", { answer: '{"count": 3}', reward: { type: "json", fields: ["count"] } }),
    question("t3", { reward: { type: "script" } }),
    question("t4", { reward: { type: "exact" } }),
  ];
  const base = { model: smolvlm, hyperparameters: VLM_GRPO_DEFAULT_HYPERPARAMETERS, trainRecords: records, evalRecords: [question("e1")] };
  const ok = admitVisionLanguageGrpo({ ...base, rewardScript: "reward.py" });
  assert.equal(ok.admitted, true, JSON.stringify(ok.rejections));
  const messages = (result: { rejections: readonly { message: string }[] }) => result.rejections.map((r) => r.message).join(" | ");
  assert.match(messages(admitVisionLanguageGrpo(base)), /no reward script was chosen/u);
  assert.match(messages(admitVisionLanguageGrpo({ ...base, rewardScript: "../reward.py" })), /\.py file name inside the dataset folder/u);
  const bad = (extra: Record<string, unknown>) => messages(admitVisionLanguageGrpo({ ...base, rewardScript: "reward.py", trainRecords: [question("x1", extra), question("x2")] }));
  assert.match(bad({ images: ["images/a.png"] }), /both image and images/u);
  assert.match(bad({ image: undefined, images: Array(5).fill("images/a.png") }), /one to 4 images/u);
  assert.match(bad({ reward: { type: "model" } }), /not exact, regex, json or script/u);
  assert.match(bad({ reward: { type: "json" }, answer: "three" }), /JSON text/u);
  assert.match(bad({ reward: { type: "json", fields: ["count"] }, answer: '{"total": 3}' }), /every key in reward.fields/u);
  const request = { op: "startVisionLanguageGrpoTraining", model: "m", datasetDirectory: "/d", name: "n", hyperparameters: VLM_GRPO_DEFAULT_HYPERPARAMETERS };
  assert.equal(trainingRequestSchema.safeParse({ ...request, rewardScript: "reward.py" }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...request, rewardScript: "/abs/reward.py" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...request, rewardScript: "reward.sh" }).success, false);
});

test("Main passes the chosen reward script to vlm-grpo-train, vlm-grpo-evaluate and Resume", async () => {
  const h = await harness("script");
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const datasetDirectory = join(root, "script", "dataset");
  await writeFile(join(datasetDirectory, "reward.py"), "# user reward\n");
  await writeFile(join(datasetDirectory, "train.jsonl"), jsonl([question("t1", { reward: { type: "script" } }), question("t2"), question("t3")]));
  const hp = { ...VLM_GRPO_DEFAULT_HYPERPARAMETERS, iterations: 4 };
  const refused = await h.supervisor.handle({ op: "startVisionLanguageGrpoTraining", model: "orvlet/smolvlm", datasetDirectory, name: "s", hyperparameters: hp });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /no reward script was chosen/u);
  const started = await h.supervisor.handle({ op: "startVisionLanguageGrpoTraining", model: "orvlet/smolvlm", datasetDirectory, name: "s", hyperparameters: hp, rewardScript: "reward.py" });
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  const done = await h.wait(id, ["completed", "failed"]);
  assert.equal(done.state, "completed", done.detail);
  assert.equal(JSON.parse(await readFile(h.jobFile(id, "fake-vlm-grpo-train-last-job.json"), "utf8")).rewardScript, "reward.py");
  assert.equal(JSON.parse(await readFile(h.jobFile(id, "evaluation.json"), "utf8")).rewardScript, "reward.py");
  assert.equal(JSON.parse(await readFile(h.jobFile(id, "vlm-request.json"), "utf8")).rewardScript, "reward.py");
  await h.supervisor.dispose();
});
