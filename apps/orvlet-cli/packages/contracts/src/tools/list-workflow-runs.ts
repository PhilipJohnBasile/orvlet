// ============================================================
// ListWorkflowRuns Tool - lists the project's (cwd) workflow runs, including session history
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const LIST_WORKFLOW_RUNS_TOOL_NAME = "ListWorkflowRuns";

/**
 * run lifecycle dictionary. Mirrors `DynamicWorkflowRunLifecycleStatus` (defined on the port side, but
 * reaffirmed here by the zod schema: the schema is the **runtime** check, while the type-only shared type is not available here.
 * If the two drift, the symptom is that a legal model state is rejected by the tool — the note on the port side also refers here.
 */
export const WORKFLOW_RUN_LIFECYCLE_STATUSES = [
  "completed",
  "errored",
  "pending",
  "running",
  "stopped",
] as const;

/** The `stopped` port (port) face of `DynamicWorkflowRunStopReason`'s zod schema. */
export const WORKFLOW_RUN_STOP_REASONS = [
  "user",
  "model",
  "provider",
  "interrupted",
  "superseded",
] as const;

/** The `limit` limit and its default value. 50 is the "yes" run limit that does not require paging under the low base entity. */
export const LIST_WORKFLOW_RUNS_MIN_LIMIT = 1;
export const LIST_WORKFLOW_RUNS_MAX_LIMIT = 50;
export const LIST_WORKFLOW_RUNS_DEFAULT_LIMIT = 20;

export const ListWorkflowRunsInputSchema = z
  .object({
    limit: clampedLimit().describe(
      `Maximum number of runs to return (${LIST_WORKFLOW_RUNS_MIN_LIMIT}-${LIST_WORKFLOW_RUNS_MAX_LIMIT}, default ${LIST_WORKFLOW_RUNS_DEFAULT_LIMIT}). Most recently updated runs come first.`,
    ),
    statuses: z
      .array(z.enum(WORKFLOW_RUN_LIFECYCLE_STATUSES))
      .optional()
      .describe(
        "Optional status filter. Omit to see every run in this project. Pass [\"running\", \"pending\"] to see only what is still in flight.",
      ),
  })
  // intentionally no cwd Input: Tools constantly check the work directory of the current session (the model has no right to cross the project scan, which is at the same time
  // `sideEffectScope: "none"` the condition of establishment)..strict() let"More than one cwd"Become a visible mistake.
  .strict();

export type ListWorkflowRunsInput = z.infer<typeof ListWorkflowRunsInputSchema>;

export const ListWorkflowRunsInputJsonSchema = lazyToolJsonSchema(ListWorkflowRunsInputSchema);

/**
 * List and details**The common side**(The port side `DynamicWorkflowRunSummary` of schema the face).
 *
 * The reason is a shared field bag rather than two field tables evolving each: the same run Show different in the list and in the details
 * Name or attribute is the type of unconformity that is the hardest to test to catch, and the most direct damage to confidence**List of**on this side,
 * The list is the lowest projection of this scale; the details according to it extend.
 */
export const WorkflowRunSummarySchema = z.object({
  runId: z.string().min(1),
  /** The display label ( name → The script first → runId from the service side). */
  label: z.string(),
  /** `"name"` = the name of the user;`"script"` = From the script (including runId and the bottom). */
  labelSource: z.enum(["name", "script"]),
  status: z.enum(WORKFLOW_RUN_LIFECYCLE_STATUSES),
  /** `status === "stopped"` Just present. */
  stopReason: z.enum(WORKFLOW_RUN_STOP_REASONS).optional(),
  /** this run Which is modified run (`dwf_run.resumed_from`); No amendments are absent. */
  resumedFrom: z.string().min(1).optional(),
  /** this run (which is replaced and replaced)`stopped(superseded)` The payment pocket; not replaced or absent. */
  supersededBy: z.string().min(1).optional(),
  ownedByThisSession: z.boolean(),
  /** "Ben Session cannot confirm that it is still alive. It’s only true time. It is not state rewriting. */
  possiblyInterrupted: z.boolean().optional(),
  /** epoch ms (journal of time_created / time_updated). */
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const ListWorkflowRunsRunSchema = WorkflowRunSummarySchema.extend({
  spentTokens: z.number(),
}).strict();

export type ListWorkflowRunsRun = z.infer<typeof ListWorkflowRunsRunSchema>;

export const ListWorkflowRunsOutputSchema = z
  .object({
    runs: z.array(ListWorkflowRunsRunSchema),
    /** and more run Not to enter this page limit+1 They are present in real time. */
    truncated: z.boolean().optional(),
  })
  .strict();

export type ListWorkflowRunsOutput = z.infer<typeof ListWorkflowRunsOutputSchema>;

export const ListWorkflowRunsOutputJsonSchema = lazyToolJsonSchema(ListWorkflowRunsOutputSchema);

/**
 * limit is**The system**Instead of refusing: a read-only list has no reason to turn a cross-border number into a tool from which the model will recover
 * the errors;`limit` default 20, and to [1, 50].
 *
 * It is placed preprocess Not in handler The picture is two things that are created simultaneously: JSON schema Still on the inner level
 * schema The project (`type: integer` + minimum/maximum/default, The model sees the boundaries), and the transition value when operating is
 * Within the boundary. wrote handler in `Math.min/max` will be made by schema of min/max Rejecting it is never executed
 * Code of death. language forced conversion go preprocess There is a common practice ( task-output of semanticBoolean, bash of
 * timeout).
 */
function clampedLimit(): z.ZodType<number, unknown> {
  return z.preprocess((value) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return value;
    return Math.min(
      LIST_WORKFLOW_RUNS_MAX_LIMIT,
      Math.max(LIST_WORKFLOW_RUNS_MIN_LIMIT, Math.trunc(value)),
    );
  }, contractInteger().min(LIST_WORKFLOW_RUNS_MIN_LIMIT).max(LIST_WORKFLOW_RUNS_MAX_LIMIT).default(LIST_WORKFLOW_RUNS_DEFAULT_LIMIT));
}
