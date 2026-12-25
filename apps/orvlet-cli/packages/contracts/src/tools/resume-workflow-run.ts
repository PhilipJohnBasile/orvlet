// ============================================================
// ResumeWorkflowRun Tool - Resumes a cancelled / interrupted workflow run
// ============================================================
// See the port
// The `DynamicWorkflowRunPort.resume` contract ( interfaces/dynamic-workflow-run.port.ts).
//
// This is the third entry point of a workflow run: the UI detail page button and the CLI /dwf resume; the underlying layer is unchanged
// Changes: the same `port.resume(runId)`, the same runId script (fixed by scriptHash) and the actual parameters
// Caveat: the follower journal records this; completed nodes are fully replayed, and unfinished nodes are re-sent.
//
// Exit is just one form of success: failures go through ToolHandlerFailure (core does not enter the schema — every field must be filled
// none optional. `status: "backgrounded"` lets the executor's automatic tracking recognize it from the output shape, and proceed
// CreateWorkflow uses the same trackBackgroundTask.

import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const RESUME_WORKFLOW_RUN_TOOL_NAME = "ResumeWorkflowRun";

export const ResumeWorkflowRunInputSchema = z
  .object({
    // snake_case mirrors GetWorkflowRun's run_id (it also mirrors TaskOutput's task_id): in the model's eyes
    // The three keys belong to the same run/task family: the recoverable set (can be recovered) is cancelled ∪ failed+interrupted, written in
    // `describe` determines the authority of the port.resume server — this is just a routing guide.
    run_id: z
      .string()
      .min(1)
      .describe(
        "The workflow run ID to resume — a cancelled run or one that failed with code `Interrupted`, as seen with GetWorkflowRun or ListWorkflowRuns",
      ),
  })
  .strict();

export type ResumeWorkflowRunInput = z.infer<typeof ResumeWorkflowRunInputSchema>;

export const ResumeWorkflowRunInputJsonSchema = lazyToolJsonSchema(ResumeWorkflowRunInputSchema);

/**
 * Successful output: the run has been resumed and is running in the background.
 *
 * - `backgroundTaskId ≡ runId` (the same constant equation used by CreateWorkflow's backgrounded output); cancelled,
 *   TaskOutput questions, and end-to-end notifications — the three routes share this key.
 * - `status` accepts only the literal `"backgrounded"`: the executor triggers background tracking in this form; more than one value
 *   would require several life cycles to be explained.
 * - `response` is the guidance document for the model (no round queries, etc. notifications), built by the core handler — it is a presentation not
 *   a contract field; the schema only guarantees its presence.
 */
export const ResumeWorkflowRunOutputSchema = z
  .object({
    ok: z.literal(true),
    runId: z.string().min(1),
    response: z.string(),
    status: z.literal("backgrounded"),
    backgroundTaskId: z.string().min(1),
  })
  .strict();

export type ResumeWorkflowRunOutput = z.infer<typeof ResumeWorkflowRunOutputSchema>;

export const ResumeWorkflowRunOutputJsonSchema = lazyToolJsonSchema(ResumeWorkflowRunOutputSchema);
