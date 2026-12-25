import { z } from "zod";
import { contractInteger } from "../schema-integer.js";

import {
  CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS,
  createWorkflowToolResultDisplayDiagnosticSchema,
} from "./create-workflow.js";
import {
  GET_WORKFLOW_RUN_ROSTER_LIMITS,
  GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS,
  GetWorkflowRunActorSchema,
  GetWorkflowRunHealthSchema,
  GetWorkflowRunPhaseSchema,
  GetWorkflowRunSubagentLastToolSchema,
  GetWorkflowRunUsageSchema,
} from "./get-workflow-run.js";
import {
  ListWorkflowRunsRunSchema,
  WORKFLOW_RUN_LIFECYCLE_STATUSES,
  WORKFLOW_RUN_STOP_REASONS,
} from "./list-workflow-runs.js";

/**
 * Result card display load for workflow monitoring (GetWorkflowRun / ListWorkflowRuns / EvalWorkflowSnippet /
 * ListSavedWorkflows / ListModels).
 *
 * The length limits correspond one-to-one with the structural side (core of workflow-observation-display.ts): display does not consume the
 * result budget, and text fields and group lengths must be independent of real-time event entry and persistence metadata;
 * the structural side truncates and marks them instead.
 */
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES = 40;
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_CHARS = 1_024;
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_ACTORS = 32;
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_RESULT_CHARS = 4_000;
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS = 2_048;
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_RUNS = 50;
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_ARGS = 32;
/** The directory card renders at most a few lines of models at once (beyond the structural side, it slices and marks them truncated). */
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_MODELS = 100;
/** The position is set on the card, equal to the tool side ({@link GET_WORKFLOW_RUN_ROSTER_LIMITS}). */
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_PHASES = GET_WORKFLOW_RUN_ROSTER_LIMITS.maxPhases;
export const WORKFLOW_OBSERVATION_DISPLAY_MAX_SUBAGENTS =
  GET_WORKFLOW_RUN_ROSTER_LIMITS.maxSubagents;

/**
 * A subagent on the card. It is intentionally**parallel** rather than embedded in the tool output shape: the card paints one line,
 * and the things in `currentAsk`'s line (what to do, the next round, which tool was finally touched) are the latter half of this line;
 * more than one layer of nesting would only make the rendering end break down again.
 *
 * Collections and tools **match exactly**: the consumption bundle will refuse the unknown value (which has already caused a whole
 * subscription to fail), so the two places always change together.
 */
export const getWorkflowRunToolResultDisplaySubagentSchema = z
  .object({
    siteId: z.string().min(1),
    ordinal: contractInteger().nonnegative(),
    name: z.string().max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxActorNameLength).optional(),
    state: z.enum(["idle", "executing", "waiting", "parked", "done", "failed", "unfinished"]),
    phaseName: z.string().max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxPhaseNameLength).optional(),
    /** `currentAsk` task summary and progress reading (absent = unknown, never 0). */
    instructionsHead: z
      .string()
      .max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxInstructionsHeadLength)
      .optional(),
    startedAt: z.number().optional(),
    turn: contractInteger().nonnegative().optional(),
    toolCalls: contractInteger().nonnegative().optional(),
    lastTool: GetWorkflowRunSubagentLastToolSchema.optional(),
    /** What to wait for: the text is not on the card; the card only needs "waiting for the slot" or "escaping" and how long the wait will be. */
    waitCause: z.enum(["slot", "backoff", "memory"]).optional(),
    retryAfterMs: z.number().nonnegative().optional(),
    waitSince: z.number().optional(),
    parkedOn: z.string().optional(),
    stepsSettled: contractInteger().nonnegative(),
    stepsFailed: contractInteger().nonnegative(),
    tokens: contractInteger().nonnegative(),
    lastProgressAt: z.number().optional(),
  })
  .strict();

export const getWorkflowRunToolResultDisplayLogEntrySchema = z
  .object({
    sequence: z.number(),
    message: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_CHARS),
    // The event timestamp (epoch ms), from the same source as the tool output's `logTail[].at`; the age on the card
    // `generatedAt` is optional: the payload may end without it, and syncing with the shared side is optional.
    at: z.number().optional(),
  })
  .strict();

/**
 * Structured failure on the tool card: **only code and message**, deliberately not repeating the tool output
 * `GetWorkflowRunErrorSchema`.
 *
 * The two channels differ for the reader: the output is what the model reads, and it needs `providerStop` to know what to fix; display is
 * what the rendering end reads, and the rendering end strictly tests each field against the mirror schema in packages/shared. Reuse is equal to
 * display following the output's long fields; the mirror does not follow the whole field row and rejects it, and session restoration fails closed.
 * This definition is the opposite side of the mirror; both sides stay in sync field by field.
 */
export const getWorkflowRunToolResultDisplayErrorSchema = z
  .object({
    code: z.string(),
    message: z.string(),
  })
  .strict();

/**
 * GetWorkflowRun result card load. budget / actor directly reuse the output schema (only small or already limited
 * structures; errors go through the display-specific schema above; logTail and result have independent lengths in display —
 * the output side's 2048 characters/items and the artifact linearity are the model channel, and the two lines do not replace each other).
 */
export const getWorkflowRunToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("get_workflow_run"),
    runId: z.string().min(1),
    label: z.string(),
    status: z.enum(WORKFLOW_RUN_LIFECYCLE_STATUSES),
    /** `status === "stopped"` Just present. */
    stopReason: z.enum(WORKFLOW_RUN_STOP_REASONS).optional(),
    possiblyInterrupted: z.boolean().optional(),
    /**
     * The circumstances: the task summary, snapshot, stage table, roster, health.
     *
     * All five fields are**optional**, although the structural side fills them every time. The reason is**backward compatibility with historical transcripts**:
     * The earlier `get_workflow_run` line is not critical, but the display schema is
     * strict — making them required would mean that the full card makes every historical session that opens after upgrading fail,
     * and the text is only directed at the old**no payload** case, not at the payload.
     *
     * `generatedAt` is the reference for every "how long ago" on the card: it must be counted at the instant of the snapshot, not at render time
     * `Date.now()` — when a transcript from three days ago is reopened, the age on the card is still that age.
     */
    summary: z.string().max(GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS).optional(),
    generatedAt: z.number().optional(),
    usage: GetWorkflowRunUsageSchema,
    phases: z
      .array(GetWorkflowRunPhaseSchema)
      .max(WORKFLOW_OBSERVATION_DISPLAY_MAX_PHASES)
      .optional(),
    subagents: z
      .array(getWorkflowRunToolResultDisplaySubagentSchema)
      .max(WORKFLOW_OBSERVATION_DISPLAY_MAX_SUBAGENTS)
      .optional(),
    health: GetWorkflowRunHealthSchema.optional(),
    actors: z.array(GetWorkflowRunActorSchema).max(WORKFLOW_OBSERVATION_DISPLAY_MAX_ACTORS),
    logTail: z
      .array(getWorkflowRunToolResultDisplayLogEntrySchema)
      .max(WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES),
    result: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_RESULT_CHARS).optional(),
    error: getWorkflowRunToolResultDisplayErrorSchema.optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

/** ListWorkflowRuns result card load: runs directly reuse the output schema (limit capped at 50). */
export const listWorkflowRunsToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("list_workflow_runs"),
    runs: z.array(ListWorkflowRunsRunSchema).max(WORKFLOW_OBSERVATION_DISPLAY_MAX_RUNS),
    truncated: z.boolean().optional(),
  })
  .strict();

/**
 * EvalWorkflowSnippet result card load. diagnosis reuses create_workflow's display diagnostic schema
 * (the same TS Diagnostic shape, the same length limit); logs take the tail, and response lengths are independent.
 */
export const evalWorkflowSnippetToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("eval_workflow_snippet"),
    ok: z.boolean(),
    diagnostics: z
      .array(createWorkflowToolResultDisplayDiagnosticSchema)
      .max(CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS),
    logs: z
      .array(z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_CHARS))
      .max(WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES),
    response: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_RESULT_CHARS),
    durationMs: contractInteger().nonnegative(),
    truncated: z.boolean().optional(),
  })
  .strict();

/**
 * ListSavedWorkflows is carried by root: on the v4 wire, output.text is formatModelContent's
 * XML-style projection, and the UI side's JSON never falls back to (raw JSON and the card) — structured lists must go
 * through this display channel. description / whenToUse lengths are independent; args keeps only the name (declaration details are in the confirmation window).
 */
export const savedWorkflowListToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("saved_workflow_list"),
    workflows: z
      .array(
        z
          .object({
            name: z.string().min(1),
            description: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS).optional(),
            whenToUse: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS).optional(),
            scope: z.string(),
            path: z.string().min(1),
            argNames: z.array(z.string()).max(WORKFLOW_OBSERVATION_DISPLAY_MAX_ARGS),
          })
          .strict(),
      )
      .max(WORKFLOW_OBSERVATION_DISPLAY_MAX_RUNS),
    invalid: z
      .array(
        z
          .object({
            path: z.string().min(1),
            reason: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_CHARS).optional(),
          })
          .strict(),
      )
      .optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

/**
 * The ListModels result is carried by root, the same one as saved_workflow_list: on the v4 wire, output.text is
 * formatModelContent's `<models>` projection, and JSON detection on the UI side is never dead — a structured directory can only go through this channel.
 *
 * The field is the tool's own output (the three things to paint on the reading side, "which, from where, which is present", are all inside),
 * plus a truncated one. providerLabel / disabledReason are free text from the registration, shown but subject to the result
 * budget, so they must be short here; the rest is short ids and small numbers, and is transmitted.
 */
export const listModelsToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("list_models"),
    /** The session model of the moment (normative form); none of the directories matches the absence of time. */
    current: z.string().optional(),
    models: z
      .array(
        z
          .object({
            id: z.string().min(1),
            providerId: z.string().min(1),
            modelId: z.string().min(1),
            providerLabel: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS).optional(),
            reasoningLevels: z.array(z.string()),
            defaultReasoningLevel: z.string().optional(),
            contextWindow: z.number().optional(),
            disabledReason: z.string().max(WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS).optional(),
          })
          .strict(),
      )
      .max(WORKFLOW_OBSERVATION_DISPLAY_MAX_MODELS),
    truncated: z.boolean().optional(),
  })
  .strict();

export type GetWorkflowRunToolResultDisplayPayload = z.infer<
  typeof getWorkflowRunToolResultDisplayPayloadSchema
>;
export type ListWorkflowRunsToolResultDisplayPayload = z.infer<
  typeof listWorkflowRunsToolResultDisplayPayloadSchema
>;
export type EvalWorkflowSnippetToolResultDisplayPayload = z.infer<
  typeof evalWorkflowSnippetToolResultDisplayPayloadSchema
>;
export type SavedWorkflowListToolResultDisplayPayload = z.infer<
  typeof savedWorkflowListToolResultDisplayPayloadSchema
>;
export type ListModelsToolResultDisplayPayload = z.infer<
  typeof listModelsToolResultDisplayPayloadSchema
>;

/**
 * The ResumeWorkflowRun result is carried.
 *
 * Intentionally the smallest `{runId}`: the information the recovery card must convey is "which run to continue" — the response guidance is
 * the model's channel, the UI has its own localized vocabulary, and multiple fields only increase wire bytes without helping the consumer. The build side
 * gets undefined back when safeParse of the output schema fails (going through the bottom of the text box), the same spine as the four structural functions above.
 */
export const resumeWorkflowRunToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("resume_workflow_run"),
    runId: z.string().min(1),
  })
  .strict();
export type ResumeWorkflowRunToolResultDisplayPayload = z.infer<
  typeof resumeWorkflowRunToolResultDisplayPayloadSchema
>;
