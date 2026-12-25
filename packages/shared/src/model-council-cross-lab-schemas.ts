// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Two-wave turn state, fault lines, ballots, and ratification schemas (specs/cross-lab-5x5-council.md).
import { z } from "zod";
import { COUNCIL_MAX_SEATS, comparisonModelIdSchema } from "./model-council-config.js";
import {
  CROSS_LAB_MAX_CONSENSUS_POINTS,
  CROSS_LAB_MAX_FAULT_LINES,
  CROSS_LAB_MAX_MOTIONS,
  crossLabMotionIdSchema,
  crossLabMotionSchema,
  crossLabSeatIdSchema,
} from "./model-council-cross-lab-primitives.js";
import {
  councilMinoritySentinelSchema,
  councilTelemetrySchema,
  councilTrajectorySummarySchema,
} from "./model-council-v2.js";

export * from "./model-council-cross-lab-primitives.js";

export const crossLabStageSchema = z.enum([
  "wave1_running",
  "fault_line_synthesis",
  "awaiting_ballot_approval",
  "wave2_running",
  "tallying",
  "ratified",
  "deadlocked",
  "cancelled",
  "error",
]);
export type CrossLabStage = z.infer<typeof crossLabStageSchema>;

export const crossLabWave1SeatResultSchema = z.object({
  seatId: crossLabSeatIdSchema,
  seatIndex: z.number().int().min(0).max(COUNCIL_MAX_SEATS - 1),
  title: z.string().trim().min(1).max(120),
  configuredModel: comparisonModelIdSchema,
  resolvedModel: comparisonModelIdSchema,
  usedFallback: z.boolean().optional(),
  taskId: z.string().min(1).max(128).optional(),
  status: z.enum(["pending", "done", "error"]),
  text: z.string(),
  filesInspected: z.array(z.string().max(512)).max(64).optional(),
  error: z.string().max(2000).optional(),
  durationMs: z.number().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
}).strict();
export type CrossLabWave1SeatResult = z.infer<typeof crossLabWave1SeatResultSchema>;

export const crossLabFaultLineSideSchema = z.object({
  seatIds: z.array(crossLabSeatIdSchema).min(1).max(COUNCIL_MAX_SEATS),
  claim: z.string().trim().min(1).max(600),
}).strict();
export type CrossLabFaultLineSide = z.infer<typeof crossLabFaultLineSideSchema>;

export const crossLabFaultLineSchema = z.object({
  id: z.string().regex(/^FL[1-9]\d{0,2}$/u),
  topic: z.string().trim().min(1).max(160),
  sides: z.array(crossLabFaultLineSideSchema).min(1).max(COUNCIL_MAX_SEATS),
  decisiveQuestion: z.string().trim().min(1).max(400),
}).strict();
export type CrossLabFaultLine = z.infer<typeof crossLabFaultLineSchema>;

export const crossLabFaultLineSynthesisSchema = z.object({
  status: z.enum(["pending", "done", "error"]),
  chairModel: comparisonModelIdSchema,
  consensusPoints: z.array(z.string().trim().min(1).max(500)).max(CROSS_LAB_MAX_CONSENSUS_POINTS),
  faultLines: z.array(crossLabFaultLineSchema).max(CROSS_LAB_MAX_FAULT_LINES),
  motions: z.array(crossLabMotionSchema).max(CROSS_LAB_MAX_MOTIONS),
  durationMs: z.number().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  error: z.string().max(2000).optional(),
  createdAt: z.number(),
}).strict();
export type CrossLabFaultLineSynthesis = z.infer<typeof crossLabFaultLineSynthesisSchema>;

export const crossLabDispositionSchema = z.enum(["concede", "rebut", "amend", "agree"]);
export type CrossLabDisposition = z.infer<typeof crossLabDispositionSchema>;

export const crossLabPeerCrossExamSchema = z.object({
  targetSeatId: crossLabSeatIdSchema,
  disposition: crossLabDispositionSchema,
  claimRef: z.string().trim().min(1).max(320),
  response: z.string().trim().min(1).max(1200),
}).strict();
export type CrossLabPeerCrossExam = z.infer<typeof crossLabPeerCrossExamSchema>;

export const crossLabVoteChoiceSchema = z.enum(["YES", "NO", "AMEND"]);
export type CrossLabVoteChoice = z.infer<typeof crossLabVoteChoiceSchema>;

export const crossLabMotionVoteSchema = z.object({
  motionId: crossLabMotionIdSchema,
  vote: crossLabVoteChoiceSchema,
  amendmentText: z.string().trim().min(1).max(600).optional(),
  killSwitchAddition: z.string().trim().min(1).max(320).optional(),
  rationale: z.string().trim().min(1).max(600),
  confidence: z.number().min(0).max(1).optional(),
}).strict();
export type CrossLabMotionVote = z.infer<typeof crossLabMotionVoteSchema>;

export const crossLabWave2BallotSchema = z.object({
  seatId: crossLabSeatIdSchema,
  seatIndex: z.number().int().min(0).max(COUNCIL_MAX_SEATS - 1),
  resolvedModel: comparisonModelIdSchema,
  taskId: z.string().min(1).max(128).optional(),
  status: z.enum(["pending", "done", "invalid_ballot", "error"]),
  rawText: z.string(),
  peerCrossExam: z.array(crossLabPeerCrossExamSchema).max(COUNCIL_MAX_SEATS),
  votes: z.array(crossLabMotionVoteSchema).max(CROSS_LAB_MAX_MOTIONS),
  retriedSchemaRepair: z.boolean().optional(),
  error: z.string().max(2000).optional(),
  durationMs: z.number().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
}).strict();
export type CrossLabWave2Ballot = z.infer<typeof crossLabWave2BallotSchema>;

export const crossLabMotionOutcomeSchema = z.enum([
  "ratified",
  "ratified_with_amendments",
  "rejected",
  "deadlocked",
]);
export type CrossLabMotionOutcome = z.infer<typeof crossLabMotionOutcomeSchema>;

export const crossLabMotionTallySchema = z.object({
  motionId: crossLabMotionIdSchema,
  title: z.string().trim().min(1).max(160),
  proposal: z.string().trim().min(1).max(1200),
  votingRule: z.enum(["majority", "supermajority", "unanimous"]),
  yesCount: z.number().int().nonnegative(),
  noCount: z.number().int().nonnegative(),
  amendCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  quorumMet: z.boolean(),
  outcome: crossLabMotionOutcomeSchema,
  acceptedAmendments: z.array(z.string().trim().min(1).max(600)).max(COUNCIL_MAX_SEATS),
  mergedAcceptanceGates: z.array(z.string().trim().min(1).max(320)).max(16),
  mergedKillSwitches: z.array(z.string().trim().min(1).max(320)).max(16),
  seatVotes: z.array(z.object({
    seatId: crossLabSeatIdSchema,
    vote: crossLabVoteChoiceSchema,
    rationale: z.string().max(600),
    amendmentText: z.string().max(600).optional(),
  }).strict()).max(COUNCIL_MAX_SEATS),
}).strict();
export type CrossLabMotionTally = z.infer<typeof crossLabMotionTallySchema>;

export const crossLabRatificationSchema = z.object({
  status: z.enum(["ratified", "deadlocked", "error"]),
  decisionId: z.string().regex(/^D-\d{2,6}$/u).optional(),
  chairModel: comparisonModelIdSchema,
  motionTallies: z.array(crossLabMotionTallySchema).max(CROSS_LAB_MAX_MOTIONS),
  actionPlan: z.string().max(12_000),
  telemetry: councilTelemetrySchema.optional(),
  minoritySentinel: councilMinoritySentinelSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  error: z.string().max(2000).optional(),
  createdAt: z.number(),
}).strict();
export type CrossLabRatification = z.infer<typeof crossLabRatificationSchema>;

export const crossLabTurnStateSchema = z.object({
  stage: crossLabStageSchema,
  executionMode: z.enum(["text-only", "read-only-agent"]),
  quorum: z.number().int().min(2).max(COUNCIL_MAX_SEATS),
  wave1: z.array(crossLabWave1SeatResultSchema).min(2).max(COUNCIL_MAX_SEATS),
  trajectorySummaries: z.array(councilTrajectorySummarySchema).max(COUNCIL_MAX_SEATS).optional(),
  faultLineSynthesis: crossLabFaultLineSynthesisSchema.optional(),
  approvedMotions: z.array(crossLabMotionSchema).max(CROSS_LAB_MAX_MOTIONS).optional(),
  wave2: z.array(crossLabWave2BallotSchema).max(COUNCIL_MAX_SEATS).optional(),
  ratification: crossLabRatificationSchema.optional(),
  error: z.string().max(2000).optional(),
}).strict();
export type CrossLabTurnState = z.infer<typeof crossLabTurnStateSchema>;
