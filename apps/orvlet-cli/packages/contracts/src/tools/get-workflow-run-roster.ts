// ============================================================
// GetWorkflowRun's **status** schema: stage / subagent / health
// ============================================================
// Extracted from get-workflow-run.ts, and the same as the port-side dynamic-workflow-run-roster.port.ts:
// The document is near oxlint's max-lines limit, and the opening of these three schema groups does not change —
// get-workflow-run.ts and every name that comes from here, `@orvlet/contracts`; the import path does not change by a single letter.
//
// This is the **field mirror** of the port type (DynamicWorkflowRunPhaseView / …SubagentView / …Health),
// Just more zod; both sides must stay in sync: the port is the fact that the page reads, here is the model page contract; a missing field means
// A fact that has been discovered cannot be a model.

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";

/**
 * Each item matches the existing one, not a different set:
 * The stage number and stage name reducer uses `WORKFLOW_RUNS_LIMITS.maxPhases` / `maxPhaseNameLength`,
 * The instructions head and tool name/target are on the engine side `INSTRUCTIONS_HEAD_MAX_CHARS` / `LAST_TOOL_TARGET_MAX_CHARS`.
 */
export const GET_WORKFLOW_RUN_ROSTER_LIMITS = {
  /** The number of lines in the stage table (and the same value as the maxPhases reducer). */
  maxPhases: 32,
  maxPhaseNameLength: 128,
  /**
   * The roster's row limit is intentionally higher than the phase table's: a 50-way fan-out is normal, and the reader asks
   * "Who is doing what?" the whole thing is truncated, and `subagentsTruncated` explains the decision —
   * a silent limit below 18 would make the roster read as "Only 64 individual agents."
   */
  maxSubagents: 64,
  maxActorNameLength: 128,
  /** The task summary for one request (`node-queued` of `instructionsHead`). */
  maxInstructionsHeadLength: 240,
  maxLastToolNameLength: 64,
  maxLastToolTargetLength: 120,
  /** The free-text reason for `node-waiting` (to escape the provider's error wording). */
  maxWaitReasonLength: 240,
} as const;

/** A phase's final status (the mirror of the port's `DynamicWorkflowRunPhaseView`). */
export const GetWorkflowRunPhaseSchema = z
  .object({
    name: z.string().min(1).max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxPhaseNameLength),
    /** `ahead` = the script declared it but control flow has not reached it yet, and it is the only state with `rounds: 0`. */
    state: z.enum(["done", "current", "ahead", "unfinished"]),
    rounds: contractInteger().nonnegative(),
    nodesSettled: contractInteger().nonnegative(),
    nodesRunning: contractInteger().nonnegative(),
    /** Last entry / The moment of leaving ( epoch ms). There is no time for the event, no time for absence 0. */
    enteredAt: z.number().optional(),
    exitedAt: z.number().optional(),
  })
  .strict();

/** once ask The tool called that was recently observed.`target` The Track (The Track) / Not to enter the full text. */
export const GetWorkflowRunSubagentLastToolSchema = z
  .object({
    name: z.string().min(1).max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxLastToolNameLength),
    target: z.string().max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxLastToolTargetLength).optional(),
    at: z.number().optional(),
  })
  .strict();

/**
 * The child is running at the moment ask.`turn` / `toolCalls` **The absence of reading “I don’t know”**, `0` Reading
 * "No one tool was shifted.” — old journal no `node-progress`, both must be distinguishable.
 */
export const GetWorkflowRunSubagentAskSchema = z
  .object({
    siteId: z.string().min(1),
    ordinal: contractInteger().nonnegative(),
    actorSeq: contractInteger().nonnegative().optional(),
    instructionsHead: z
      .string()
      .max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxInstructionsHeadLength)
      .optional(),
    startedAt: z.number().optional(),
    turn: contractInteger().nonnegative().optional(),
    toolCalls: contractInteger().nonnegative().optional(),
    lastTool: GetWorkflowRunSubagentLastToolSchema.optional(),
  })
  .strict();

/** current ask What is waiting.`slot` = Process level access to the gate;`backoff` = runner to avoid re-examination. */
export const GetWorkflowRunSubagentWaitSchema = z
  .object({
    cause: z.enum(["slot", "backoff", "memory"]),
    reason: z.string().max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxWaitReasonLength).optional(),
    retryAfterMs: z.number().nonnegative().optional(),
    since: z.number().optional(),
  })
  .strict();

/**
 * A subagent in the flower list (port) `DynamicWorkflowRunSubagentView` the mirror).
 *
 * `state` The seven words are closed, and the order of reading is the order of writing (port note has a complete judgment chain): run when living
 * `parked` → `waiting` → `executing` → `failed` → `idle`, run Only the end remains
 * `unfinished` → `failed` → `done`.
 */
export const GetWorkflowRunSubagentSchema = z
  .object({
    siteId: z.string().min(1),
    ordinal: contractInteger().nonnegative(),
    name: z.string().max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxActorNameLength).optional(),
    state: z.enum(["idle", "executing", "waiting", "parked", "done", "failed", "unfinished"]),
    phaseName: z.string().max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxPhaseNameLength).optional(),
    currentAsk: GetWorkflowRunSubagentAskSchema.optional(),
    wait: GetWorkflowRunSubagentWaitSchema.optional(),
    /** on which issue it stands;`health.pendingQuestionsKnown` The false reading is never present. */
    parkedOn: z.string().optional(),
    stepsSettled: contractInteger().nonnegative(),
    stepsFailed: contractInteger().nonnegative(),
    tokens: contractInteger().nonnegative(),
    lastProgressAt: z.number().optional(),
  })
  .strict();

/**
 * run Level and finds the form.**The whole object is present only when it is pressed down to its own limit**: Running full of your own world run no
 * It can be said, and it is present equal to “is being limited.”
 */
export const GetWorkflowRunConcurrencyHealthSchema = z
  .object({
    effective: contractInteger().nonnegative(),
    cap: contractInteger().positive(),
    reason: z.string().max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxWaitReasonLength).optional(),
    since: z.number().optional(),
  })
  .strict();

/** run The port is not moving `DynamicWorkflowRunHealth` the mirror). */
export const GetWorkflowRunHealthSchema = z
  .object({
    lastProgressAt: z.number().optional(),
    stalledSince: z.number().optional(),
    concurrency: GetWorkflowRunConcurrencyHealthSchema.optional(),
    consecutiveFailures: contractInteger().nonnegative(),
    cachedSteps: contractInteger().nonnegative(),
    /** Only the end run: Also marked `running` The number of nodes (processes die below them) 0 The absence of time. */
    leftoverRunning: contractInteger().positive().optional(),
    /**
     * whether this read can answer whether any question is awaiting a response. When false, the entire `pendingQuestions` field is absent.
     * No sub-agent will be reported as `parked` — "no one is waiting" and "not knowing" are two different facts.
     */
    pendingQuestionsKnown: z.boolean(),
  })
  .strict();

export type GetWorkflowRunPhase = z.infer<typeof GetWorkflowRunPhaseSchema>;
export type GetWorkflowRunSubagent = z.infer<typeof GetWorkflowRunSubagentSchema>;
export type GetWorkflowRunSubagentAsk = z.infer<typeof GetWorkflowRunSubagentAskSchema>;
export type GetWorkflowRunHealth = z.infer<typeof GetWorkflowRunHealthSchema>;
