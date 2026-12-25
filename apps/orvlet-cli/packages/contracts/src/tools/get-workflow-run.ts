// ============================================================
// GetWorkflowRun Tool - The Single workflow run The Adaptation Details (Progress Summary) / Products / The Failure)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import {
  GET_WORKFLOW_RUN_ROSTER_LIMITS,
  GetWorkflowRunHealthSchema,
  GetWorkflowRunPhaseSchema,
  GetWorkflowRunSubagentSchema,
} from "./get-workflow-run-roster.js";
import { WorkflowRunSummarySchema } from "./list-workflow-runs.js";

// The stage (the stage) / The Child Agent / The Health) schema Living in get-workflow-run-roster.ts, Here it is exported again
// to keep `@orvlet/contracts` The import route is unchanged.
export * from "./get-workflow-run-roster.js";

export const GET_WORKFLOW_RUN_TOOL_NAME = "GetWorkflowRun";

export const GetWorkflowRunInputSchema = z
  .object({
    // snake_case by TaskOutput of `task_id`: In the model eyes, these two keys are of the same family run/task The identification,
    // The name style scratch will only allow it to guess between two tools.
    run_id: z
      .string()
      .min(1)
      .describe("The workflow run ID to inspect (as returned by CreateWorkflow or ListWorkflowRuns)"),
  })
  .strict();

export type GetWorkflowRunInput = z.infer<typeof GetWorkflowRunInputSchema>;

export const GetWorkflowRunInputJsonSchema = lazyToolJsonSchema(GetWorkflowRunInputSchema);

/**
 * run progress and dose (observed value, no upper limit). `nodesObserved` is **the number of boots** (three of them,
 * not the "total number of steps": a dynamic workflow has no static total; `queued` exists only in the event stream and never decreases.
 */
export const GetWorkflowRunUsageSchema = z
  .object({
    spentTokens: z.number(),
    nodesObserved: z.number(),
    nodesRunning: z.number(),
    nodesCompleted: z.number(),
    nodesFailed: z.number(),
  })
  .strict();

/** An actor site instance. `persona` is unspecified: it is part of the whole system prompt, a naturally unlimited field. */
export const GetWorkflowRunActorSchema = z
  .object({
    siteId: z.string(),
    ordinal: z.number(),
    name: z.string().optional(),
  })
  .strict();

/**
 * One `log()` entry. `at` is the moment this event was recorded in the journal (`dwf_event.time_created`); the model uses it
 * to render "how long ago". Without this column, old journal entries are absent, and such a line does not carry an age — **never** read
 * `Date.now()`, or a week-old story will be rendered as "just now".
 */
export const GetWorkflowRunLogEntrySchema = z
  .object({
    sequence: z.number(),
    message: z.string(),
    at: z.number().optional(),
  })
  .strict();

/**
 * An upgrade question, currently waiting for the head agent to answer.
 *
 * This is the **question endpoint** thrown after the upgrade notification; it is also the only model-facing one: `ResolveWorkflowQuestion` only recognizes
 * `qid`; there are two known ways to clear it (stale branch generation / shutdown). `askedAt` tells the model
 * how long this question has been waiting — nothing times it out and clears it.
 */
export const GetWorkflowRunPendingQuestionSchema = z
  .object({
    qid: z.string(),
    /** The questioning actor, in the form `site@ordinal`. */
    actor: z.string(),
    /** The addressed actor, if readable; absent for an anonymous actor (the reading side decides how to render `unknown`). */
    actorName: z.string().optional(),
    question: z.string(),
    context: z.string().optional(),
    /** Question time (epoch ms, same unit as createdAt / updatedAt). */
    askedAt: z.number(),
  })
  .strict();

/**
 * A **user product**: the script publishes `artifact.*` to users;
 * once produced, it now appears in front of the user as a card.
 *
 * ⚠ Terminology: this is **two different things** from this tool's output `result` (the top-level return value of the script; the engine also calls it artifact internally).
 * Their use on the model side also differs: `result` is something to interpret, while the product is to be
 * **cited** by title.
 *
 * It intentionally **does not carry `uri`**: the model cannot read the tool-artifact store. The field takes the value of **the latest version** (`version` is the version
 * on the UI side; historical-version metadata is not included).
 */
export const GetWorkflowRunArtifactSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["file", "markdown", "chart", "table", "metrics", "board"]),
    /** The card's title; absent when the script does not provide one (the facade title is the id). */
    title: z.string().optional(),
    /** The latest version. */
    version: z.number(),
    /** The content of the product MIME; Pre-signal absence of signs. */
    contentType: z.string().optional(),
    /** The number of bytes of the latest version of the content product; the pre-set sheet is absent. */
    bytes: z.number().optional(),
    /** Workspace source for content products (bytes were copied) store, It’s just “where it was.” */
    sourcePath: z.string().optional(),
    /** Pre-set labels received `report` Number of items; content of products 0. */
    itemCount: z.number(),
    /** run Delivery (up to one item) is ranked first on the list. */
    primary: z.literal(true).optional(),
  })
  .strict();

/** Structured failure. `code` stability is key — the model must be able to distinguish between "process is dead" and "script really failed". */
export const GetWorkflowRunErrorSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    /** only when `code === "ProviderStop"` Time is present. */
    providerStop: z
      .object({
        kind: z.enum([
          "auth",
          "not_configured",
          "model_unavailable",
          "invalid_request",
          "quota",
          "other",
        ]),
        reason: z.string(),
        providerId: z.string().optional(),
        providerLabel: z.string().optional(),
        modelId: z.string().optional(),
        providerCode: z.string().optional(),
        subagent: z.string().optional(),
        subagentName: z.string().optional(),
        phase: z.string().optional(),
        rawMessage: z.string().optional(),
        resetAt: z.number().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** `summary` A word budget: beyond it is not a summary, it is another report. */
export const GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS = 400;

export const GetWorkflowRunOutputSchema = WorkflowRunSummarySchema.extend({
  /**
   * One word of the situation: state + has run/How long has it ended + Stage position + The number of steps and the flight + Waiting for Questions + The final progress.
   * by handler From the structurated fields below**The certainty**Toughened Laminated Safety Glass (no model involvement), so the same fast picture always toughened
   * The same word; upper world {@link GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS}, Over time, the whole word is thrown.
   */
  summary: z.string().max(GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS),
  /**
   * The moment when this photo was read (epoch ms). Every model on the face of “How long ago” is counted on it —
   * One time out a meter, two ages can be compared.`formatModelContent` Only one parameter ( core of ToolEntry
   * It is the time that the clock can only be read handler and bring the result with the output; the formatting is therefore
   * `(output) => text` The purity function can be written by word.
   */
  generatedAt: z.number(),
  usage: GetWorkflowRunUsageSchema,
  /**
   * this run Their own coins up the world (at the same time in the flight sub-agent number),**Only at the lower than the current roof**: Running on the roof
   * run I cannot say (and pendingQuestions The “no-regular absence” is the same. AmendWorkflow to ignore `max_concurrency`
   * Time is this value — the model according to this knows what a modification will inherit.
   */
  maxConcurrency: contractInteger().positive().optional(),
  /**
   * this run The subagent runs on which model, the standard form `providerId/modelId[$reasoningLevel]`, **Only in time
   * presented**: Follow the session model run I cannot say (and `maxConcurrency` The “no-regular absence” is the same.
   * AmendWorkflow to ignore `subagent_model` Time is that value.
   */
  subagentModel: z.string().optional(),
  /**
   * The script file of this run, **written for the model to see** (a path relative to the workspace under the session directory,
   * otherwise an absolute path). **Present only in the documents recorded for this run**
   * (and equal to `subagentModel`'s "no-regular-disappearance": a project that cannot be written into the draft, or a character launched before the run,
   * is not present the next time as the `path` from `AmendWorkflow`).
   */
  scriptPath: z.string().optional(),
  actors: z.array(GetWorkflowRunActorSchema),
  /** `log()` The event is scheduled in time ( sequence No = No = No log The event is a group of empty numbers. */
  logTail: z.array(GetWorkflowRunLogEntrySchema),
  /**
   * Stage table: the declared stages in declaration order, followed by those that are "present but not declared". **No script, no declaration, and one
   * not even out of date. Field absent** — So when a run has no such phase, the empty group is read as "the phase table is empty."
   */
  phases: z.array(GetWorkflowRunPhaseSchema).max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxPhases).optional(),
  /**
   * The sub-agent flower list, according to the molding order.**Standing present**, a actor No of run The number is: and `phases`
   * This is different, this run There are a few sub-agents” is always a answer to the question, and 0 That is the answer.
   *
   * with the parallel `actors` Intentlessly not combined: It is a permanent identity card, here each is read in a quick picture.
   */
  subagents: z.array(GetWorkflowRunSubagentSchema).max(GET_WORKFLOW_RUN_ROSTER_LIMITS.maxSubagents),
  /** The list of flowers was judged by this limit. no absence (with `truncated` Family: Not to fight `false`). */
  subagentsTruncated: z.literal(true).optional(),
  /** run The whole is still not moving. constantly present. */
  health: GetWorkflowRunHealthSchema,
  /**
   * The script's upper layer returns the value, **already serialized into text** (remaining a string, otherwise pretty JSON). It is present only for completed
   * runs; an `undefined` product means the entire field is absent.
   *
   * That is why they receive a string instead of the original value: the only implementation of model-oriented serialization in core
   * (`serializeWorkflowArtifact`, which completes the notification and releases the TaskOutput value) would amount to allowing "the same
   * run's products to differ in the notification and in this tool."
   */
  result: z.string().optional(),
  /** errored is present; stopped Just right provider / interrupted in present. code It is clear, not overlap. */
  error: GetWorkflowRunErrorSchema.optional(),
  /**
   * At the moment, the answer is also due to upgrade questions, according to the question order.**The entire field is absent**(Similar to port projections, no empty number groups):
   * Read the whole piece pending The area disappears, not the sarcasm.
   */
  pendingQuestions: z.array(GetWorkflowRunPendingQuestionSchema).optional(),
  /**
   * this run Published user-face products, according to the first publication order,**The arbitrary condition is attached**(One is still running run It is also possible
   * The first picture has been submitted).**The entire field is absent**, and pendingQuestions There is a limit 32
   * (= `ARTIFACT_CAPS.maxArtifactsPerRun`, a run The most possible id The number).
   */
  artifacts: z.array(GetWorkflowRunArtifactSchema).optional(),
}).strict();

export type GetWorkflowRunOutput = z.infer<typeof GetWorkflowRunOutputSchema>;

export const GetWorkflowRunOutputJsonSchema = lazyToolJsonSchema(GetWorkflowRunOutputSchema);
