// Workflow spec files of `orvlet agent run --spec` (specs/headless-server.md, "`orvlet agent run`"):
// YAML or JSON, validated completely before any session starts. MCP servers use the ACP `McpServer`
// shape that `session/new` accepts.
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { mcpServerSchema } from "./protocol.js";

const mode = z.enum(["build", "edit", "plan"]);

export const agentWorkflowSpecSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().min(1).max(128).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  agent: z
    .string()
    .regex(/^(default|reviewer|planner|orchestrator|custom:[A-Za-z0-9._-]{1,64})$/u)
    .optional(),
  mode: mode.optional(),
  environment: z.string().min(1).max(64).optional(),
  runner: z.string().min(1).max(64).optional(),
  mcpServers: z.array(mcpServerSchema).max(64).optional(),
  steps: z
    .array(z.strictObject({ prompt: z.string().min(1).max(100_000), mode: mode.optional() }))
    .min(1)
    .max(100),
});

export type AgentWorkflowSpec = z.infer<typeof agentWorkflowSpecSchema>;

export class AgentWorkflowSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentWorkflowSpecError";
  }
}

/** Parses a spec file's text; `.json` files are JSON, everything else is YAML (a JSON superset). */
export function parseAgentWorkflowSpec(text: string, fileName: string): AgentWorkflowSpec {
  let value: unknown;
  try {
    value = fileName.toLowerCase().endsWith(".json") ? JSON.parse(text) : parseYaml(text, { maxAliasCount: 100 });
  } catch (error) {
    throw new AgentWorkflowSpecError(`${fileName} cannot be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = agentWorkflowSpecSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AgentWorkflowSpecError(`${fileName}: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? "is invalid"}`);
  }
  return parsed.data;
}
