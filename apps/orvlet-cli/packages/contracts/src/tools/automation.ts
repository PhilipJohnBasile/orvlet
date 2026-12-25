// ============================================================
// Cron automation tools - session-level scheduled task management
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

const nonEmptyString = z.string().trim().min(1);
// contracts still uses Zod 3, while the shared protocol uses Zod 4; schemas from different versions cannot be combined.
// Field Contract and shared ModelSelection must stay consistent; after unifying the Zod version, remove the local declaration.
const cronModelSelectionSchema = z
  .object({
    providerId: nonEmptyString,
    modelId: nonEmptyString,
    options: z
      .object({
        reasoningLevel: nonEmptyString.optional(),
        maxOutputTokens: contractInteger().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** The sole criterion for determining a relative task is that delayMinutes is a non-null number for the relative delay.
 * delayMinutes is nullable; normal cron creation must pass null—
 * Old callers whose field/provider retains null will either fail to parse directly, or in
 * the `!== null` check, undefined takes the relative branch, turning a recurring task into a one-time task.
 * undefined and null both mean "non-relative", and both are backward-compatible with the { cron, prompt, title } protocol. */
export function hasRelativeDelayMinutes(input: { delayMinutes?: number | null }): boolean {
  return typeof input.delayMinutes === "number";
}

export const CronCreateInputSchema = z
  .object({
    cron: nonEmptyString
      .optional()
      .describe(
        "Standard 5-field cron expression in the user's local timezone: minute hour day-of-month month day-of-week. Use it only for an absolute named date/time or a recurring schedule; required unless delayMinutes is set. For any relative delay such as 'in 8 minutes'/'8 after a minute' or 'in 2 hours'/'2 after an hour', omit cron and use delayMinutes instead — never convert a relative phrase into a fixed clock time or calendar date, because a just-passed one-shot time silently rolls a full year forward. Examples: '*/20 * * * *' means every 20 minutes, '0 * * * *' means hourly, and '0 9 * * 1-5' means weekdays at 09:00. Do not convert to UTC.",
      ),
    delayMinutes: contractInteger()
      .positive()
      .max(525_600)
      .nullable()
      .optional()
      .describe(
        "For any relative delay from now — 'in 3 minutes' (3), '8 after a minute' (8), 'in 2 hours' (120), 'later'/'later' — set the exact positive delay in whole minutes and omit cron. The host calculates the future local schedule from its real current clock, so never compute an absolute time or cron yourself. For an absolute named date/time or a recurring schedule, omit it (or set null) and provide cron.",
      ),
    prompt: nonEmptyString.describe(
      "Complete prompt to send at every scheduled fire. Include all instructions needed when the automation runs. Describe the final work directly; do not ask it to create or schedule another automation or call CronCreate.",
    ),
    title: nonEmptyString.describe(
      "Concise automation title that preserves the user's natural-language schedule phrase verbatim. For example, for 'Every one 20 A minute reminds me of drinking water', use 'Every one 20 Minutes of drinking water', not 'Drinking water reminds'.",
    ),
    recurring: z
      .boolean()
      .optional()
      .describe(
        "true (default) repeats until paused or deleted. false creates a finite automation; without maxRuns it runs once.",
      ),
    maxRuns: contractInteger()
      .positive()
      .optional()
      .describe(
        "Maximum successful scheduled dispatch count. Use only with recurring=false; omit for a one-shot automation (defaults to 1).",
      ),
    // Session-side "scheduled repeat" carrier. Every N minutes/hours/days/weeks/months/years, and likewise in the UI.
    // The real interval is carried by the host scheduleRule; cron is only a legal compatibility display.
    // Do not allow the cron field ranges (minute 59, hour 24, day-of-month 31, month 12) to change the real frequency.
    // carrier and delayMinutes (and one-time) are mutually exclusive.
    intervalUnit: z
      .enum(["minute", "hourly", "daily", "weekly", "monthly", "yearly"])
      .optional()
      .describe(
        "Custom recurring interval unit for every N minutes/hours/days/weeks/months/years. Pair with interval (1-200) for every N-unit request, even if cron can express N; submit a legal compatible cron whose time/day slots are used by the scheduleRule. Omit both for ordinary calendar cron schedules.",
      ),
    interval: contractInteger()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Integer interval from 1 to 200 paired with intervalUnit. The host carries the real interval via scheduleRule; the compatible cron is only a legal display expression. Must be set together with intervalUnit.",
      ),
  })
  .strict()
  .refine((input) => hasRelativeDelayMinutes(input) || input.cron !== undefined, {
    message: "cron is required when delayMinutes is not set",
    path: ["cron"],
  })
  .refine((input) => !hasRelativeDelayMinutes(input) || input.cron === undefined, {
    message: "a relative delay must omit cron; the host computes the schedule from its real clock",
    path: ["cron"],
  })
  .refine((input) => !hasRelativeDelayMinutes(input) || input.recurring !== true, {
    message: "a relative delay creates a one-shot automation and cannot use recurring=true",
    path: ["recurring"],
  })
  .refine((input) => !hasRelativeDelayMinutes(input) || input.maxRuns === undefined, {
    message: "a relative delay runs once and cannot use maxRuns",
    path: ["maxRuns"],
  })
  // intervalUnit+interval is a periodic carrier; a relative delay and a one-time delayMinutes conflict semantically.
  // (periodic vs one-time; the same field would create a contradictory state, so it must be rejected in the contract (with the service defending this elsewhere).
  .refine((input) => input.intervalUnit === undefined || !hasRelativeDelayMinutes(input), {
    message: "intervalUnit is a recurring carrier and cannot combine with a relative delayMinutes",
    path: ["intervalUnit"],
  })
  // intervalUnit and interval must be paired: one alone cannot determine the real interval, so reject.
  .refine((input) => (input.intervalUnit === undefined) === (input.interval === undefined), {
    message: "intervalUnit and interval must be set together",
    path: ["interval"],
  })
  // The carrier definition is a long, unlimited cycle; one-time / a limited number of times conflicts with its scheduling.
  .refine((input) => input.intervalUnit === undefined || input.recurring !== false, {
    message: "intervalUnit is a recurring carrier and requires recurring=true",
    path: ["recurring"],
  })
  .refine((input) => input.intervalUnit === undefined || input.maxRuns === undefined, {
    message: "intervalUnit is a recurring carrier and cannot combine with maxRuns",
    path: ["maxRuns"],
  });
export type CronCreateInput = z.infer<typeof CronCreateInputSchema>;
export const CronCreateInputJsonSchema = lazyToolJsonSchema(CronCreateInputSchema);

const CronUpdateInputObjectSchema = z
  .object({
    id: nonEmptyString.describe("Automation id returned by CronCreate or CronList"),
    cron: nonEmptyString
      .optional()
      .describe(
        "Replacement standard 5-field cron expression in the user's local timezone. Omit to preserve the existing schedule. Do not convert to UTC.",
      ),
    prompt: nonEmptyString
      .optional()
      .describe(
        "Replacement prompt for future scheduled fires. Omit to preserve the existing prompt.",
      ),
    // title: When possible, if the model changes cron/prompt it will leave the old time or old task in the title.
    // The session update must be surfaced with the final title, so the same in-place update stays synchronized and consistent.
    title: nonEmptyString.describe(
      "Required synchronized automation title describing the task after this update. Keep the user's natural-language schedule phrase consistent with cron (for example, changing every 5 minutes to every 6 minutes must also change the title), and update the title when the prompt meaning changes.",
    ),
    recurring: z
      .boolean()
      .optional()
      .describe(
        "Replacement recurrence mode. true repeats indefinitely and clears any old finite maxRuns limit; false is finite. Do not combine true with a numeric maxRuns.",
      ),
    maxRuns: contractInteger()
      .positive()
      .nullable()
      .optional()
      .describe(
        "Replacement maximum successful scheduled dispatch count for recurring=false. null clears the existing limit and is valid only when recurring=true is included in the same update; when recurring=true is supplied without maxRuns, the service clears the old limit automatically.",
      ),
    // Customized Repeat carrier, The word with create Side of intervalUnit+interval (Every one N Unit of unification scheduleRule to execute).
    intervalUnit: z
      .enum(["minute", "hourly", "daily", "weekly", "monthly", "yearly"])
      .optional()
      .describe(
        "Switch this automation to a long recurring interval whose step exceeds a cron field ceiling (hourly N>24, daily N>31, etc.). Pair with interval and submit a legal compatible cron (omit cron to keep the existing schedule's minute).",
      ),
    interval: contractInteger()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Positive integer interval paired with intervalUnit. Must be set together with intervalUnit.",
      ),
  })
  .strict();

const CRON_UPDATE_FIELDS = [
  "cron",
  "prompt",
  "title",
  "recurring",
  "maxRuns",
  "intervalUnit",
  "interval",
] as const;
export const CronUpdateInputSchema = CronUpdateInputObjectSchema.refine(
  (input) => CRON_UPDATE_FIELDS.some((field) => input[field] !== undefined),
  { message: "CronUpdate requires at least one field to update" },
)
  .refine((input) => input.maxRuns !== null || input.recurring === true, {
    message: "Clearing maxRuns requires recurring=true in the same update",
    path: ["maxRuns"],
  })
  .refine((input) => input.recurring !== true || typeof input.maxRuns !== "number", {
    message: "recurring=true cannot be combined with a numeric maxRuns",
    path: ["maxRuns"],
  })
  // intervalUnit and interval It must be matched (with create The side language).
  .refine((input) => (input.intervalUnit === undefined) === (input.interval === undefined), {
    message: "intervalUnit and interval must be set together",
    path: ["interval"],
  })
  // carrier The historical one-time task will be converted into an infinite cycle, and the calling party cannot communicate the limited number of contradictions.
  .refine((input) => input.intervalUnit === undefined || input.recurring !== false, {
    message: "intervalUnit is a recurring carrier and cannot combine with recurring=false",
    path: ["recurring"],
  })
  .refine(
    (input) =>
      input.intervalUnit === undefined ||
      input.maxRuns === undefined ||
      (input.maxRuns === null && input.recurring === true),
    {
      message:
        "intervalUnit is a recurring carrier and only allows maxRuns=null with recurring=true",
      path: ["maxRuns"],
    },
  );
export type CronUpdateInput = z.infer<typeof CronUpdateInputSchema>;
// provider-visible schema used the top anyOf expressed recurring/maxRuns The combination is limited,
// and core The transition provider The Guard (forbidden) $ref/$defs/anyOf Wait provider-internal key)direct conflict;
// `anyOf` also includes "partial" provider read-only branches; a missing top-level id/title is "the connection problem."
// provider Projects are clean object schema (The top required The combination is unchanged
// runtime CronUpdateInputSchema of refine Compulsory, the model is on the side recurring/maxRuns of
// description Note that the illegal portfolio is rejected when the tool is executed and returns clear errors.
export const CronUpdateInputJsonSchema = lazyToolJsonSchema(CronUpdateInputObjectSchema);

export const CronListInputSchema = z.object({}).strict();
export type CronListInput = z.infer<typeof CronListInputSchema>;
export const CronListInputJsonSchema = lazyToolJsonSchema(CronListInputSchema);

export const CronDeleteInputSchema = z
  .object({
    id: nonEmptyString.describe("Automation id returned by CronCreate or CronList"),
  })
  .strict();
export type CronDeleteInput = z.infer<typeof CronDeleteInputSchema>;
export const CronDeleteInputJsonSchema = lazyToolJsonSchema(CronDeleteInputSchema);

/**
 * The CLI schema mirrors the shared OrvletAutomationScheduleRule wire shape.
 * The shared Host schema retains its existing owner; this contract validates the CLI boundary independently.
 * cronExpr Preserved as compatible display, the scale is authorized by this field; the session side length interval carrier It is carried by this field after unification.
 */
export const CronAutomationScheduleRuleSchema = z
  .object({
    unit: z.enum(["minute", "hourly", "daily", "weekly", "monthly", "yearly"]),
    interval: contractInteger().positive(),
    hour: contractInteger().min(0).max(23),
    minute: contractInteger().min(0).max(59),
    anchorAt: contractInteger(),
    weekdays: z.array(contractInteger().min(0).max(6)).optional(),
    monthDays: z.array(contractInteger().min(1).max(31)).optional(),
    /** yearly and use: 1-12 Humanity Month: Lack of Returns anchorAt the month, compatible with older records that lack this field. */
    months: z.array(contractInteger().min(1).max(12)).optional(),
    monthlyMode: z.enum(["date", "weekday"]).optional(),
  })
  .strict();
export type CronAutomationScheduleRule = z.infer<typeof CronAutomationScheduleRuleSchema>;

export const CronAutomationRunBudgetSchema = z
  .object({
    tokenBudget: contractInteger().positive().optional(),
    costBudgetUsd: z.number().finite().positive().optional(),
  })
  .strict();
export type CronAutomationRunBudget = z.infer<typeof CronAutomationRunBudgetSchema>;

export const CronAutomationSchema = z
  .object({
    automationId: nonEmptyString,
    title: z.string(),
    // Empty when the automation runs on an event trigger instead of a schedule.
    cronExpr: z.string(),
    prompt: nonEmptyString,
    enabled: z.boolean(),
    lifecycleStatus: z.enum(["active", "completed", "failed", "paused"]),
    nextRunAt: contractInteger().nonnegative().optional(),
    lastRunAt: contractInteger().nonnegative().optional(),
    runCount: contractInteger().nonnegative(),
    recurring: z.boolean(),
    maxRuns: contractInteger().positive().optional(),
    modelSelection: cronModelSelectionSchema.optional(),
    mode: z.enum(["build", "edit", "plan", "yolo"]).optional(),
    // Customized repeat rules; the absence of the period of conversion returns to the analysis cronExpr. Session card must read to this field to be displayed
    // cron The real intervals that cannot be expressed (such as each 50 Hours, every time 40 days, compatible with cronExpr Only 0 * * * *).
    scheduleRule: CronAutomationScheduleRuleSchema.optional(),
    // Per-run budget set in the automation editor (specs/model-cost-and-budgets.md).
    budget: CronAutomationRunBudgetSchema.optional(),
    // Event trigger set in the automation editor (specs/automation-triggers.md); CronUpdate cannot change it.
    eventTrigger: z
      .object({
        kind: z.enum([
          "github-checks-failed",
          "review-submitted",
          "file-changed",
          "comment-command",
          "pull-request-opened",
          "script-watcher",
          "webhook",
          "mcp-event",
          // Must equal ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS in @orvlet/shared (Zod 3 here).
          "github-pull-request-webhook",
        ]),
        glob: z.string().optional(),
        debounceSeconds: contractInteger().positive().optional(),
        forge: z.enum(["github", "gitlab"]).optional(),
        pollSeconds: contractInteger().positive().optional(),
        allowedAuthors: z.array(z.string().max(120)).max(20).optional(),
        includeUpdates: z.boolean().optional(),
        includeDrafts: z.boolean().optional(),
        script: z.string().max(300).optional(),
        intervalSeconds: contractInteger().positive().optional(),
        // MCP event triggers (specs/automation-triggers.md "MCP events").
        serverUrl: z.string().max(2048).optional(),
        event: z.string().max(200).optional(),
        arguments: z.record(z.string(), z.unknown()).optional(),
        // GitHub pull-request webhook (specs/github-webhook-review-trigger.md): `owner/repo`.
        repository: z.string().max(200).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CronAutomation = z.infer<typeof CronAutomationSchema>;

export const CronCreateOutputSchema = z
  .object({
    automation: CronAutomationSchema,
    message: nonEmptyString,
  })
  .strict();
export type CronCreateOutput = z.infer<typeof CronCreateOutputSchema>;
export const CronCreateOutputJsonSchema = lazyToolJsonSchema(CronCreateOutputSchema);

export const CronUpdateOutputSchema = z
  .object({
    automation: CronAutomationSchema,
    message: nonEmptyString,
  })
  .strict();
export type CronUpdateOutput = z.infer<typeof CronUpdateOutputSchema>;
export const CronUpdateOutputJsonSchema = lazyToolJsonSchema(CronUpdateOutputSchema);

export const CronListOutputSchema = z
  .object({
    automations: z.array(CronAutomationSchema),
  })
  .strict();
export type CronListOutput = z.infer<typeof CronListOutputSchema>;
export const CronListOutputJsonSchema = lazyToolJsonSchema(CronListOutputSchema);

export const CronDeleteOutputSchema = z
  .object({
    deleted: z.boolean(),
    id: nonEmptyString,
    message: nonEmptyString,
  })
  .strict();
export type CronDeleteOutput = z.infer<typeof CronDeleteOutputSchema>;
export const CronDeleteOutputJsonSchema = lazyToolJsonSchema(CronDeleteOutputSchema);
