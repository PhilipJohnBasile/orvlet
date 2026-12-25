// Rows 1614/1615 local fine-tune wiring (specs/model-lab-lifecycle-rows-1614-1616.md, "Local
// fine-tune wiring"): Main measures adapters on a versioned set itself, a plan-bound fine-tune takes
// the plan's candidate id and refreshed dataset, and completion runs the unchanged handoff and row
// 1615 gate over Main's own records. The supervisor half runs Main's real TrainingSupervisor with
// the fake worker (tests/fixtures/fake-train-python.mjs); nothing trains for real here.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  ADAPTER_SET_EVALUATION_METRIC,
  assessRetraining,
  completeLocalRetrainPlan,
  dataRefreshDue,
  evaluationRecordFromSetEvaluation,
  freshPlanEvaluation,
  modelEvaluationRecordSchema,
  planExternalRetrainingRun,
  presetHyperparameters,
  projectRegistryStages,
  registryExperimentFromAdapterRecord,
  trainingRequestSchema,
  type DriftDecisionRecord,
  type ExternalRetrainPlan,
  type ModelEvaluationRecord,
  type RegistryAdapterRecordFacts,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-local-retrain-"));
after(() => rm(root, { recursive: true, force: true }));

const AT = 1_700_000_000_000;
const SET = "e".repeat(64);
const LINE = "orvlet/base";

function adapter(id: string, overrides: Partial<RegistryAdapterRecordFacts> = {}): RegistryAdapterRecordFacts {
  return {
    id,
    baseModel: LINE,
    datasetSHA256: "a".repeat(64),
    hyperparameters: { method: "sft", fineTuneType: "lora", rank: 8, seed: 0 },
    finalValidLoss: 0.4,
    trainedSeconds: 30,
    peakMemoryBytes: null,
    createdAt: AT,
    ...overrides,
  };
}

function decision(): DriftDecisionRecord {
  const policy = { maxPsi: 0.1, maxMetricRegression: 0.05, dataScope: "refresh", maxComputeSeconds: 600 };
  const samples = Array.from({ length: 40 }, (_, i) => i / 40);
  const assessment = assessRetraining({ policy, baselineSamples: samples, currentSamples: samples.map((v) => v + 3), baselineMetric: 0.2, currentMetric: 3.2, metricDirection: "lower" });
  assert.equal(assessment.status, "propose-retraining");
  return { format: "orvlet.drift-decision", version: 1, id: randomUUID(), assessedAt: AT, policy, assessment, dataRefresh: dataRefreshDue({ policy, lastRefreshAt: null, now: AT }) };
}

function plan(overrides: Record<string, unknown> = {}): ExternalRetrainPlan {
  const result = planExternalRetrainingRun({
    approved: true,
    decision: decision(),
    experiments: [registryExperimentFromAdapterRecord(adapter("v1"))],
    records: [{ artifactId: "v1", stage: "active", at: AT, reason: "deployed" }],
    planId: randomUUID(),
    trainer: "local-fine-tune",
    incumbentArtifactId: "v1",
    candidateArtifactId: "v2",
    candidateJobId: "v2",
    datasetSHA256: "b".repeat(64),
    evaluationSetSHA256: SET,
    evaluationSetVersion: "fresh",
    metricName: ADAPTER_SET_EVALUATION_METRIC,
    metricDirection: "lower",
    maxComputeSeconds: 600,
    tolerance: 0,
    at: AT + 1_000,
    ...overrides,
  });
  assert.equal(result.status, "planned");
  return (result as { plan: ExternalRetrainPlan }).plan;
}

function measured(artifactId: string, value: number): ModelEvaluationRecord {
  return evaluationRecordFromSetEvaluation({
    id: randomUUID(),
    artifactId,
    lineId: LINE,
    expectedSHA256: SET,
    evaluationSetVersion: "fresh",
    result: { version: 1, evaluationSetSHA256: SET, examples: 3, tokens: 30, meanTokenLoss: value, perExampleLoss: [value, value, value] },
    at: AT + 2_000,

  });
}

const deployed = [{ artifactId: "v1", stage: "active" as const, at: AT, reason: "deployed" }];

test("a set evaluation becomes a main-measured record and refuses other bytes or inconsistent counts", () => {
  const record = measured("v1", 1.5);
  assert.equal(record.provenance, "main-measured");
  assert.equal(record.metricName, ADAPTER_SET_EVALUATION_METRIC);
  assert.deepEqual(record.metric, { status: "measured", value: 1.5 });
  assert.deepEqual(record.numericSamples, [1.5, 1.5, 1.5]);
  assert.throws(
    () => evaluationRecordFromSetEvaluation({ id: randomUUID(), artifactId: "v1", lineId: LINE, expectedSHA256: "f".repeat(64), evaluationSetVersion: "x", result: { version: 1, evaluationSetSHA256: SET, examples: 1, tokens: 1, meanTokenLoss: 1, perExampleLoss: [1] }, at: AT }),
    /different evaluation set/u,
  );
  assert.throws(
    () => evaluationRecordFromSetEvaluation({ id: randomUUID(), artifactId: "v1", lineId: LINE, expectedSHA256: SET, evaluationSetVersion: "x", result: { version: 1, evaluationSetSHA256: SET, examples: 2, tokens: 1, meanTokenLoss: 1, perExampleLoss: [1] }, at: AT }),
    /per-example losses/u,
  );
  // Records written before this slice (no provenance) still parse.
  const { provenance: _drop, ...legacy } = record;
  assert.equal(modelEvaluationRecordSchema.safeParse(legacy).success, true);
});

test("completion replaces the incumbent only from fresh Main-measured evaluations and a recorded candidate", () => {
  const p = plan();
  const adapters = [adapter("v1"), adapter("v2", { datasetSHA256: "b".repeat(64) })];
  const evaluations = [measured("v1", 2.4), measured("v2", 0.3)];
  const done = completeLocalRetrainPlan({ plan: p, adapters, records: deployed, evaluations, at: AT + 3_000 });
  assert.equal(done.status, "replaced");
  if (done.status !== "replaced") return;
  const stages = projectRegistryStages(adapters.map((a) => registryExperimentFromAdapterRecord(a)), [...deployed, ...done.stageRecords]);
  assert.equal(stages.get("v2"), "active");
  assert.equal(stages.get("v1"), "retired", "the prior version is retired, never deleted");

  const worse = completeLocalRetrainPlan({ plan: p, adapters, records: deployed, evaluations: [measured("v1", 0.2), measured("v2", 0.3)], at: AT + 3_000 });
  assert.equal(worse.status, "incumbent-kept");
});

test("completion refuses other trainers, missing candidates, budgets, stale or caller-supplied evaluations", () => {
  const p = plan();
  const adapters = [adapter("v1"), adapter("v2", { datasetSHA256: "b".repeat(64) })];
  const good = [measured("v1", 2.4), measured("v2", 0.3)];
  const reason = (input: Parameters<typeof completeLocalRetrainPlan>[0]) => {
    const result = completeLocalRetrainPlan(input);
    assert.equal(result.status, "refused");
    return (result as { reason: string }).reason;
  };
  assert.match(reason({ plan: plan({ trainer: "ssh-runner" }), adapters, records: deployed, evaluations: good, at: AT }), /Only local fine-tune/u);
  assert.match(reason({ plan: p, adapters: [adapter("v1")], records: deployed, evaluations: good, at: AT }), /not been trained/u);
  assert.match(reason({ plan: p, adapters: [adapter("v1"), adapter("v2", { datasetSHA256: "b".repeat(64), trainedSeconds: 601 })], records: deployed, evaluations: good, at: AT }), /compute budget/u);
  assert.match(reason({ plan: p, adapters: [adapter("v1"), adapter("v2", { datasetSHA256: "b".repeat(64), trainedSeconds: null })], records: deployed, evaluations: good, at: AT }), /training time/u);
  assert.match(reason({ plan: p, adapters: [adapter("v1"), adapter("v2")], records: deployed, evaluations: good, at: AT }), /does not match the plan/u, "trained on other data");
  assert.equal(freshPlanEvaluation(p, [{ ...good[0]!, evaluatedAt: AT }], "v1"), undefined, "an evaluation before the plan is not fresh");
  assert.match(reason({ plan: p, adapters, records: deployed, evaluations: [{ ...good[0]!, evaluatedAt: AT }, good[1]!], at: AT }), /incumbent has no Main-measured/u);
  const callerSupplied = good.map((record) => ({ ...record, provenance: "caller-supplied" as const }));
  assert.match(reason({ plan: p, adapters, records: deployed, evaluations: callerSupplied, at: AT }), /candidate has no Main-measured/u);
  assert.match(reason({ plan: p, adapters, records: [], evaluations: good, at: AT }), /not the deployed/u, "an incumbent that is not active");
});

test("the Train channel accepts the new requests strictly", () => {
  assert.equal(trainingRequestSchema.safeParse({ op: "evaluateAdapterOnSet", adapterId: "v1", lineId: LINE, evaluationSetPath: "/s.jsonl", evaluationSetVersion: "v" }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "evaluateAdapterOnSet", adapterId: "v1", lineId: LINE, evaluationSetPath: "relative.jsonl", evaluationSetVersion: "v" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "evaluateAdapterOnSet", adapterId: "v1", lineId: LINE, evaluationSetPath: "/s.jsonl", evaluationSetVersion: "v", metric: 0.1 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "completeExternalRetrainPlan", planId: randomUUID() }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ op: "completeExternalRetrainPlan", planId: "x" }).success, false);
});

// ── Main's real supervisor with the fake worker ──

async function harness() {
  const dataRoot = join(root, "supervisor", "data");
  const modelFolder = join(root, "supervisor", "base-model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({ model_type: "llama", hidden_size: 64, num_hidden_layers: 2, intermediate_size: 128, vocab_size: 1000 }));
  const folder = join(root, "supervisor", "py");
  await mkdir(folder, { recursive: true });
  const python = join(folder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  const worker = join(root, "supervisor", "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const write = async (name: string, answer: string) => {
    const path = join(root, "supervisor", name);
    const rows = Array.from({ length: 20 }, (_, i) => JSON.stringify({ messages: [{ role: "user", content: `Q${i}?` }, { role: "assistant", content: answer }] }));
    await writeFile(path, `${rows.join("\n")}\n`);
    return { path, sha256: createHash("sha256").update(await readFile(path)).digest("hex") };
  };
  const models: OrvletEngineModel[] = [{ id: LINE, name: "base", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 8000, kind: "chat", readiness: "" }];
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env,
    logger: { info: () => {}, warn: () => {} }, models: async () => models, modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3, pythonCandidates: [], sampleAvailableMemory: async () => 50,
  });
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  return { supervisor, folder, v1: await write("v1.jsonl", "old"), refresh: await write("refresh.jsonl", "new"), fresh: await write("fresh.jsonl", "new fact") };
}

async function waitFor(supervisor: Awaited<ReturnType<typeof harness>>["supervisor"], id: string): Promise<TrainingJob> {
  for (let tries = 0; tries < 400; tries += 1) {
    const job = (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id);
    if (job && ["completed", "failed"].includes(job.state)) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`job ${id} did not finish`);
}

test("Main: evaluate, bind the candidate run to the plan, and complete through the gate", async () => {
  const h = await harness();
  const hyperparameters = { ...presetHyperparameters("quick"), iterations: 4, saveEvery: 2, batchSize: 4 };
  const v1 = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.v1.path, name: "support v1", hyperparameters });
  assert.equal(v1.ok, true, v1.error);
  assert.equal((await waitFor(h.supervisor, v1.jobId!)).state, "completed");
  const incumbentId = v1.jobId!;
  await writeFile(join(h.folder, "fake-train-python.mode.json"), JSON.stringify({ setLoss: { [incumbentId]: 2.5 } }));

  // Main measures; a caller cannot forge that provenance; the line must be the base model.
  const evaluated = await h.supervisor.handle({ op: "evaluateAdapterOnSet", adapterId: incumbentId, lineId: LINE, evaluationSetPath: h.fresh.path, evaluationSetVersion: "fresh" });
  assert.equal(evaluated.ok, true, evaluated.error);
  assert.equal(evaluated.modelEvaluation?.provenance, "main-measured");
  assert.equal(evaluated.modelEvaluation?.evaluationSetSHA256, h.fresh.sha256);
  assert.equal(evaluated.modelEvaluation?.numericSamples.length, 20);
  const forged = await h.supervisor.handle({ op: "recordModelEvaluation", evaluation: { ...evaluated.modelEvaluation!, id: randomUUID() } });
  assert.equal(forged.ok, false);
  assert.match(forged.error ?? "", /cannot claim/u);
  const otherLine = await h.supervisor.handle({ op: "evaluateAdapterOnSet", adapterId: incumbentId, lineId: "orvlet/other", evaluationSetPath: h.fresh.path, evaluationSetVersion: "fresh" });
  assert.equal(otherLine.ok, false);

  const state = (await h.supervisor.handle({ op: "state" })).state!;
  const incumbentRecord = state.adapters.find((item) => item.record.id === incumbentId)!.record;
  await h.supervisor.handle({ op: "appendRegistryStageRecords", records: [{ artifactId: incumbentId, stage: "active", at: Date.now() - 10_000, reason: "deployed" }] });
  const stored = decision();
  await h.supervisor.handle({ op: "recordDriftDecision", decision: stored });
  const planned = planExternalRetrainingRun({
    approved: true, decision: stored, experiments: [registryExperimentFromAdapterRecord(incumbentRecord)],
    records: (await h.supervisor.handle({ op: "state" })).state!.lifecycle.stageRecords,
    planId: randomUUID(), trainer: "local-fine-tune", incumbentArtifactId: incumbentId, candidateArtifactId: "support-v2-bound", candidateJobId: "support-v2-bound",
    datasetSHA256: h.refresh.sha256, evaluationSetSHA256: h.fresh.sha256, evaluationSetVersion: "fresh", metricName: ADAPTER_SET_EVALUATION_METRIC,
    metricDirection: "lower", maxComputeSeconds: 600, tolerance: 0, at: Date.now(),
  });
  assert.equal(planned.status, "planned");
  const thePlan = (planned as { plan: ExternalRetrainPlan }).plan;
  assert.equal((await h.supervisor.handle({ op: "recordExternalRetrainPlan", plan: thePlan })).ok, true);

  const wrongData = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.v1.path, name: "support v2", hyperparameters, retrainPlanId: thePlan.id });
  assert.equal(wrongData.ok, false);
  assert.match(wrongData.error ?? "", /refreshed dataset/u);
  const unknownPlan = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.refresh.path, name: "support v2", hyperparameters, retrainPlanId: randomUUID() });
  assert.equal(unknownPlan.ok, false);
  assert.equal((await h.supervisor.handle({ op: "completeExternalRetrainPlan", planId: thePlan.id })).retrainCompletion?.status, "refused");

  const bound = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.refresh.path, name: "support v2", hyperparameters, retrainPlanId: thePlan.id });
  assert.equal(bound.ok, true, bound.error);
  assert.equal(bound.jobId, "support-v2-bound", "the run takes the plan's candidate id");
  assert.equal((await waitFor(h.supervisor, bound.jobId!)).state, "completed");
  const again = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.refresh.path, name: "support v2", hyperparameters, retrainPlanId: thePlan.id });
  assert.equal(again.ok, false);
  assert.match(again.error ?? "", /already exists/u);

  // The pre-plan incumbent evaluation is stale; completion needs fresh Main measurements of both.
  assert.match(JSON.stringify((await h.supervisor.handle({ op: "completeExternalRetrainPlan", planId: thePlan.id })).retrainCompletion), /no Main-measured evaluation/u);
  await writeFile(join(h.folder, "fake-train-python.mode.json"), JSON.stringify({ setLoss: { [incumbentId]: 2.5, "support-v2-bound": 0.3 } }));
  for (const adapterId of ["support-v2-bound", incumbentId]) {
    const result = await h.supervisor.handle({ op: "evaluateAdapterOnSet", adapterId, lineId: LINE, evaluationSetPath: h.fresh.path, evaluationSetVersion: "fresh" });
    assert.equal(result.ok, true, result.error);
  }
  const done = await h.supervisor.handle({ op: "completeExternalRetrainPlan", planId: thePlan.id });
  assert.equal(done.retrainCompletion?.status, "replaced", JSON.stringify(done.retrainCompletion));
  const after = (await h.supervisor.handle({ op: "state" })).state!;
  const experiments = after.adapters.map((item) => registryExperimentFromAdapterRecord(item.record));
  const stages = projectRegistryStages(experiments, after.lifecycle.stageRecords);
  assert.equal(stages.get("support-v2-bound"), "active");
  assert.equal(stages.get(incumbentId), "retired");
  assert.ok(after.adapters.some((item) => item.record.id === incumbentId), "the replaced adapter is kept");
  assert.equal((await h.supervisor.handle({ op: "completeExternalRetrainPlan", planId: thePlan.id })).retrainCompletion?.status, "refused", "a plan completes once");
  await h.supervisor.dispose();
});
