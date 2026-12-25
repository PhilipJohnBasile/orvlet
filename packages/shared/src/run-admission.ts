// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

/**
 * Host run admission (specs/role-budget-administration.md, "Run admission"; specs/guardian-learner-
 * profiles.md, "Enforcement"). The agent's CommandInbox asks the owning Local Host before it admits a
 * command that starts a run. The Host is the single policy owner: it checks the person's role and run
 * budgets (row 1509) and the learner policy of this Mac (row 1513), and answers allow (with the
 * reservation to settle and any turn-scoped tool limits) or reject. The agent never decides policy.
 */

/** The person a relayed member message runs for, as bound by the Host that relayed it. */
export const runPrincipalSchema = z.object({ personId: z.string().trim().min(1).max(200) }).strict();
export type RunPrincipal = z.infer<typeof runPrincipalSchema>;

export const RUN_ADMISSION_COMMAND_TYPES = ["sendText", "sendDesignImplementation"] as const;

export const orvletAdmitRunRequestParamsSchema = z
  .object({
    /** The admitting command's id: one reservation per command, also across a retried request. */
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    commandType: z.enum(RUN_ADMISSION_COMMAND_TYPES),
    principal: runPrincipalSchema.optional(),
  })
  .strict();
export type OrvletAdmitRunRequestParams = z.infer<typeof orvletAdmitRunRequestParamsSchema>;

export const orvletAdmitRunResponseSchema = z.discriminatedUnion("verdict", [
  z
    .object({
      verdict: z.literal("allow"),
      /** Present when a budget reservation was made; the agent settles it exactly once. */
      reservationId: z.string().min(1).max(200).optional(),
      /** Tools the run may not use (for example a learner policy turning memory off). */
      toolDisallowlist: z.array(z.string().min(1).max(100)).max(64).optional(),
      /** The run must start now; a busy task refuses it rather than queueing it past this admission. */
      startNowOnly: z.boolean().optional(),
      /** The task's memory must be off (a learner policy turned memory off); the agent refuses otherwise. */
      requireMemoryOff: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      verdict: z.literal("reject"),
      reasonCode: z.string().regex(/^policy\.[A-Za-z]+$/u),
      message: z.string().min(1).max(500),
    })
    .strict(),
]);
export type OrvletAdmitRunResponse = z.infer<typeof orvletAdmitRunResponseSchema>;

export const RUN_SETTLEMENT_OUTCOMES = ["completed", "failed", "cancelled", "notStarted"] as const;

export const orvletSettleRunRequestParamsSchema = z
  .object({
    reservationId: z.string().trim().min(1).max(200),
    sessionId: z.string().trim().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    outcome: z.enum(RUN_SETTLEMENT_OUTCOMES),
    /** Actual tokens the usage store recorded for the run; absent when it could not be read. */
    actualTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type OrvletSettleRunRequestParams = z.infer<typeof orvletSettleRunRequestParamsSchema>;

export const orvletSettleRunResponseSchema = z
  .object({ ok: z.boolean(), message: z.string().max(500).optional() })
  .strict();
export type OrvletSettleRunResponse = z.infer<typeof orvletSettleRunResponseSchema>;

/** Environment flag the Local Host sets on the agent it starts: ask it before admitting runs. */
export const RUN_ADMISSION_ENV = "ORVLET_HOST_RUN_ADMISSION";
