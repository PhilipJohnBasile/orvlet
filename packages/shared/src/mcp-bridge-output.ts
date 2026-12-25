import { z } from "zod";
import { outputRequestProblem, outputSchemaProblem, outputValueExceedsCap } from "./run-output.js";

/** Validated caller-supplied JSON Schema (<= 32 KB) attached to `tasks.start` / `tasks.send`. */
export const mcpBridgeOutputSchemaField = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    const problem = outputSchemaProblem(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

/** Rejects pairing an `outputSchema` with an empty prompt or control command on bridge calls. */
export function refineMcpBridgeOutputRequest(
  outputSchema: Record<string, unknown> | undefined,
  prompt: string,
  ctx: z.RefinementCtx,
): void {
  if (outputSchema === undefined) return;
  const problem = outputRequestProblem(outputSchema, prompt);
  if (problem) ctx.addIssue({ code: "custom", path: ["outputSchema"], message: problem });
}

/** Bridge-only typed-output and failure-reason fields added to `McpBridgeTaskDetail`. */
export const mcpBridgeTaskDetailOutputFields = {
  output: z
    .unknown()
    .refine((value) => value === undefined || !outputValueExceedsCap(value), "output exceeds 200 KB cap.")
    .optional(),
  latestRunFailureReason: z.string().max(1_000).optional(),
} as const;
