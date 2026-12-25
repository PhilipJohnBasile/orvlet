// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 1552, 1553, 1554: teacher-to-student distillation (specs/teacher-distillation-v153.md).
// Run with: pnpm exec tsx --test tests/teacher-distillation-v153.test.ts
// The real-model tests run only when ORVLET_DISTILL_TEST_PYTHON names a Python with mlx-lm and the
// local Qwen3 teacher and student folders exist; they start the real worker through the supervisor.
// ORVLET_DISTILL_RECEIPT_DIR, when set, receives each real run's report for the receipt.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  curriculumTrainingProblem,
  describeDistillationReport,
  distillationReportSchema,
  trainingRequestSchema,
  type DistillationCurriculum,
  type DistillationReport,
  type OrvletEngineModel,
  type TrainingJob,
} from "../packages/shared/src/index.ts";
import {
  attestDistillation,
  listCurricula,
  listDistillations,
  prepareReviewedCurriculum,
  reviewCurriculum,
} from "../packages/desktop/src/main/training/teacherDistillationV153.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-distill-v153-"));
after(() => (process.env.ORVLET_DISTILL_KEEP_ROOT ? undefined : rm(root, { recursive: true, force: true })));
const repository = new URL("../", import.meta.url).pathname;
const fixtures = join(repository, "tests/fixtures/distillation-v153");
const workerScript = join(repository, "packages/desktop/native/train-worker/orvlet_train.py");
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = (letter: string) => letter.repeat(64);

// ── Contract ──

test("the request union admits the distillation operations and refuses loose objectives", () => {
  const start = { op: "startDistillation", name: "kd", teacherModel: "t", studentModel: "s", trainPath: "/a.jsonl", heldOutPath: "/b.jsonl" };
  const full = trainingRequestSchema.parse({ ...start, objective: { kind: "logit", payload: "full" } });
  assert.equal(full.op === "startDistillation" && full.objective.temperature, 2);
  assert.equal(full.op === "startDistillation" && full.training.iterations, 120);
  assert.equal(trainingRequestSchema.safeParse({ ...start, objective: { kind: "logit", payload: "topk" } }).success, false, "top-k needs k");
  assert.equal(trainingRequestSchema.safeParse({ ...start, objective: { kind: "logit", payload: "full", topK: 20 } }).success, false, "full has no k");
  assert.equal(trainingRequestSchema.safeParse({ ...start, objective: { kind: "logit", payload: "full" }, extra: 1 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...start, objective: { kind: "sequence" } }).success, false, "sequence distillation needs a reviewed curriculum");
  const onPolicy = trainingRequestSchema.parse({ ...start, objective: { kind: "on-policy", payload: "topk", topK: 16 } });
  assert.equal(onPolicy.op === "startDistillation" && onPolicy.objective.kind === "on-policy" && onPolicy.objective.onPolicy.maxInFlight, 4);
  assert.equal(trainingRequestSchema.safeParse({ op: "generateDistillationCurriculum", name: "c", teacherModel: "t", promptsPath: "/p.jsonl" }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "reviewDistillationCurriculum", curriculumId: "c-1", curriculumSHA256: digest("a"), decisions: [{ itemId: "item-00000", decision: "accepted" }] }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "reviewDistillationCurriculum", curriculumId: "c-1", curriculumSHA256: digest("a"), decisions: [{ itemId: "../x", decision: "accepted" }] }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "startSequenceDistillation", name: "s", curriculumId: "c-1", curriculumSHA256: digest("a"), studentModel: "s", heldOutPath: "/h.jsonl" }).success, true);
});

const identity = (modelId: string, tokenizer = digest("c")) => ({ modelId, revisionSHA256: sha256(modelId), tokenizerSHA256: tokenizer, vocabSize: 100, license: "apache-2.0" });
const metrics = (model: string, rate: number) => ({ model, examples: 2, positions: 4, teacherKL: 1, referenceNLL: 1, exactMatch: Math.round(rate * 2), exactMatchRate: rate, lenientMatch: 2, lenientMatchRate: 1, outputs: ["1", "2"] });
const delta = { teacherKL: -0.5, referenceNLL: -0.5, exactMatchRate: 0.5, lenientMatchRate: 0, lostCorrect: 0, newlyCorrect: 1 };

async function writeRun(directory: string, mutate: (report: DistillationReport) => void = () => {}): Promise<DistillationReport> {
  const files: Record<string, string> = {
    "adapter/adapters.safetensors": "adapter",
    "adapter/adapter_config.json": "{}",
    "fused/config.json": "{}",
    "fused/model.safetensors": "fused",
    "data/train.jsonl": '{"prompt":"a","completion":"b"}\n',
    "data/held-out.jsonl": '{"prompt":"c","completion":"d"}\n',
  };
  const artifacts: Record<string, string> = {};
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(directory, name, ".."), { recursive: true });
    await writeFile(join(directory, name), content);
    artifacts[name] = sha256(content);
  }
  const report: DistillationReport = {
    format: "orvlet.distillation-report",
    version: 1,
    name: "kd",
    status: "completed",
    createdAt: "2026-10-17T10:00:00Z",
    objective: { kind: "logit", label: "full-vocabulary-kl", payload: "full", temperature: 2, topK: null, hardLabelWeight: 0, mask: "completion" },
    teacher: identity("teacher"),
    student: identity("student"),
    alignment: "identical",
    data: { trainExamples: 1, heldOutExamples: 1, trainSHA256: artifacts["data/train.jsonl"]!, heldOutSHA256: artifacts["data/held-out.jsonl"]!, leakageChecked: "normalised prompt equality" },
    training: { iterations: 1, updates: 1, batchSize: 1, learningRate: 0.0001, lora: { rank: 2, scale: 1, numLayers: 1 }, trainableParameters: 10, seed: 1, maxSequenceLength: 32, firstLoss: 2, finalLoss: 1, trainSeconds: 1, peakMemoryBytes: 1 },
    teacherCost: { teacherForwardTokens: 10, teacherSeconds: 0.5, studentRolloutTokens: 0, studentRolloutSeconds: 0, currency: "local-compute" },
    evaluation: {
      heldOutExamples: 2,
      metricNotes: "notes",
      originalStudent: metrics("original-student", 0),
      teacher: metrics("teacher", 1),
      reloadedAdapter: metrics("reloaded-adapter", 0.5),
      reloadedFusedExport: metrics("reloaded-fused-export", 0.5),
      deltaAdapter: delta,
      deltaFusedExport: delta,
      reloadCheck: { inMemoryTeacherKL: 1, reloadedTeacherKL: 1, absoluteGap: 0, greedyOutputsMatch: true },
    },
    artifacts,
    rejections: [],
    warnings: [],
    notEstablished: ["held-out only"],
  };
  mutate(report);
  await writeFile(join(directory, "report.json"), JSON.stringify(report));
  return report;
}

test("Main attests only re-hashed, fully bound distillation runs", async () => {
  const runs = join(root, "attest");
  const ok = join(runs, "kd-aaaaaa");
  const report = await writeRun(ok);
  assert.equal(distillationReportSchema.safeParse({ ...report, surprise: true }).success, false, "the report contract is strict");
  assert.match(describeDistillationReport(report), /full-vocabulary-kl: held-out exact match 0\.0% → 50\.0%/u);
  let views = await listDistillations(runs);
  assert.equal(views[0]!.attested, false, "an unattested run is never shown as attested");
  await attestDistillation(ok, () => 1);
  views = await listDistillations(runs);
  assert.equal(views[0]!.attested, true);

  await writeFile(join(ok, "fused/model.safetensors"), "changed");
  await assert.rejects(attestDistillation(ok, () => 1), /fused\/model\.safetensors does not match/u);

  const unbound = join(runs, "unbound");
  await writeRun(unbound, (value) => {
    delete value.artifacts!["fused/model.safetensors"];
  });
  await assert.rejects(attestDistillation(unbound, () => 1), /fused export's weights/u);
  const misaligned = join(runs, "misaligned");
  await writeRun(misaligned, (value) => {
    value.student = identity("student", digest("d"));
  });
  await assert.rejects(attestDistillation(misaligned, () => 1), /identical alignment for different tokenizers/u);
  const unsafe = join(runs, "unsafe");
  await writeRun(unsafe, (value) => {
    value.artifacts!["../x"] = digest("e");
  });
  await assert.rejects(attestDistillation(unsafe, () => 1), /unsafe artifact path/u);
  const rejected = join(runs, "rejected");
  await writeRun(rejected, (value) => {
    value.status = "rejected";
    value.rejections = [{ code: "tokenizer_mismatch", message: "different" }];
  });
  await assert.rejects(attestDistillation(rejected, () => 1), /Only a completed/u);
});

async function writeCurriculum(directory: string, items: readonly { prompt: string; completion: string }[]): Promise<{ curriculum: DistillationCurriculum; digest: string }> {
  await mkdir(directory, { recursive: true });
  const curriculum: DistillationCurriculum = {
    format: "orvlet.distillation-curriculum",
    version: 1,
    teacher: identity("teacher"),
    generation: { temperature: 0, maxNewTokens: 16, seed: 1, chatTemplate: "user turn" },
    promptsSHA256: digest("f"),
    cost: { teacherGeneratedTokens: 10, teacherSeconds: 1, peakMemoryBytes: 1, currency: "local-compute" },
    items: items.map((item, index) => ({ id: `item-${String(index).padStart(5, "0")}`, ...item, teacherTokens: 2, finished: true, seed: index })),
  };
  const text = JSON.stringify(curriculum);
  await writeFile(join(directory, "curriculum.json"), text);
  await writeFile(join(directory, "review.json"), JSON.stringify({ format: "orvlet.distillation-review", version: 1, curriculumSHA256: sha256(text), decisions: {}, updatedAt: 1 }));
  await writeFile(join(directory, "meta.json"), JSON.stringify({ name: "curriculum", createdAt: 1 }));
  return { curriculum, digest: sha256(text) };
}

test("a curriculum trains only after every teacher answer is reviewed, and only on accepted answers", async () => {
  const curricula = join(root, "curricula");
  const { digest: curriculumDigest } = await writeCurriculum(join(curricula, "c-1"), [
    { prompt: "What is 2 times 3?", completion: "6" },
    { prompt: "What is 4 times 3?", completion: "13" },
  ]);
  const heldOut = join(root, "held.jsonl");
  await writeFile(heldOut, JSON.stringify({ prompt: "What is 5 times 3?", completion: "15" }) + "\n");
  const request = { op: "startSequenceDistillation" as const, name: "s", curriculumId: "c-1", curriculumSHA256: curriculumDigest, studentModel: "s", heldOutPath: heldOut, training: { iterations: 1, batchSize: 1, learningRate: 0.0001, rank: 2, scale: 1, numLayers: 1, maxSequenceLength: 32, seed: 1 } };
  await assert.rejects(prepareReviewedCurriculum(curricula, request, join(root, "out.jsonl")), /2 teacher answers are not reviewed yet/u);

  await assert.rejects(
    reviewCurriculum(curricula, { op: "reviewDistillationCurriculum", curriculumId: "c-1", curriculumSHA256: digest("0"), decisions: [{ itemId: "item-00000", decision: "accepted" }] }, () => 2),
    /different version/u,
  );
  await assert.rejects(
    reviewCurriculum(curricula, { op: "reviewDistillationCurriculum", curriculumId: "c-1", curriculumSHA256: curriculumDigest, decisions: [{ itemId: "item-00009", decision: "accepted" }] }, () => 2),
    /not an item/u,
  );
  let view = await reviewCurriculum(curricula, { op: "reviewDistillationCurriculum", curriculumId: "c-1", curriculumSHA256: curriculumDigest, decisions: [{ itemId: "item-00000", decision: "accepted" }] }, () => 2);
  assert.deepEqual(view.counts, { accepted: 1, rejected: 0, pending: 1 });
  assert.match(curriculumTrainingProblem(view.curriculum, view.review, view.curriculumSHA256) ?? "", /1 teacher answer is not reviewed/u);
  view = await reviewCurriculum(curricula, { op: "reviewDistillationCurriculum", curriculumId: "c-1", curriculumSHA256: curriculumDigest, decisions: [{ itemId: "item-00001", decision: "rejected" }] }, () => 3);
  assert.equal(curriculumTrainingProblem(view.curriculum, view.review, view.curriculumSHA256), null);

  const out = join(root, "accepted.jsonl");
  const binding = await prepareReviewedCurriculum(curricula, request, out);
  assert.equal((await readFile(out, "utf8")).trim(), JSON.stringify({ prompt: "What is 2 times 3?", completion: "6" }), "only the accepted answer is training data");
  assert.equal(binding["accepted"], 1);
  assert.equal(binding["rejected"], 1);
  assert.equal(binding["curriculumSHA256"], curriculumDigest);

  const leaking = join(root, "leak.jsonl");
  await writeFile(leaking, JSON.stringify({ prompt: "what is 2 TIMES 3?", completion: "6" }) + "\n");
  await assert.rejects(prepareReviewedCurriculum(curricula, { ...request, heldOutPath: leaking }, out), /held-out prompt also appears in the curriculum/u);
  const listed = await listCurricula(curricula);
  assert.equal(listed.length, 1);

  // A curriculum edited after it was shown no longer matches the digest the request names.
  const path = join(curricula, "c-1", "curriculum.json");
  const original = await readFile(path, "utf8");
  await writeFile(path, original.replace('"13"', '"12"'));
  await assert.rejects(prepareReviewedCurriculum(curricula, request, out), /changed since it was shown/u);
  await writeFile(path, original);
});

// ── Supervisor with the real worker and real local models ──

const PYTHON = process.env.ORVLET_DISTILL_TEST_PYTHON;
const MODELS = join(homedir(), ".orvlet/models");
const TEACHER = join(MODELS, "mlx-community--Qwen3-1.7B-4bit");
const STUDENT = join(MODELS, "mlx-community--Qwen3-0.6B-bf16");
const FOREIGN = join(MODELS, "mlx-community--SmolLM-135M-Instruct-fp16");
const RECEIPTS = process.env.ORVLET_DISTILL_RECEIPT_DIR;
const realModels = PYTHON !== undefined && (await Promise.all([TEACHER, STUDENT, FOREIGN].map((path) => stat(path).then(() => true, () => false)))).every(Boolean);
const skipReal = realModels ? false : "needs ORVLET_DISTILL_TEST_PYTHON and the local Qwen3-1.7B-4bit, Qwen3-0.6B-bf16 and SmolLM-135M folders";

const library = (id: string, path: string, format: string): OrvletEngineModel => ({ id, name: id, source: "test", format, path, sizeBytes: 1, kind: "chat", readiness: "ready" });
const models = [
  library("mlx-community/Qwen3-1.7B-4bit", TEACHER, "mlx"),
  library("mlx-community/Qwen3-0.6B-bf16", STUDENT, "safetensors"),
  library("mlx-community/SmolLM-135M-Instruct-fp16", FOREIGN, "safetensors"),
];
const [teacherId, studentId, foreignId] = models.map((model) => model.id) as [string, string, string];

let shared: ReturnType<typeof createTrainingSupervisor> | undefined;
async function supervisor() {
  if (shared) return shared;
  const dataRoot = join(root, "supervisor", "data");
  const home = join(root, "supervisor", "home");
  await mkdir(home, { recursive: true });
  shared = createTrainingSupervisor({
    dataRoot,
    workerScript,
    converterScript: undefined,
    engineExecutable: null,
    env: { ...process.env, HOME: home, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    logger: { info: () => {}, warn: () => {} },
    models: async () => models,
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [],
    sampleAvailableMemory: async () => 50,
  });
  const used = await shared.handle({ op: "usePython", path: PYTHON! });
  assert.equal(used.ok, true, used.error);
  return shared;
}
after(async () => {
  await shared?.dispose();
});

async function waitForJob(id: string, states: readonly string[], timeoutMs = 1_100_000): Promise<TrainingJob> {
  const s = await supervisor();
  const started = Date.now();
  for (;;) {
    const job = (await s.handle({ op: "state" })).state?.jobs.find((item) => item.id === id);
    if (job && states.includes(job.state)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} (${job?.step ?? ""})`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function receipt(label: string, value: unknown): Promise<void> {
  if (!RECEIPTS) return;
  await mkdir(RECEIPTS, { recursive: true });
  await writeFile(join(RECEIPTS, `${label}.json`), JSON.stringify(value, null, 2));
}

const trainPath = join(fixtures, "train.jsonl");
const heldOutPath = join(fixtures, "held-out.jsonl");
const TRAINING = { iterations: 240, batchSize: 8, learningRate: 0.0001, rank: 8, scale: 10, numLayers: 16, maxSequenceLength: 128, seed: 1553 };

async function runDistillation(name: string, objective: Record<string, unknown>, training: Record<string, unknown> = TRAINING) {
  const s = await supervisor();
  const started = await s.handle({ op: "startDistillation", name, teacherModel: teacherId, studentModel: studentId, objective: objective as never, trainPath, heldOutPath, training: training as never });
  assert.equal(started.ok, true, started.error);
  const job = await waitForJob(started.jobId!, ["completed", "failed"]);
  const view = (await s.handle({ op: "state" })).state!.distillations!.find((item) => item.id === job.id);
  return { job, view };
}

function assertHeldOutComparison(report: DistillationReport) {
  const evaluation = report.evaluation!;
  for (const key of ["originalStudent", "reloadedAdapter", "reloadedFusedExport"] as const) {
    assert.equal(evaluation[key].examples, 48, `${key} measured every held-out item`);
    assert.ok(evaluation[key].referenceNLL !== null);
  }
  assert.ok(evaluation.reloadCheck.absoluteGap !== null && evaluation.reloadCheck.absoluteGap < 0.05, `the reloaded adapter reproduces the trained model (gap ${evaluation.reloadCheck.absoluteGap})`);
  assert.ok(Math.abs((evaluation.reloadedAdapter.teacherKL ?? 0) - (evaluation.reloadedFusedExport.teacherKL ?? 0)) < 0.05, "the fused export matches the reloaded adapter");
}

test("mismatched tokenizers are refused before training, with the reason kept on record", { skip: skipReal }, async () => {
  const s = await supervisor();
  const started = await s.handle({ op: "startDistillation", name: "foreign", teacherModel: foreignId, studentModel: studentId, objective: { kind: "logit", payload: "full", temperature: 2, hardLabelWeight: 0 }, trainPath, heldOutPath, training: TRAINING as never });
  assert.equal(started.ok, true, started.error);
  const job = await waitForJob(started.jobId!, ["completed", "failed"], 120_000);
  assert.equal(job.state, "failed");
  assert.match(job.detail ?? "", /tokenizer_mismatch/u);
  const view = (await s.handle({ op: "state" })).state!.distillations!.find((item) => item.id === job.id)!;
  assert.equal(view.report.status, "rejected");
  assert.equal(view.attested, false);
  await assert.rejects(access(join(view.path, "adapter")), "no adapter is produced from a misaligned pair");
  const same = await s.handle({ op: "startDistillation", name: "same", teacherModel: studentId, studentModel: studentId, objective: { kind: "logit", payload: "full", temperature: 2, hardLabelWeight: 0 }, trainPath, heldOutPath, training: TRAINING as never });
  assert.match(same.error ?? "", /different models/u);
  const missing = await s.handle({ op: "startDistillation", name: "missing", teacherModel: teacherId, studentModel: studentId, objective: { kind: "logit", payload: "full", temperature: 2, hardLabelWeight: 0 }, trainPath: join(root, "none.jsonl"), heldOutPath, training: TRAINING as never });
  assert.match(missing.error ?? "", /not found/u);
});

test("row 1553: full-vocabulary logit distillation trains, exports, reloads and is compared on held-out tasks", { skip: skipReal }, async () => {
  const { job, view } = await runDistillation("logit full", { kind: "logit", payload: "full", temperature: 2, hardLabelWeight: 0 });
  assert.equal(job.state, "completed", job.detail);
  assert.ok(view?.attested, "Main attested the run");
  const report = view.report;
  await receipt("row1553-logit-full", report);
  assert.equal(report.objective?.label, "full-vocabulary-kl");
  assert.equal(report.objective?.topK, null);
  assert.equal(report.teacher?.tokenizerSHA256, report.student?.tokenizerSHA256);
  assertHeldOutComparison(report);
  assert.ok(report.teacherCost!.teacherForwardTokens > 0);
});

test("row 1553: top-k logit distillation is labelled as an approximation", { skip: skipReal }, async () => {
  const { job, view } = await runDistillation("logit topk", { kind: "logit", payload: "topk", topK: 20, temperature: 2, hardLabelWeight: 0 });
  assert.equal(job.state, "completed", job.detail);
  const report = view!.report;
  await receipt("row1553-logit-topk", report);
  assert.equal(report.objective?.label, "top-k-approximate-kl");
  assert.equal(report.objective?.topK, 20);
  assert.match(report.notEstablished.join(" "), /approximates, and is not, the full-vocabulary KL/u);
  assertHeldOutComparison(report);
});

test("row 1552: teacher answers are reviewed before sequence distillation, and the run binds the review", { skip: skipReal }, async () => {
  const s = await supervisor();
  const generated = await s.handle({ op: "generateDistillationCurriculum", name: "mul curriculum", teacherModel: teacherId, promptsPath: join(fixtures, "curriculum-prompts.jsonl"), generation: { temperature: 0, maxNewTokens: 16, seed: 1552 } });
  assert.equal(generated.ok, true, generated.error);
  const job = await waitForJob(generated.jobId!, ["completed", "failed"]);
  assert.equal(job.state, "completed", job.detail);
  let curriculum = (await s.handle({ op: "state" })).state!.distillationCurricula!.find((item) => item.id === job.id)!;
  assert.equal(curriculum.counts.pending, 160, "every teacher answer starts pending");
  assert.equal(curriculum.curriculum.teacher.modelId, teacherId);

  const request = { op: "startSequenceDistillation" as const, name: "sequence", curriculumId: curriculum.id, curriculumSHA256: curriculum.curriculumSHA256, studentModel: studentId, heldOutPath, training: TRAINING as never };
  const early = await s.handle(request);
  assert.match(early.error ?? "", /not reviewed yet/u, "nothing trains before the review");

  // The scripted reviewer accepts answers that are the correct product and rejects the rest.
  const decisions = curriculum.curriculum.items.map((item) => {
    const match = /What is (\d+) times (\d+)\?/u.exec(item.prompt);
    const correct = match !== null && item.completion.trim() === String(Number(match[1]) * Number(match[2]));
    return { itemId: item.id, decision: correct ? ("accepted" as const) : ("rejected" as const) };
  });
  const reviewed = await s.handle({ op: "reviewDistillationCurriculum", curriculumId: curriculum.id, curriculumSHA256: curriculum.curriculumSHA256, decisions });
  assert.equal(reviewed.ok, true, reviewed.error);
  curriculum = reviewed.state!.distillationCurricula!.find((item) => item.id === job.id)!;
  assert.equal(curriculum.counts.pending, 0);
  const started = await s.handle(request);
  assert.equal(started.ok, true, started.error);
  const run = await waitForJob(started.jobId!, ["completed", "failed"]);
  assert.equal(run.state, "completed", run.detail);
  const view = (await s.handle({ op: "state" })).state!.distillations!.find((item) => item.id === run.id)!;
  const report = view.report;
  await receipt("row1552-curriculum", { counts: curriculum.counts, generation: curriculum.curriculum.generation, cost: curriculum.curriculum.cost, teacher: curriculum.curriculum.teacher });
  await receipt("row1552-sequence", report);
  assert.ok(view.attested);
  assert.equal(report.objective?.label, "sequence-cross-entropy");
  assert.equal(report.objective?.payload, "sequence-only");
  assert.equal(report.data?.curriculum?.accepted, curriculum.counts.accepted);
  assert.equal(report.data?.curriculum?.rejected, curriculum.counts.rejected);
  assert.equal(report.data?.trainExamples, curriculum.counts.accepted, "only accepted answers trained");
  assert.equal(report.teacherCost?.curriculumGeneration?.teacherGeneratedTokens, curriculum.curriculum.cost.teacherGeneratedTokens);
  assertHeldOutComparison(report);
});

test("row 1554: on-policy distillation scores the student's own samples with bounded, revision-bound teacher work", { skip: skipReal }, async () => {
  const onPolicy = { rolloutsPerStep: 8, maxInFlight: 4, maxNewTokens: 16, temperature: 1, teacherTokenBudget: 200_000, scoreDeadlineSeconds: 30 };
  const { job, view } = await runDistillation("on policy", { kind: "on-policy", payload: "full", temperature: 1, onPolicy }, { ...TRAINING, iterations: 160 });
  assert.equal(job.state, "completed", job.detail);
  const report = view!.report;
  await receipt("row1554-on-policy", report);
  assert.equal(report.objective?.label, "on-policy-full-vocabulary-kl");
  assert.ok(report.onPolicy!.peakInFlight <= 4, "never more than maxInFlight outstanding teacher requests");
  assert.equal(report.onPolicy!.queue["stale"], 0);
  assert.equal(report.onPolicy!.queue["mismatched"], 0);
  assert.ok((report.onPolicy!.queue["admitted"] ?? 0) > 0);
  assert.ok(report.onPolicy!.chargedTeacherTokens <= report.onPolicy!.teacherTokenBudget);
  assert.ok(report.teacherCost!.studentRolloutTokens > 0);
  assertHeldOutComparison(report);
});

test("row 1554: a small teacher budget ends training early, and stop discards in-flight scores", { skip: skipReal }, async () => {
  const onPolicy = { rolloutsPerStep: 4, maxInFlight: 2, maxNewTokens: 8, temperature: 1, teacherTokenBudget: 600, scoreDeadlineSeconds: 30 };
  const { job, view } = await runDistillation("budget", { kind: "on-policy", payload: "topk", topK: 16, temperature: 1, onPolicy }, { ...TRAINING, iterations: 200 });
  assert.equal(job.state, "completed", job.detail);
  assert.equal(view!.report.training?.stopReason, "teacherBudget");
  assert.ok(view!.report.onPolicy!.chargedTeacherTokens <= 600);
  assert.ok((view!.report.onPolicy!.queue["budgetRefused"] ?? 0) > 0);
  await receipt("row1554-budget", view!.report);

  const s = await supervisor();
  const started = await s.handle({ op: "startDistillation", name: "stopped", teacherModel: teacherId, studentModel: studentId, objective: { kind: "on-policy", payload: "full", temperature: 1, onPolicy: { ...onPolicy, teacherTokenBudget: 200_000 } } as never, trainPath, heldOutPath, training: { ...TRAINING, iterations: 2000 } as never });
  assert.equal(started.ok, true, started.error);
  for (;;) {
    const current = (await s.handle({ op: "state" })).state!.jobs.find((item) => item.id === started.jobId)!;
    if ((current.step ?? "").startsWith("Distillation step")) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await s.handle({ op: "stop", jobId: started.jobId! });
  const stopped = await waitForJob(started.jobId!, ["completed", "failed", "stopped"], 300_000);
  assert.notEqual(stopped.state, "completed");
  const stoppedView = (await s.handle({ op: "state" })).state!.distillations!.find((item) => item.id === stopped.id);
  if (stoppedView) {
    assert.equal(stoppedView.report.status, "stopped");
    assert.equal(stoppedView.attested, false);
    await assert.rejects(access(join(stoppedView.path, "adapter")), "a stopped run admits no adapter");
    await receipt("row1554-stopped", stoppedView.report);
  }
  await receipt("row1554-stopped-job", { state: stopped.state, detail: stopped.detail });
});

