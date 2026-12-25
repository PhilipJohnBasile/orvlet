// SPDX-License-Identifier: Apache-2.0
// Clean-room ACP v1.35.0 protocol contract additions derived from the official Apache-2.0
// Agent Client Protocol schema (specs/acp.md, specs/dec-2026-audit-council-upgrades.md).
import { z } from "zod";
import { isAbsoluteWorkspacePath } from "./editorCompletions.js";

export const ACP_SCHEMA_VERSION_V135 = "1.35.0" as const;

export const acpPlanEntryStatusSchema = z.enum(["pending", "in_progress", "completed", "failed", "skipped"]);

export const acpPlanEntrySchema = z
  .object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(500),
    status: acpPlanEntryStatusSchema,
    priority: z.enum(["low", "medium", "high"]).optional(),
  })
  .strict();

export const acpPlanUpdateNotificationSchema = z
  .object({
    method: z.literal("session/plan_update"),
    params: z
      .object({
        sessionId: z.string().min(1).max(256),
        revision: z.number().int().nonnegative(),
        entries: z.array(acpPlanEntrySchema).max(100),
      })
      .strict(),
  })
  .strict();
export type AcpPlanUpdateNotification = z.infer<typeof acpPlanUpdateNotificationSchema>;

export const acpSubagentRecordSchema = z
  .object({
    subagentId: z.string().min(1).max(256),
    parentSessionId: z.string().min(1).max(256),
    role: z.string().min(1).max(120),
    status: z.enum(["running", "waiting", "completed", "failed", "cancelled"]),
    workspacePath: z.string().min(1).max(4096).refine(isAbsoluteWorkspacePath, "Expected absolute path.").optional(),
    workspaceIdentity: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type AcpSubagentRecord = z.infer<typeof acpSubagentRecordSchema>;

export const acpAuthMethodTerminalSchema = z
  .object({
    type: z.literal("terminal"),
    methodId: z.string().min(1).max(128),
    displayName: z.string().min(1).max(200),
    command: z.string().min(1).max(512),
    args: z.array(z.string().max(512)).max(32).default([]),
    supportsLogout: z.boolean().default(true),
  })
  .strict();
export type AcpAuthMethodTerminal = z.infer<typeof acpAuthMethodTerminalSchema>;

export const acpAuthLogoutRequestSchema = z
  .object({
    method: z.literal("auth/logout"),
    params: z
      .object({
        methodId: z.string().min(1).max(128),
        revokeRemoteSession: z.boolean().default(true),
      })
      .strict(),
  })
  .strict();
export type AcpAuthLogoutRequest = z.infer<typeof acpAuthLogoutRequestSchema>;

export const acpElicitationResponseSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    action: z.enum(["accept", "decline", "cancel"]),
    requesterLabel: z.string().min(1).max(256).optional(),
    verifiedRequester: z.boolean().default(false),
    values: z.record(z.string().max(128), z.unknown()).optional(),
  })
  .strict();
export type AcpElicitationResponse = z.infer<typeof acpElicitationResponseSchema>;

export const acpAdditionalDirectoriesRequestSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    additionalDirectories: z
      .array(
        z
          .object({
            path: z.string().min(1).max(4096).refine(isAbsoluteWorkspacePath, "Expected absolute path."),
            readOnly: z.boolean().default(true),
            workspaceIdentity: z.string().min(1).max(2048).optional(),
          })
          .strict(),
      )
      .max(16),
  })
  .strict();
export type AcpAdditionalDirectoriesRequest = z.infer<typeof acpAdditionalDirectoriesRequestSchema>;

export function parseAcpV135PlanUpdate(raw: unknown): AcpPlanUpdateNotification {
  return acpPlanUpdateNotificationSchema.parse(raw);
}

export function parseAcpV135AdditionalDirectories(raw: unknown): AcpAdditionalDirectoriesRequest {
  return acpAdditionalDirectoriesRequestSchema.parse(raw);
}
