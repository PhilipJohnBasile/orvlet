/**
 * Main → window requests for the phone's scheduled-task editor (row 3219, specs/remote-control.md,
 * "Opt-in phone pages"). The window owns the automation service, so Main relays one operation to it and waits
 * for the answer; Main keeps no schedule state. Pure schemas.
 */
import { z } from "zod";

export const REMOTE_PHONE_OP_NAMES = ["schedules.list", "schedules.create", "schedules.update", "schedules.setEnabled", "schedules.delete"] as const;

export const remoteControlPhoneOpRequestSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    op: z.enum(REMOTE_PHONE_OP_NAMES),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().max(4096).optional(),
    automationId: z.string().min(1).max(128).optional(),
    input: z
      .object({
        title: z.string().max(200).optional(),
        prompt: z.string().max(20_000).optional(),
        cronExpr: z.string().max(100).optional(),
        model: z.object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(200) }).strict().nullable().optional(),
        enabled: z.boolean().optional(),
        baseBranch: z.string().max(200).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type RemoteControlPhoneOpRequest = z.infer<typeof remoteControlPhoneOpRequestSchema>;

export const remoteControlPhoneOpResultSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    ok: z.boolean(),
    message: z.string().max(300).optional(),
    data: z.unknown().optional(),
  })
  .strict();
export type RemoteControlPhoneOpResult = z.infer<typeof remoteControlPhoneOpResultSchema>;

/** What the phone sees of one scheduled task. */
export interface PhoneScheduleView {
  automationId: string;
  title: string;
  prompt: string;
  cronExpr: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastError: string | null;
  model: { providerId: string; modelId: string } | null;
  /** The base branch each run starts from, when set (specs/scheduled-tasks.md, "Base branch"). */
  baseBranch?: string;
  lifecycleStatus: string;
}
