/**
 * Main-owned persistence for Model Lab lifecycle records (specs/model-lab-lifecycle-rows-1614-1616.md,
 * "Persistence"): runtime-validated drift decision records and the Train-channel requests that append
 * registry stage records and drift decisions. Decision logic stays in the pure owners
 * (`driftRetrainingRow1614`, `modelRegistryRow1615`); this module only validates what crosses the wire
 * and what Main stores.
 */
import { z } from "zod";
import { classicalExportSchema } from "./classicalMlRow1616.js";
import { retrainingPolicySchema, type RetrainingAssessment } from "./driftRetrainingRow1614.js";
import { registryStageRecordSchema, type RegistryStageRecord } from "./modelRegistryRow1615.js";
import { modelEvaluationRecordSchema, type ModelEvaluationRecord } from "./retrainReplaceChainRow1614.js";
import { externalRetrainPlanSchema, type ExternalRetrainPlan } from "./externalRetrainHandoffRow1614.js";
import { registryLineageRecordSchema, type RegistryLineageRecord } from "./registryLineageRow1615.js";
import { seasonalityAssessmentSchema } from "./seasonalityRow1614.js";
import { localRetrainWiringRequestSchemas } from "./localRetrainWiringRow1614.js";

export const LIFECYCLE_MAX_STAGE_RECORDS = 10_000;
export const LIFECYCLE_MAX_DRIFT_DECISIONS = 1_000;
export const LIFECYCLE_MAX_EVALUATION_RECORDS = 5_000;
export const LIFECYCLE_MAX_CLASSICAL_ARTIFACTS = 200;
export const LIFECYCLE_MAX_LINEAGE_RECORDS = 5_000;
export const LIFECYCLE_MAX_RETRAIN_PLANS = 1_000;

/** The pure `assessRetraining` result, validated for storage. Mirrors `RetrainingAssessment` exactly. */
export const retrainingAssessmentSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("no-policy"), reason: z.string().min(1).max(512) }),
  z.strictObject({ status: z.literal("insufficient-data"), reason: z.string().min(1).max(512) }),
  z.strictObject({
    status: z.literal("within-policy"),
    psi: z.number().finite(),
    metricRegression: z.number().finite(),
  }),
  z.strictObject({
    status: z.literal("propose-retraining"),
    psi: z.number().finite(),
    metricRegression: z.number().finite(),
    triggers: z.array(z.enum(["drift", "metric-regression"])).min(1).max(2).readonly(),
    proposal: z.strictObject({
      dataScope: z.string().min(1).max(512),
      maxComputeSeconds: z.number().int().positive(),
      dataRefreshCadenceDays: z.number().int().positive().max(3650).nullable(),
      seasonLength: z.number().int().positive().max(10_000).nullable(),
      requiresExplicitApproval: z.literal(true),
    }),
  }),
]) satisfies z.ZodType<RetrainingAssessment>;

/** The pure `dataRefreshDue` result, validated for storage. */
export const dataRefreshStatusSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("no-cadence"), reason: z.string().min(1).max(512) }),
  z.strictObject({ status: z.literal("due"), dueAt: z.number().finite() }),
  z.strictObject({ status: z.literal("not-due"), dueAt: z.number().finite() }),
]);

/**
 * One stored drift decision: the explicit policy and its measured assessment. Pasted samples and
 * metrics are inputs to the pure assessment and are never persisted. `seasonality` is the optional
 * row 1614 decision-support result stored beside the decision; records written before the
 * seasonality slice omit it and still parse.
 */
export const driftDecisionRecordSchema = z.strictObject({
  format: z.literal("orvlet.drift-decision"),
  version: z.literal(1),
  id: z.string().uuid(),
  assessedAt: z.number().int().positive(),
  policy: retrainingPolicySchema,
  assessment: retrainingAssessmentSchema,
  dataRefresh: dataRefreshStatusSchema,
  seasonality: seasonalityAssessmentSchema.optional(),
});
export type DriftDecisionRecord = z.infer<typeof driftDecisionRecordSchema>;

/**
 * One saved classical model (row 1616 completion slice): the validated export artifact, its
 * held-out metrics and model card, and where its training rows came from. The rows themselves
 * are never persisted. Dataset-catalog provenance records the registered download id and the
 * file SHA-256 the catalog service verified at read time, never a filesystem path.
 */
export const savedClassicalArtifactRecordSchema = z.strictObject({
  format: z.literal("orvlet.saved-classical-model"),
  version: z.literal(1),
  id: z.string().uuid(),
  name: z.string().min(1).max(120),
  savedAt: z.number().int().positive(),
  artifact: classicalExportSchema,
  metrics: z
    .record(z.string().min(1).max(64), z.number().finite())
    .refine((metrics) => Object.keys(metrics).length <= 32, "At most 32 metrics are stored."),
  modelCard: z.string().min(1).max(8192),
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("pasted-csv") }),
    z.strictObject({
      kind: z.literal("dataset-catalog"),
      downloadId: z.string().regex(/^[a-f0-9]{64}$/u),
      datasetSHA256: z.string().regex(/^[a-f0-9]{64}$/u),
      label: z.string().min(1).max(512),
    }),
  ]),
});
export type SavedClassicalArtifactRecord = z.infer<typeof savedClassicalArtifactRecordSchema>;

/** A registered dataset-catalog CSV read by Main for the studio, keyed by download id (never a path). */
export interface ClassicalDatasetCsv {
  readonly downloadId: string;
  readonly datasetSHA256: string;
  readonly label: string;
  readonly csv: string;
}

/** What Main's lifecycle store holds, projected into the Train state view. */
export interface ModelLabLifecycleView {
  readonly stageRecords: readonly RegistryStageRecord[];
  readonly driftDecisions: readonly DriftDecisionRecord[];
  readonly evaluationRecords: readonly ModelEvaluationRecord[];
  readonly classicalArtifacts: readonly SavedClassicalArtifactRecord[];
  /** Row 1615 lineage (absent in states from builds before the lineage slice). */
  readonly lineageRecords?: readonly RegistryLineageRecord[];
  /** Row 1614 external-retrain handoff plans (absent in states from builds before this slice). */
  readonly retrainPlans?: readonly ExternalRetrainPlan[];
}

export const modelLabLifecycleRequestSchemas = [
  z
    .object({
      op: z.literal("appendRegistryStageRecords"),
      records: z.array(registryStageRecordSchema).min(1).max(100),
    })
    .strict(),
  z.object({ op: z.literal("recordDriftDecision"), decision: driftDecisionRecordSchema }).strict(),
  z.object({ op: z.literal("recordModelEvaluation"), evaluation: modelEvaluationRecordSchema }).strict(),
  z.object({ op: z.literal("saveClassicalArtifact"), record: savedClassicalArtifactRecordSchema }).strict(),
  z.object({ op: z.literal("removeClassicalArtifact"), id: z.string().uuid() }).strict(),
  // Row 1616: read a registered dataset-catalog CSV by download id; a raw path is never accepted.
  z.object({ op: z.literal("loadClassicalDatasetCsv"), downloadId: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
  z.object({ op: z.literal("recordRegistryLineage"), lineage: registryLineageRecordSchema }).strict(),
  z.object({ op: z.literal("recordExternalRetrainPlan"), plan: externalRetrainPlanSchema }).strict(),
  // Local fine-tune wiring (row 1614): Main-measured set evaluation and plan completion.
  ...localRetrainWiringRequestSchemas,
] as const;

export const modelLabLifecycleRequestSchema = z.discriminatedUnion("op", modelLabLifecycleRequestSchemas);
export type ModelLabLifecycleRequest = z.infer<typeof modelLabLifecycleRequestSchema>;
