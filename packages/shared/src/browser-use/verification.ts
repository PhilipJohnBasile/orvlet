import { z } from "zod";

export const browserVerificationLabelSchema = z.string().trim().min(1).max(200);
export const browserVerificationReceiptSchema = z
  .object({
    verificationId: z.string().uuid(),
    label: browserVerificationLabelSchema,
    checkedUrl: z.string().max(32_768),
    checkedAt: z.number().int().nonnegative(),
    outcome: z.enum(["passed", "failed", "error", "cancelled", "stale"]),
    message: z.string().max(2_000).optional(),
    workspaceKey: z.string().min(1),
    remoteSessionId: z.string().min(1).optional(),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    browserId: z.string().min(1),
    browserGeneration: z.number().int().nonnegative(),
    tabId: z.string(),
    revealToken: z.string().max(512).optional(),
  })
  .strict();
export type BrowserVerificationReceipt = z.infer<typeof browserVerificationReceiptSchema>;

export const browserVerificationRevealRequestSchema = z
  .object({
    verification: browserVerificationReceiptSchema,
    workspaceKey: z.string().min(1),
    remoteSessionId: z.string().min(1).optional(),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
  })
  .strict();
export type BrowserVerificationRevealRequest = z.infer<
  typeof browserVerificationRevealRequestSchema
>;
export interface BrowserVerificationRevealResult {
  revealed: boolean;
  reason?: string;
}
