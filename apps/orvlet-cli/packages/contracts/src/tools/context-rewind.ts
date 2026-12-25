import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

// ContextCheckpoint / ContextRewind (specs/context-rewind-tools.md): the agent prunes exploratory
// work from its own context and keeps a report.

export const CONTEXT_CHECKPOINT_TOOL_NAME = "ContextCheckpoint";
export const CONTEXT_REWIND_TOOL_NAME = "ContextRewind";

export const ContextCheckpointInputSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .describe("A short name for what you are about to explore, for example \"find the config loader\"."),
  })
  .strict();
export type ContextCheckpointInput = z.infer<typeof ContextCheckpointInputSchema>;
export const ContextCheckpointInputJsonSchema = lazyToolJsonSchema(ContextCheckpointInputSchema);

export const ContextRewindInputSchema = z
  .object({
    checkpoint_id: z.string().trim().min(1).max(40).describe("The id ContextCheckpoint returned."),
    report: z
      .string()
      .trim()
      .min(1)
      .max(8_000)
      .describe(
        "What you learned or decided during the exploration: the facts, file paths and conclusions you still need. It replaces everything since the checkpoint.",
      ),
  })
  .strict();
export type ContextRewindInput = z.infer<typeof ContextRewindInputSchema>;
export const ContextRewindInputJsonSchema = lazyToolJsonSchema(ContextRewindInputSchema);

export const ContextRewindToolOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    text: z.string(),
    checkpointId: z.string().optional(),
  })
  .strict();
export type ContextRewindToolOutput = z.infer<typeof ContextRewindToolOutputSchema>;
export const ContextRewindToolOutputJsonSchema = lazyToolJsonSchema(ContextRewindToolOutputSchema);

/** The runtime side of the two tools; absent where no runtime owns a model context (subagents). */
export interface ContextRewindPort {
  checkpoint(input: { label: string; toolCallId: string }): { checkpointId: string };
  requestRewind(input: {
    checkpointId: string;
    report: string;
    toolCallId: string;
  }): { accepted: true } | { accepted: false; reason: string };
}
