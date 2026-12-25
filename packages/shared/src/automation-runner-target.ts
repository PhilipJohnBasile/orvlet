// Scheduled automations on a user-owned runner (specs/runner-scheduled-automations-row1361.md): the
// execution target an automation may name, runtime-validated wherever it is stored or read.
import { z } from "zod";

export const AUTOMATION_RUNNER_MAX_MINUTES = 240;
export const AUTOMATION_RUNNER_DEFAULT_MINUTES = 30;

export const automationExecutionTargetSchema = z
  .object({
    kind: z.literal("runner"),
    /** Runner environment name (`orvlet env add`, Settings → Environments). */
    environment: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u),
    /** The environment's identity the user saw when choosing it; a changed environment is refused. */
    expectedIdentity: z.string().min(1).max(8192),
    /** Runner exec mode; nobody is present, so anything that would ask is denied. */
    mode: z.enum(["plan", "build", "edit"]).default("build"),
    maxMinutes: z.number().int().min(1).max(AUTOMATION_RUNNER_MAX_MINUTES).default(AUTOMATION_RUNNER_DEFAULT_MINUTES),
  })
  .strict();
export type AutomationExecutionTarget = z.infer<typeof automationExecutionTargetSchema>;

/** The stored target, or undefined when absent or unreadable (an unreadable target is never run locally instead). */
export function parseAutomationExecutionTarget(raw: string | null | undefined): AutomationExecutionTarget | "unreadable" | undefined {
  if (!raw) return undefined;
  try {
    const parsed = automationExecutionTargetSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : "unreadable";
  } catch {
    return "unreadable";
  }
}
