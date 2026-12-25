// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Teacher-to-student distillation jobs (rows 1552, 1553, 1554; specs/teacher-distillation-v153.md).
 *
 * The runtime-validated contract between the Train tab, Main's TrainingSupervisor and the worker's
 * `report.json` / `curriculum.json`. Objectives are labelled exactly: complete distributions,
 * top-k approximations and sequence-only supervision are never reported as each other.
 */
import { z } from "zod";
import { teacherRouteReportSchema, teacherRouteSchema } from "./teacherRouteRow1554.js";

const absolutePath = z.string().min(1).max(4096).startsWith("/");
const modelId = z.string().min(1).max(2048);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const name = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'.");
export const distillationIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

export const DISTILLATION_OBJECTIVE_LABELS = [
  "full-vocabulary-kl",
  "top-k-approximate-kl",
  "on-policy-full-vocabulary-kl",
  "on-policy-top-k-approximate-kl",
  "sequence-cross-entropy",
] as const;
export const distillationObjectiveLabelSchema = z.enum(DISTILLATION_OBJECTIVE_LABELS);

export const distillationTrainingSchema = z
  .object({
    iterations: z.number().int().min(1).max(5000).default(120),
    batchSize: z.number().int().min(1).max(64).default(8),
    learningRate: z.number().positive().max(0.01).default(0.0002),
    rank: z.number().int().min(1).max(128).default(8),
    scale: z.number().positive().max(128).default(20),
    numLayers: z.number().int().min(1).max(256).default(16),
    maxSequenceLength: z.number().int().min(16).max(4096).default(128),
    seed: z.number().int().min(0).max(4294967295).default(1553),
  })
  .strict();
export type DistillationTraining = z.infer<typeof distillationTrainingSchema>;

const probabilityPayload = z.enum(["full", "topk"]);

const logitObjectiveSchema = z
  .object({
    kind: z.literal("logit"),
    payload: probabilityPayload,
    temperature: z.number().gt(0).max(20).default(2),
    topK: z.number().int().min(2).max(4096).optional(),
    hardLabelWeight: z.number().min(0).max(1).default(0),
  })
  .strict();

export const onPolicySettingsSchema = z
  .object({
    rolloutsPerStep: z.number().int().min(1).max(64).default(8),
    maxInFlight: z.number().int().min(1).max(64).default(4),
    maxNewTokens: z.number().int().min(1).max(512).default(16),
    temperature: z.number().gt(0).max(2).default(1),
    teacherTokenBudget: z.number().int().min(1).max(100_000_000).default(200_000),
    scoreDeadlineSeconds: z.number().gt(0).max(600).default(30),
  })
  .strict();

const onPolicyObjectiveSchema = z
  .object({
    kind: z.literal("on-policy"),
    payload: probabilityPayload,
    temperature: z.number().gt(0).max(20).default(1),
    topK: z.number().int().min(2).max(4096).optional(),
    onPolicy: onPolicySettingsSchema.prefault({}),
  })
  .strict();

export const distillationObjectiveRequestSchema = z.discriminatedUnion("kind", [logitObjectiveSchema, onPolicyObjectiveSchema]).superRefine((objective, context) => {
  if (objective.payload === "topk" && objective.topK === undefined) context.addIssue({ code: "custom", path: ["topK"], message: "Top-k distillation needs k." });
  if (objective.payload === "full" && objective.topK !== undefined) context.addIssue({ code: "custom", path: ["topK"], message: "Full-distribution distillation has no k." });
});
export type DistillationObjectiveRequest = z.infer<typeof distillationObjectiveRequestSchema>;

export const generationTermsSchema = z
  .object({
    temperature: z.number().min(0).max(2).default(0),
    maxNewTokens: z.number().int().min(1).max(1024).default(32),
    seed: z.number().int().min(0).max(4294967295).default(1552),
  })
  .strict();

/** Requests merged into `trainingRequestSchema`. */
export const distillationRequestSchemas = [
  z
    .object({
      op: z.literal("startDistillation"),
      name,
      /** A Library teacher, or omitted when `teacherRoute` names an endpoint teacher. */
      teacherModel: modelId.optional(),
      teacherRoute: teacherRouteSchema.optional(),
      studentModel: modelId,
      objective: distillationObjectiveRequestSchema,
      trainPath: absolutePath,
      heldOutPath: absolutePath,
      training: distillationTrainingSchema.prefault({}),
    })
    .strict(),
  z
    .object({
      op: z.literal("generateDistillationCurriculum"),
      name,
      teacherModel: modelId,
      promptsPath: absolutePath,
      generation: generationTermsSchema.prefault({}),
    })
    .strict(),
  z
    .object({
      op: z.literal("reviewDistillationCurriculum"),
      curriculumId: distillationIdSchema,
      curriculumSHA256: digest,
      decisions: z
        .array(z.object({ itemId: z.string().regex(/^item-\d{5}$/u), decision: z.enum(["accepted", "rejected", "pending"]) }).strict())
        .min(1)
        .max(20000),
    })
    .strict(),
  z
    .object({
      op: z.literal("startSequenceDistillation"),
      name,
      curriculumId: distillationIdSchema,
      curriculumSHA256: digest,
      studentModel: modelId,
      heldOutPath: absolutePath,
      training: distillationTrainingSchema.prefault({}),
    })
    .strict(),
  z.object({ op: z.literal("removeDistillation"), id: distillationIdSchema }).strict(),
  z.object({ op: z.literal("removeDistillationCurriculum"), id: distillationIdSchema }).strict(),
] as const;

const modelIdentitySchema = z
  .object({
    modelId,
    revisionSHA256: digest,
    tokenizerSHA256: z.union([digest, z.literal("none")]),
    vocabSize: z.number().int().positive().nullable(),
    license: z.string().max(64).nullable(),
  })
  .strict();

const rejectionSchema = z.object({ code: z.string().min(1).max(64), message: z.string().max(2000) }).strict();

export const heldOutMetricsSchema = z
  .object({
    model: z.string().max(64),
    examples: z.number().int().nonnegative(),
    positions: z.number().int().nonnegative(),
    teacherKL: z.number().finite().nullable(),
    referenceNLL: z.number().finite().nullable(),
    exactMatch: z.number().int().nonnegative(),
    exactMatchRate: z.number().min(0).max(1),
    lenientMatch: z.number().int().nonnegative(),
    lenientMatchRate: z.number().min(0).max(1),
    outputs: z.array(z.string().max(200)).max(20000),
  })
  .strict();
export type DistillationHeldOutMetrics = z.infer<typeof heldOutMetricsSchema>;

const deltaSchema = z
  .object({
    teacherKL: z.number().finite().nullable(),
    referenceNLL: z.number().finite(),
    exactMatchRate: z.number().finite(),
    lenientMatchRate: z.number().finite(),
    lostCorrect: z.number().int().nonnegative(),
    newlyCorrect: z.number().int().nonnegative(),
  })
  .strict();

const queueCountsSchema = z.record(z.string().max(32), z.number().int().nonnegative());

const curriculumBindingSchema = z
  .object({
    curriculumId: distillationIdSchema,
    curriculumSHA256: digest,
    reviewSHA256: digest,
    accepted: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    generation: z.object({ temperature: z.number(), maxNewTokens: z.number().int(), seed: z.number().int(), chatTemplate: z.string().max(400) }).strict(),
    cost: z.object({ teacherGeneratedTokens: z.number().int().nonnegative(), teacherSeconds: z.number().nonnegative(), peakMemoryBytes: z.number().int().nonnegative(), currency: z.literal("local-compute") }).strict(),
    teacher: modelIdentitySchema,
  })
  .strict();

export const distillationReportSchema = z
  .object({
    format: z.literal("orvlet.distillation-report"),
    version: z.literal(1),
    name: z.string().max(120),
    status: z.enum(["completed", "rejected", "stopped"]),
    createdAt: z.string().max(40),
    objective: z
      .object({
        kind: z.enum(["logit", "sequence", "on-policy"]),
        label: distillationObjectiveLabelSchema,
        payload: z.enum(["full", "topk", "sequence-only"]),
        temperature: z.number().nullable(),
        topK: z.number().int().nullable(),
        hardLabelWeight: z.number().nullable(),
        mask: z.string().max(200),
      })
      .strict()
      .nullable(),
    teacher: modelIdentitySchema.nullable(),
    student: modelIdentitySchema.nullable(),
    /** `probe-verified`: an endpoint teacher whose token ids were checked against the student's tokenizer bytes. */
    alignment: z.enum(["identical", "probe-verified"]).optional(),
    teacherRoute: teacherRouteReportSchema.optional(),
    data: z
      .object({
        trainExamples: z.number().int().nonnegative(),
        heldOutExamples: z.number().int().nonnegative(),
        trainSHA256: digest,
        heldOutSHA256: digest,
        leakageChecked: z.string().max(200),
        curriculum: curriculumBindingSchema.optional(),
      })
      .strict()
      .optional(),
    training: z
      .object({
        iterations: z.number().int().positive(),
        updates: z.number().int().positive(),
        batchSize: z.number().int().positive(),
        learningRate: z.number().positive(),
        lora: z.object({ rank: z.number().int(), scale: z.number(), numLayers: z.number().int() }).strict(),
        trainableParameters: z.number().int().positive(),
        seed: z.number().int(),
        maxSequenceLength: z.number().int(),
        firstLoss: z.number().finite(),
        finalLoss: z.number().finite(),
        trainSeconds: z.number().nonnegative(),
        peakMemoryBytes: z.number().int().nonnegative(),
        stopReason: z.string().max(64).optional(),
      })
      .strict()
      .optional(),
    teacherCost: z
      .object({
        teacherForwardTokens: z.number().int().nonnegative(),
        teacherSeconds: z.number().nonnegative(),
        studentRolloutTokens: z.number().int().nonnegative(),
        studentRolloutSeconds: z.number().nonnegative(),
        currency: z.enum(["local-compute", "user-owned-compute"]),
        curriculumGeneration: curriculumBindingSchema.shape.cost.optional(),
      })
      .strict()
      .optional(),
    onPolicy: z
      .object({
        rolloutsPerStep: z.number().int(),
        maxInFlight: z.number().int(),
        maxNewTokens: z.number().int(),
        temperature: z.number(),
        teacherTokenBudget: z.number().int(),
        scoreDeadlineSeconds: z.number(),
        queue: queueCountsSchema,
        peakInFlight: z.number().int().nonnegative(),
        chargedTeacherTokens: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    evaluation: z
      .object({
        heldOutExamples: z.number().int().nonnegative(),
        metricNotes: z.string().max(1000),
        originalStudent: heldOutMetricsSchema,
        teacher: heldOutMetricsSchema.nullable(),
        reloadedAdapter: heldOutMetricsSchema,
        reloadedFusedExport: heldOutMetricsSchema,
        deltaAdapter: deltaSchema,
        deltaFusedExport: deltaSchema,
        reloadCheck: z
          .object({
            inMemoryTeacherKL: z.number().nullable(),
            reloadedTeacherKL: z.number().nullable(),
            absoluteGap: z.number().nullable(),
            greedyOutputsMatch: z.boolean(),
          })
          .strict(),
      })
      .strict()
      .optional(),
    artifacts: z.record(z.string().max(300), digest).optional(),
    rejections: z.array(rejectionSchema).max(50),
    warnings: z.array(z.string().max(1000)).max(50),
    notEstablished: z.array(z.string().max(1000)).max(50),
  })
  .strict();
export type DistillationReport = z.infer<typeof distillationReportSchema>;

export const distillationAttestationSchema = z
  .object({ format: z.literal("orvlet.distillation-attestation"), version: z.literal(1), reportSHA256: digest, artifacts: z.record(z.string(), digest), attestedAt: z.number() })
  .strict();
export type DistillationAttestation = z.infer<typeof distillationAttestationSchema>;

export const curriculumItemSchema = z
  .object({
    id: z.string().regex(/^item-\d{5}$/u),
    prompt: z.string().min(1).max(20000),
    completion: z.string().max(20000),
    teacherTokens: z.number().int().nonnegative(),
    finished: z.boolean(),
    seed: z.number().int(),
  })
  .strict();

export const distillationCurriculumSchema = z
  .object({
    format: z.literal("orvlet.distillation-curriculum"),
    version: z.literal(1),
    teacher: modelIdentitySchema,
    generation: curriculumBindingSchema.shape.generation,
    promptsSHA256: digest,
    cost: curriculumBindingSchema.shape.cost,
    items: z.array(curriculumItemSchema).min(1).max(20000),
  })
  .strict();
export type DistillationCurriculum = z.infer<typeof distillationCurriculumSchema>;

export const curriculumReviewSchema = z
  .object({
    format: z.literal("orvlet.distillation-review"),
    version: z.literal(1),
    curriculumSHA256: digest,
    decisions: z.record(z.string().regex(/^item-\d{5}$/u), z.enum(["accepted", "rejected", "pending"])),
    updatedAt: z.number(),
  })
  .strict();
export type CurriculumReview = z.infer<typeof curriculumReviewSchema>;

export interface DistillationExperimentView {
  readonly id: string;
  readonly path: string;
  readonly report: DistillationReport;
  readonly attested: boolean;
  readonly attestationProblem?: string;
}

export interface DistillationCurriculumView {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly curriculumSHA256: string;
  readonly curriculum: DistillationCurriculum;
  readonly review: CurriculumReview;
  readonly counts: { readonly accepted: number; readonly rejected: number; readonly pending: number };
}

/** Counts review decisions; items without a decision are pending. */
export function curriculumCounts(curriculum: DistillationCurriculum, review: CurriculumReview): DistillationCurriculumView["counts"] {
  let accepted = 0;
  let rejected = 0;
  for (const item of curriculum.items) {
    const decision = review.decisions[item.id] ?? "pending";
    if (decision === "accepted") accepted += 1;
    else if (decision === "rejected") rejected += 1;
  }
  return { accepted, rejected, pending: curriculum.items.length - accepted - rejected };
}

/** Why a reviewed curriculum cannot train yet, or null when it can. */
export function curriculumTrainingProblem(curriculum: DistillationCurriculum, review: CurriculumReview, curriculumSHA256: string): string | null {
  if (review.curriculumSHA256 !== curriculumSHA256) return "The review belongs to a different version of this curriculum.";
  const counts = curriculumCounts(curriculum, review);
  if (counts.pending > 0) return `${counts.pending} teacher answer${counts.pending === 1 ? " is" : "s are"} not reviewed yet; accept or reject every item before training.`;
  if (counts.accepted === 0) return "No teacher answer was accepted.";
  return null;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** One-line summary of a report for the Train tab and receipts. */
export function describeDistillationReport(report: DistillationReport): string {
  if (report.status !== "completed" || !report.evaluation || !report.objective) {
    const first = report.rejections[0];
    return first ? `${report.status === "stopped" ? "Stopped" : "Rejected"}: ${first.message}` : "Not completed.";
  }
  const base = report.evaluation.originalStudent;
  const fused = report.evaluation.reloadedFusedExport;
  const kl = base.teacherKL !== null && fused.teacherKL !== null ? `, teacher KL ${base.teacherKL.toFixed(3)} → ${fused.teacherKL.toFixed(3)}` : "";
  return `${report.objective.label}${report.objective.topK ? ` (k=${report.objective.topK})` : ""}: held-out exact match ${percent(base.exactMatchRate)} → ${percent(fused.exactMatchRate)}, lenient ${percent(base.lenientMatchRate)} → ${percent(fused.lenientMatchRate)}${kl} (reloaded fused export vs original student, ${report.evaluation.heldOutExamples} items).`;
}
