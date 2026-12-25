// ============================================================
// EvalWorkflowSnippet tool - synchronously compiles and runs a dynamic workflow snippet (scratch facade)
// ============================================================
// Experimental entry points for workflow creation:
// The same compilation / lowering / sandbox / world-read execution and memory journal, all done instantly.

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { CreateWorkflowDiagnosticSchema } from "./create-workflow.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const EVAL_WORKFLOW_SNIPPET_TOOL_NAME = "EvalWorkflowSnippet";

/** Snippet wall-clock timeout: default 60s; maximum 600s (needed for realistic testing). */
export const EVAL_WORKFLOW_SNIPPET_DEFAULT_TIMEOUT_MS = 60_000;
export const EVAL_WORKFLOW_SNIPPET_MAX_TIMEOUT_MS = 600_000;
export const EVAL_WORKFLOW_SNIPPET_MIN_TIMEOUT_MS = 1_000;

/** It is right to provide a piece of "the violation description" (the same sound as the other three tools). */
export const EVAL_WORKFLOW_SNIPPET_SOURCE_ERROR =
  "Provide exactly one snippet source: `code` for the snippet inline, or `path` for a file holding it. Passing both, or neither, is ambiguous.";

export const EvalWorkflowSnippetInputSchema = z
  .object({
    code: z
      .string()
      .min(1)
      .optional()
      .describe(
        "TypeScript snippet written against the snippet facade (files.*, git.*, log, " +
          "plain interface declarations, top-level await and return). No agent()/report(). " +
          "Provide this OR `path`, never both.",
      ),
    /**
     * The snippet's secondary source. **The entire file is code**:
     * If not defined, it is defined by `/* orvlet-workflow`; the leading doc block must not be stripped as a declaration block.
     */
    path: z
      .string()
      .min(1)
      .optional()
      .describe(
        "A file holding the snippet, relative to the working directory or absolute. Provide this OR `code`, never both. The whole file is the snippet; it is read as-is, with no metadata block handling.",
      ),
    timeoutMs: contractInteger()
      .min(EVAL_WORKFLOW_SNIPPET_MIN_TIMEOUT_MS)
      .max(EVAL_WORKFLOW_SNIPPET_MAX_TIMEOUT_MS)
      .optional()
      .describe("Wall-clock timeout for the whole snippet in milliseconds. Default 60000."),
  })
  .strict();

export type EvalWorkflowSnippetInput = z.infer<typeof EvalWorkflowSnippetInputSchema>;

export const EvalWorkflowSnippetInputJsonSchema = lazyToolJsonSchema(EvalWorkflowSnippetInputSchema);

// Log limit (applies to all payloads subject to the agreed limit): number of lines × length; anything exceeding the length is truncated server-side and flagged.
export const EVAL_WORKFLOW_SNIPPET_MAX_LOGS = 100;
export const EVAL_WORKFLOW_SNIPPET_MAX_LOG_CHARS = 2_048;
/** The line above returns the line above (the harness is not counted in the artifact size — that belongs to the service/tool layer). */
export const EVAL_WORKFLOW_SNIPPET_MAX_ARTIFACT_BYTES = 256 * 1024;

export const EvalWorkflowSnippetOutputSchema = z
  .object({
    /** Returns true when the script completes cleanly and normally; false on diagnostics or a failed run (timeout / error / cap). */
    ok: z.boolean(),
    diagnostics: z.array(CreateWorkflowDiagnosticSchema),
    /** Engine `log()` events are captured in arrival order (bounded; the last entry at cutoff time is the marker). */
    logs: z.array(z.string().max(EVAL_WORKFLOW_SNIPPET_MAX_LOG_CHARS)),
    /** Model-facing text: produced sequence / diagnostics list / structured failure (error code + message). */
    response: z.string(),
    durationMs: contractInteger().nonnegative(),
  })
  .strict();

export type EvalWorkflowSnippetOutput = z.infer<typeof EvalWorkflowSnippetOutputSchema>;

export const EvalWorkflowSnippetOutputJsonSchema = lazyToolJsonSchema(
  EvalWorkflowSnippetOutputSchema,
);
