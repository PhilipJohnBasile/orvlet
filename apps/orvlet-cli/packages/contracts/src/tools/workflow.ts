// ============================================================
// Workflow Tool - deterministic multi-agent workflow launcher
// ============================================================

import { z } from "zod";
import type { TraceId } from "../interfaces/shared.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const WORKFLOW_SCRIPT_MAX_LENGTH = 524_288;
export const WORKFLOW_RUN_ID_PATTERN = /^wf_[a-z0-9-]{6,}$/;

export const WorkflowInputSchema = z
  .object({
    args: z
      .unknown()
      .optional()
      .describe(
        "Optional JSON payload injected directly as the script global `args`. Supply native arrays or objects rather than JSON-encoded strings so array methods work in parameterized workflows.",
      ),
    description: z
      .string()
      .optional()
      .describe(
        "Ignored — define description inside the script's `meta` export.",
      ),
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Identifier of a built-in or workspace workflow stored under `.orvlet/workflows/`.",
      ),
    resumeFromRunId: z
      .string()
      .regex(WORKFLOW_RUN_ID_PATTERN)
      .optional()
      .describe(
        "Prior run ID within this session to resume; unchanged completed `agent()` steps reuse cached results while new or modified steps execute. Stop any active run with TaskStop before resuming.",
      ),
    script: z
      .string()
      .max(WORKFLOW_SCRIPT_MAX_LENGTH)
      .optional()
      .describe(
        "Inline workflow script starting with a static `export const meta = { name, description, phases }` object literal, followed by orchestration calls (`agent()`, `parallel()`, `pipeline()`, `phase()`).",
      ),
    scriptPath: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Filesystem path to a workflow script. Each run saves its script inside the session folder and reports that path; edit it with Edit/Write and re-run via `scriptPath` when iterating. Overrides `script` and `name`.",
      ),
    title: z
      .string()
      .optional()
      .describe("Ignored — define title inside the script's `meta` export."),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.scriptPath || input.script || input.name || input.resumeFromRunId) return;
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Workflow requires scriptPath, script, name, or resumeFromRunId.",
    });
  });

export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

export const WorkflowInputJsonSchema = lazyToolJsonSchema(WorkflowInputSchema);

export const WorkflowOutputStatusSchema = z.enum(["backgrounded", "completed", "failed"]);
export type WorkflowOutputStatus = z.infer<typeof WorkflowOutputStatusSchema>;

export const WorkflowOutputSchema = z
  .object({
    backgroundTaskId: z.string().regex(WORKFLOW_RUN_ID_PATTERN),
    name: z.string().min(1).optional(),
    response: z.string(),
    runId: z.string().regex(WORKFLOW_RUN_ID_PATTERN),
    scriptPath: z.string().min(1).optional(),
    status: WorkflowOutputStatusSchema,
    traceId: z.string().min(1),
  })
  .strict();

export type WorkflowOutput = z.infer<typeof WorkflowOutputSchema>;

export const WorkflowOutputJsonSchema = lazyToolJsonSchema(WorkflowOutputSchema);

export interface WorkflowToolResult {
  output: WorkflowOutput;
  traceId: TraceId;
}
