import { isRemoteWorkspaceIdentity } from "../remote-workspace-identity.js";
import { z } from "zod";
import {
  COUNCIL_MAX_CRITERIA,
  COUNCIL_MAX_SEATS,
  CROSS_LAB_MAX_MOTIONS,
  comparisonAnswerSchema,
  comparisonCouncilVerdictSchema,
  comparisonModelIdSchema,
  councilPresetIdSchema,
  councilProtocolSchema,
  councilRubricCriterionSchema,
  councilRubricScoreSchema,
  councilScoreSchema,
  councilSeatConfigSchema,
  crossLabExecutionModeSchema,
  crossLabMotionSchema,
  crossLabMotionTallySchema,
  crossLabRosterPresetIdSchema,
  decisionIdSchema,
  MODEL_COMPARISON_TITLE_MAX,
} from "../model-comparisons.js";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";

const requestScope = {
  requestId: z.string().min(1).max(300),
  sessionId: z.string().min(1).max(200),
  workspace: orvletWorkspaceRefSchema,
};
const delegateModelsSchema = z.array(comparisonModelIdSchema).min(2).max(COUNCIL_MAX_SEATS);

export const conveneCouncilInputSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(32_000).describe("Standalone question or candidate for the council to assess."),
  title: z.string().trim().min(1).max(MODEL_COMPARISON_TITLE_MAX).optional(),
  preset: councilPresetIdSchema.default("decision"),
  protocol: councilProtocolSchema.optional(),
  executionMode: crossLabExecutionModeSchema.optional(),
  rosterPresetId: crossLabRosterPresetIdSchema.optional(),
  quorum: z.number().int().min(2).max(COUNCIL_MAX_SEATS).optional(),
  autoAdvanceWave2: z.boolean().optional(),
  initialMotions: z.array(crossLabMotionSchema).max(CROSS_LAB_MAX_MOTIONS).optional(),
  models: delegateModelsSchema.optional(),
  chairModel: comparisonModelIdSchema.optional(),
  rubric: z.array(councilRubricCriterionSchema).min(1).max(COUNCIL_MAX_CRITERIA).optional(),
  targetBar: z.number().min(1).max(10).optional(),
  dissenterModel: comparisonModelIdSchema.optional(),
  seatRoles: z.record(comparisonModelIdSchema, councilSeatConfigSchema.shape.role.unwrap()).optional(),
});

export const orvletConveneCouncilRequestParamsSchema = conveneCouncilInputSchema.extend(requestScope);
export type OrvletConveneCouncilRequestParams = z.infer<typeof orvletConveneCouncilRequestParamsSchema>;
export const orvletConveneCouncilCancelledNotificationParamsSchema = z.strictObject(requestScope);

const scoreSchema = councilScoreSchema.omit({ modelIndex: true }).extend({ model: comparisonModelIdSchema });
const verdictSchema = comparisonCouncilVerdictSchema.pick({
  consensus: true,
  disagreements: true,
  dissenterHighlights: true,
  recommendation: true,
  error: true,
  durationMs: true,
}).extend({
  status: z.enum(["done", "error"]),
  scores: z.array(scoreSchema).min(2).max(COUNCIL_MAX_SEATS).optional(),
  rubricScores: z.array(scoreSchema.extend({
    criterionId: councilRubricScoreSchema.shape.criterionId,
  })).max(COUNCIL_MAX_SEATS * COUNCIL_MAX_CRITERIA).optional(),
});

const successSchema = z.strictObject({
  ok: z.literal(true),
  comparisonId: z.string().min(1).max(64),
  turnId: z.string().min(1).max(64),
  title: z.string().max(MODEL_COMPARISON_TITLE_MAX),
  preset: councilPresetIdSchema,
  protocol: councilProtocolSchema.optional(),
  decisionId: decisionIdSchema.optional(),
  effectiveVotes: z.number().min(1).max(COUNCIL_MAX_SEATS).optional(),
  motionTallies: z.array(crossLabMotionTallySchema).max(CROSS_LAB_MAX_MOTIONS).optional(),
  chairModel: comparisonModelIdSchema,
  delegateModels: delegateModelsSchema,
  delegates: z.array(comparisonAnswerSchema.omit({ modelIndex: true, status: true }).extend({
    model: comparisonModelIdSchema,
    status: z.enum(["done", "error"]),
  })).min(2).max(COUNCIL_MAX_SEATS),
  verdict: verdictSchema,
  barResult: z.strictObject({ target: z.number().min(1).max(10), passed: z.boolean() }).optional(),
});
const failureSchema = z.strictObject({
  ok: z.literal(false),
  code: z.enum(["unavailable", "remote_unsupported", "insufficient_models", "invalid_request", "cancelled", "failed"]),
  message: z.string().min(1).max(2000),
});

export const orvletConveneCouncilResponseSchema = z.discriminatedUnion("ok", [successSchema, failureSchema]);
export type OrvletConveneCouncilResponse = z.infer<typeof orvletConveneCouncilResponseSchema>;

export const CONVENE_COUNCIL_HOST_TIMEOUT_MS = 300_000;
export function isRemoteCouncilSession(remoteSessionId?: string | null, workspaceIdentity?: string | null): boolean {
  return Boolean(remoteSessionId) || isRemoteWorkspaceIdentity(workspaceIdentity?.trim() ?? "");
}

export const CONVENE_COUNCIL_REMOTE_MESSAGE = "Councils run on this Mac only. Open a local project to convene a council.";

/** Small persisted timeline projection, independent of the model-facing text budget. */
export const conveneCouncilDisplaySchema = z.strictObject({
  kind: z.literal("model_council"),
  result: z.discriminatedUnion("ok", [
    successSchema.omit({ delegates: true, turnId: true }).extend({
      verdict: verdictSchema.pick({ status: true, consensus: true, recommendation: true, scores: true, error: true }),
    }),
    failureSchema,
  ]),
});
