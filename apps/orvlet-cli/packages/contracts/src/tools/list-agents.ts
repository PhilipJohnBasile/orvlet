import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

// ListAgents: the subagents this task's runtime is tracking (specs/background-tasks.md,
// "Model-facing agent controls").
export const LIST_AGENTS_TOOL_NAME = "ListAgents";

export const ListAgentsInputSchema = z
  .object({
    status: z
      .enum(["all", "running"])
      .optional()
      .describe('"running" lists only running agents; "all" (the default) also lists finished ones'),
  })
  .strict();

export type ListAgentsInput = z.infer<typeof ListAgentsInputSchema>;

export const ListAgentsInputJsonSchema = lazyToolJsonSchema(ListAgentsInputSchema);

export const ListAgentsAgentSchema = z
  .object({
    agent_id: z.string(),
    agent_type: z.string(),
    description: z.string(),
    status: z.string(),
    background: z.boolean(),
    started_at: z.string(),
    completed_at: z.string().optional(),
  })
  .strict();

export const ListAgentsOutputSchema = z
  .object({
    agents: z.array(ListAgentsAgentSchema),
  })
  .strict();

export type ListAgentsOutput = z.infer<typeof ListAgentsOutputSchema>;

export const ListAgentsOutputJsonSchema = lazyToolJsonSchema(ListAgentsOutputSchema);
