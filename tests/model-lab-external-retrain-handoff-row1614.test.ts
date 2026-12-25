// Row 1614 external training-process handoff (specs/model-lab-lifecycle-rows-1614-1616.md,
// "External training-process handoff"): a stored drift decision plus explicit approval mints a
// trainer-agnostic plan record for the existing training owners; completion brings a finished
// run's measured candidate back through the unchanged row 1615 held-out gate. No job is started,
// no trainer is picked for the user, and a candidate bound to other data or another evaluation
// set can never complete a plan. Plans persist through a Main restart with duplicate refusal.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assessRetraining,
  completeExternalRetraining,
  dataRefreshDue,
  EXTERNAL_RETRAIN_TRAINERS,
  externalRetrainPlanSchema,
  planExternalRetrainingRun,
  projectRegistryStages,
  trainingRequestSchema,
  type DriftDecisionRecord,
  type ExternalRetrainPlan,
  type ModelEvaluationRecord,
  type RegistryExperiment,
} from "../packages/shared/src/train-and-export/index.ts";
import { ModelLabLifecycleStoreRows1614_1615 } from "../packages/desktop/src/main/training/modelLabLifecycleStoreRows1614-1615.ts";

const AT = 1_700_000_000_000;
const DATASET_HASH = "a".repeat(64);
const EVAL_HASH = "e".repeat(64);
const PLAN_ID = "00000000-0000-4000-8000-000000000201";
const DECISION_ID = "00000000-0000-4000-8000-000000000202";

function proposeDecision(): DriftDecisionRecord {
  const policy = {
    maxPsi: 0.1,
    maxMetricRegression: 0.05,
    dataScope: "eval v2 refresh",
    maxComputeSeconds: 600,
  };
  const samples = Array.from({ length: 100 }, (_, i) => i / 10);
  const assessment = assessRetraining({
    policy,
    baselineSamples: samples,
    currentSamples: samples.map((value) => value + 5),
    baselineMetric: 0.4,
    currentMetric: 3.2,
    metricDirection: "lower",
  });
  assert.equal(assessment.status, "propose-retraining");
  return {
    format: "orvlet.drift-decision",
    version: 1,
    id: DECISION_ID,
    assessedAt: AT,
    policy,
    assessment,
    dataRefresh: dataRefreshDue({ policy, lastRefreshAt: null, now: AT }),
  };
}

function incumbent(): {
  experiment: RegistryExperiment;
  records: { artifactId: string; stage: "active"; at: number; reason: string }[];
} {
  return {
    experiment: {
      artifactId: "model-v1",
      lineId: "line-1",
      jobId: "job-v1",
      datasetSHA256: "b".repeat(64),
      baseModel: "base-1",
      recipe: "sft-lora",
      seed: 7,
      evaluationSetSHA256: "c".repeat(64),
      metricName: "loss",
      metric: { status: "measured", value: 0.4 },
      metricDirection: "lower",
      cost: {
        elapsedSeconds: { status: "missing", reason: "not timed" },
        peakMemoryBytes: { status: "missing", reason: "not profiled" },
      },
      outputSamples: [],
      createdAt: AT,
    },
    records: [{ artifactId: "model-v1", stage: "active" as const, at: AT, reason: "deployed" }],
  };
}

function planInput(overrides: Record<string, unknown> = {}) {
  const active = incumbent();
  return {
    approved: true,
    decision: proposeDecision(),
    experiments: [active.experiment],
    records: active.records,
    planId: PLAN_ID,
    trainer: "external-provider" as const,
    incumbentArtifactId: "model-v1",
    candidateArtifactId: "model-v2",
    candidateJobId: "job-v2",
    datasetSHA256: DATASET_HASH,
    evaluationSetSHA256: EVAL_HASH,
    evaluationSetVersion: "eval-v2",
    metricName: "loss",
    metricDirection: "lower" as const,
    maxComputeSeconds: 600,
    tolerance: 0,
    at: AT + 1_000,
    ...overrides,
  };
}

function planned(overrides: Record<string, unknown> = {}): ExternalRetrainPlan {
  const result = planExternalRetrainingRun(planInput(overrides));
  assert.equal(result.status, "planned");
  if (result.status !== "planned") throw new Error("unreachable");
  return result.plan;
}

function evaluation(overrides: Partial<ModelEvaluationRecord> = {}): ModelEvaluationRecord {
  return {
    format: "orvlet.model-evaluation",
    version: 1,
    id: "00000000-0000-4000-8000-000000000211",
    artifactId: "model-v1",
    lineId: "line-1",
    evaluationSetSHA256: EVAL_HASH,
    evaluationSetVersion: "eval-v2",
    metricName: "loss",
    metricDirection: "lower",
    metric: { status: "measured", value: 3.2 },
    numericSamples: Array.from({ length: 100 }, (_, i) => i / 10),
    evaluatedAt: AT + 2_000,
    ...overrides,
  };
}

function candidateExperiment(overrides: Partial<RegistryExperiment> = {}): RegistryExperiment {
  return {
    artifactId: "model-v2",
    lineId: "line-1",
    jobId: "job-v2",
    datasetSHA256: DATASET_HASH,
    baseModel: "base-1",
    recipe: "sft-lora",
    seed: 11,
    evaluationSetSHA256: EVAL_HASH,
    metricName: "loss",
    metric: { status: "measured", value: 0.5 },
    metricDirection: "lower",
    cost: {
      elapsedSeconds: { status: "measured", value: 540 },
      peakMemoryBytes: { status: "missing", reason: "not profiled" },
    },
    outputSamples: [],
    createdAt: AT + 2_000,
    ...overrides,
  };
}

function completionInput(overrides: Record<string, unknown> = {}) {
  const active = incumbent();
  return {
    plan: planned(),
    experiments: [active.experiment],
    records: active.records,
    candidate: candidateExperiment(),
    incumbentEvaluation: evaluation(),
    candidateEvaluation: evaluation({
      id: "00000000-0000-4000-8000-000000000212",
      artifactId: "model-v2",
      metric: { status: "measured", value: 0.5 },
    }),
    at: AT + 3_000,
    ...overrides,
  };
}

test("plan: every trainer kind mints the same bound record from an approved proposal", () => {
  for (const trainer of EXTERNAL_RETRAIN_TRAINERS) {
    const plan = planned({ trainer });
    assert.equal(plan.trainer, trainer);
    assert.equal(plan.decisionId, DECISION_ID);
    assert.equal(plan.dataScope, "eval v2 refresh");
    assert.equal(plan.maxComputeSeconds, 600);
    assert.deepEqual(externalRetrainPlanSchema.parse(plan), plan);
  }
});

test("plan: nothing is recorded without approval, a proposal, an active incumbent, fresh ids or budget", () => {
  const unapproved = planExternalRetrainingRun(planInput({ approved: false }));
  assert.equal(unapproved.status, "refused");
  if (unapproved.status === "refused") assert.match(unapproved.reason, /explicit approval/);

  const decision = proposeDecision();
  const calm = {
    ...decision,
    assessment: { status: "within-policy" as const, psi: 0.01, metricRegression: 0.01 },
  };
  assert.equal(planExternalRetrainingRun(planInput({ decision: calm })).status, "refused");

  assert.equal(planExternalRetrainingRun(planInput({ records: [] })).status, "refused");
  assert.equal(
    planExternalRetrainingRun(planInput({ candidateArtifactId: "model-v1" })).status,
    "refused",
  );
  assert.equal(
    planExternalRetrainingRun(planInput({ candidateJobId: "job-v1" })).status,
    "refused",
  );

  const overBudget = planExternalRetrainingRun(planInput({ maxComputeSeconds: 601 }));
  assert.equal(overBudget.status, "refused");
  if (overBudget.status === "refused") assert.match(overBudget.reason, /proposal budget \(600 s\)/);

  assert.equal(planExternalRetrainingRun(planInput({ datasetSHA256: "nope" })).status, "refused");
  assert.equal(planExternalRetrainingRun(planInput({ tolerance: -1 })).status, "refused");
});

test("completion: a measured candidate that wins on the plan's set replaces the incumbent", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-external-retrain-"));
  const input = completionInput();
  const result = completeExternalRetraining(input);
  assert.equal(result.status, "replaced");
  if (result.status !== "replaced") return;

  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  await store.recordDriftDecision(proposeDecision());
  await store.recordRetrainPlan(input.plan);
  await store.appendStageRecords(input.records);
  for (const record of result.evaluations) await store.recordEvaluation(record);
  await store.appendStageRecords(result.stageRecords);

  const restarted = new ModelLabLifecycleStoreRows1614_1615(root);
  const view = await restarted.view();
  assert.deepEqual(view.retrainPlans, [input.plan]);
  const stages = projectRegistryStages([...input.experiments, input.candidate], view.stageRecords);
  assert.equal(stages.get("model-v2"), "active");
  assert.equal(stages.get("model-v1"), "retired");
});

test("completion: a regressing candidate keeps the incumbent and yields no stage records", () => {
  const result = completeExternalRetraining(
    completionInput({
      candidate: candidateExperiment({ metric: { status: "measured", value: 4.0 } }),
      candidateEvaluation: evaluation({
        id: "00000000-0000-4000-8000-000000000212",
        artifactId: "model-v2",
        metric: { status: "measured", value: 4.0 },
      }),
    }),
  );
  assert.equal(result.status, "incumbent-kept");
  if (result.status !== "incumbent-kept") return;
  assert.match(result.reason, /regresses/);
  assert.equal("stageRecords" in result, false);
  assert.equal(result.evaluations.length, 2);
});

test("completion: plan-binding mismatches and missing metrics refuse before the gate", () => {
  // Candidate trained on other data, scored on another set, or from another job never completes.
  assert.equal(
    completeExternalRetraining(
      completionInput({ candidate: candidateExperiment({ datasetSHA256: "d".repeat(64) }) }),
    ).status,
    "refused",
  );
  assert.equal(
    completeExternalRetraining(
      completionInput({ candidate: candidateExperiment({ evaluationSetSHA256: "f".repeat(64) }) }),
    ).status,
    "refused",
  );
  assert.equal(
    completeExternalRetraining(
      completionInput({ candidate: candidateExperiment({ jobId: "job-other" }) }),
    ).status,
    "refused",
  );
  // Experiment metric must equal its monitoring record; missing never passes.
  assert.equal(
    completeExternalRetraining(
      completionInput({
        candidate: candidateExperiment({ metric: { status: "measured", value: 0.9 } }),
      }),
    ).status,
    "refused",
  );
  assert.equal(
    completeExternalRetraining(
      completionInput({
        candidate: candidateExperiment({ metric: { status: "missing", reason: "not scored" } }),
      }),
    ).status,
    "refused",
  );
  assert.equal(
    completeExternalRetraining(
      completionInput({
        incumbentEvaluation: evaluation({ metric: { status: "missing", reason: "not scored" } }),
      }),
    ).status,
    "refused",
  );
  // The incumbent must still be deployed when the run returns.
  assert.equal(completeExternalRetraining(completionInput({ records: [] })).status, "refused");
});

test("persistence: protocol validation, duplicate refusal and pre-handoff index compatibility", async () => {
  const plan = planned();
  assert.equal(
    trainingRequestSchema.safeParse({ op: "recordExternalRetrainPlan", plan }).success,
    true,
  );
  assert.equal(
    trainingRequestSchema.safeParse({
      op: "recordExternalRetrainPlan",
      plan: { ...plan, trainer: "cloud-magic" },
    }).success,
    false,
  );

  const root = await mkdtemp(join(tmpdir(), "orvlet-retrain-plans-"));
  // An index written before the handoff slice has no plan list and still loads.
  await writeFile(
    join(root, "index.json"),
    JSON.stringify({ stageRecords: [], driftDecisions: [] }),
    "utf8",
  );
  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  assert.deepEqual((await store.view()).retrainPlans, []);
  await store.recordRetrainPlan(plan);
  await assert.rejects(() => store.recordRetrainPlan(plan), /already recorded/);
  await assert.rejects(
    () => store.recordRetrainPlan({ ...plan, id: "00000000-0000-4000-8000-000000000299" }),
    /already binds this candidate/,
  );

  const restarted = new ModelLabLifecycleStoreRows1614_1615(root);
  assert.deepEqual((await restarted.view()).retrainPlans, [plan]);
});
