// The Linear label trigger (specs/linear-issue-tasks.md "Watching a label") and the private
// scheduler/Main/Local Host messages that read one page of labelled issues. The Linear key never
// leaves the Local Host; the scheduler sees issue summaries only.
import { z } from "zod";
import { InvalidAutomationEventTriggerError } from "./automation-event-trigger-error.js";
import { normalizeWholeTriggerSeconds } from "./automation-trigger-validation.js";

export interface OrvletAutomationLinearLabelTrigger {
  /** A Linear issue with this label (and team, when set) is created after the watch started. */
  kind: "linear-label";
  label: string;
  /** Empty means every team the key can read. */
  teamKey: string;
  pollSeconds: number;
}

export const LINEAR_LABEL_TRIGGER_LABEL = "When a Linear issue gets a label";
export const LINEAR_LABEL_DEFAULT_POLL_SECONDS = 300;
export const LINEAR_LABEL_POLL_LIMITS = { min: 60, max: 3600 } as const;
export const LINEAR_LABEL_MAX_CHARS = 200;
export const LINEAR_TRIGGER_NO_KEY_ERROR = "Linear triggers need a Linear API key in Settings → Connectors → Linear.";
const TEAM_KEY = /^[A-Z0-9]{1,10}$/u;

export function normalizeLinearLabelTrigger(input: object): OrvletAutomationLinearLabelTrigger {
  const record = input as { label?: unknown; teamKey?: unknown; pollSeconds?: unknown };
  const label = typeof record.label === "string" ? record.label.trim() : "";
  const teamKey = typeof record.teamKey === "string" ? record.teamKey.trim().toUpperCase() : "";
  if (!label) throw new InvalidAutomationEventTriggerError("Enter the Linear label to watch.");
  if (label.length > LINEAR_LABEL_MAX_CHARS || /[\r\n]/u.test(label) || label.includes("\u0000")) {
    throw new InvalidAutomationEventTriggerError(`The Linear label must be one line of at most ${LINEAR_LABEL_MAX_CHARS} characters.`);
  }
  if (teamKey && !TEAM_KEY.test(teamKey)) {
    throw new InvalidAutomationEventTriggerError("Enter a Linear team key such as ENG, or leave it empty.");
  }
  return {
    kind: "linear-label",
    label,
    teamKey,
    pollSeconds: normalizeWholeTriggerSeconds(record.pollSeconds, LINEAR_LABEL_DEFAULT_POLL_SECONDS, LINEAR_LABEL_POLL_LIMITS, "Check every"),
  };
}

export function describeLinearLabelTrigger(trigger: OrvletAutomationLinearLabelTrigger): string {
  return `${LINEAR_LABEL_TRIGGER_LABEL}: ${trigger.label}${trigger.teamKey ? ` (${trigger.teamKey})` : ""}`;
}

const automationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

export const automationLinearIssuesRequestSchema = z
  .object({
    type: z.literal("automation-linear-issues-request"),
    requestId: z.string().uuid(),
    automationId: automationIdSchema,
  })
  .strict();

export const automationLinearIssueSummarySchema = z
  .object({
    id: z.string().min(1).max(64),
    identifier: z.string().regex(/^[A-Z0-9]{1,10}-\d{1,9}$/u),
    title: z.string().max(1024 * 4),
    url: z.string().url().max(2048),
    createdAt: z.string().max(100),
  })
  .strict();

export const automationLinearIssuesResultSchema = z
  .object({
    type: z.literal("automation-linear-issues-result"),
    requestId: z.string().uuid(),
    issues: z.array(automationLinearIssueSummarySchema).max(50).nullable(),
    /** English, free of the key and of Linear's own error text. */
    error: z.string().max(300).optional(),
  })
  .strict();

export type AutomationLinearIssuesRequest = z.infer<typeof automationLinearIssuesRequestSchema>;
export type AutomationLinearIssuesResult = z.infer<typeof automationLinearIssuesResultSchema>;
export type AutomationLinearIssueSummary = z.infer<typeof automationLinearIssueSummarySchema>;
