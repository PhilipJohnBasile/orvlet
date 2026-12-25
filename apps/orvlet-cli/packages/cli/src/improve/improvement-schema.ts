// Schemas of reviewed agent improvement (specs/reviewed-agent-improvement.md). Every file of an
// improvement record is validated when read; nothing is trusted because it sits in the project.
import { z } from "zod";
import { evaluationAssertionSchema, evaluationResultSchema } from "@orvlet/shared/evaluations";

export const IMPROVEMENT_ID_PATTERN = /^imp-\d{8}-[0-9a-f]{8}$/u;
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
const commitSchema = z.string().regex(/^[0-9a-f]{40,64}$/u);
const caseNameSchema = z.string().min(1).max(80);

export const improvementFeedbackInputSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    approved: z.literal(true, { message: "Only an approved correction can be converted (approved: true)." }),
    reviewer: z.string().trim().min(1).max(80),
    task: z
      .object({
        prompt: z.string().trim().min(1).max(100_000),
        mode: z.enum(["build", "edit", "plan"]).optional(),
        timeout: z.number().int().min(10).max(3600).optional(),
      })
      .strict(),
    sourceRevision: z.string().trim().min(1).max(256).optional(),
    prediction: z.string().min(1).max(200_000),
    correction: z.string().trim().min(1).max(20_000),
    trajectory: z.string().trim().min(1).max(1024).optional(),
    check: z.array(evaluationAssertionSchema).min(1).max(20),
    heldOut: z.array(caseNameSchema).min(1).max(50),
    target: z.string().trim().min(1).max(1024),
    instruction: z.string().trim().min(1).max(20_000).optional(),
  })
  .strict();
export type ImprovementFeedbackInput = z.infer<typeof improvementFeedbackInputSchema>;

/** feedback.json: the approved input, with the source revision resolved to a commit. */
export const improvementFeedbackRecordSchema = improvementFeedbackInputSchema
  .omit({ trajectory: true, sourceRevision: true })
  .extend({
    id: z.string().regex(IMPROVEMENT_ID_PATTERN),
    createdAt: z.string().min(1),
    sourceRevision: z.string().min(1).max(256),
    sourceCommit: commitSchema,
    trajectory: z.object({ originalPath: z.string(), sha256: sha256Schema, bytes: z.number().int().nonnegative() }).strict().optional(),
  })
  .strict();
export type ImprovementFeedbackRecord = z.infer<typeof improvementFeedbackRecordSchema>;

export const improvementProposalSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(IMPROVEMENT_ID_PATTERN),
    target: z.string().min(1),
    targetKind: z.enum(["agents", "skill"]),
    baseSha256: sha256Schema,
    candidateSha256: sha256Schema,
    instruction: z.string().min(1),
    regressionCaseName: z.string().min(1),
    regressionCaseSha256: sha256Schema,
    heldOut: z.array(z.object({ name: caseNameSchema, file: z.string(), sha256: sha256Schema }).strict()).min(1),
    files: z.record(z.string(), sha256Schema),
  })
  .strict();
export type ImprovementProposal = z.infer<typeof improvementProposalSchema>;

export const improvementGateSchema = z
  .object({
    passed: z.boolean(),
    reasons: z.array(z.string()),
    regression: z.object({ baseline: z.number().int(), candidate: z.number().int(), total: z.number().int() }).strict(),
    heldOut: z
      .object({ baseline: z.number().int(), candidate: z.number().int(), total: z.number().int(), regressions: z.array(z.string()) })
      .strict(),
  })
  .strict();
export type ImprovementGate = z.infer<typeof improvementGateSchema>;

const conditionTotalsSchema = z
  .object({
    passed: z.number().int(),
    results: z.number().int(),
    totalTokens: z.number().int().nullable(),
    pricedCostUsd: z.number().nullable(),
    unpricedResults: z.number().int(),
    durationMs: z.number().int(),
  })
  .strict();

export const improvementEvaluationSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(IMPROVEMENT_ID_PATTERN),
    sequence: z.number().int().min(1),
    startedAt: z.string(),
    finishedAt: z.string(),
    models: z.array(z.string()).min(1),
    restricted: z.boolean(),
    baseSha256: sha256Schema,
    candidateSha256: sha256Schema,
    fixtures: z.record(z.string(), commitSchema),
    baseline: z.array(evaluationResultSchema),
    candidate: z.array(evaluationResultSchema),
    totals: z.object({ baseline: conditionTotalsSchema, candidate: conditionTotalsSchema }).strict(),
    gate: improvementGateSchema,
  })
  .strict();
export type ImprovementEvaluation = z.infer<typeof improvementEvaluationSchema>;

export const improvementAuditEventSchema = z
  .object({
    sequence: z.number().int().min(1),
    type: z.enum(["proposed", "evaluated", "adopted", "rolled-back"]),
    at: z.string(),
    actor: z.string().nullable(),
    details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    previousHash: z.string().nullable(),
    hash: sha256Schema,
  })
  .strict();
export type ImprovementAuditEvent = z.infer<typeof improvementAuditEventSchema>;

export const improvementPrivateHeadSchema = z
  .object({ id: z.string(), projectRoot: z.string(), events: z.number().int().min(1), head: sha256Schema })
  .strict();
