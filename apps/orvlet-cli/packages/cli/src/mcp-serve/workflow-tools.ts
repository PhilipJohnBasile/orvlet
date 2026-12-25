import { specTypeSchemas } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ServerWorkflowEngine } from "@orvlet/services/server-workflows";
import { workflowCommand, workflowCommands, type WorkflowCommand } from "../workflow-command.js";

const descriptions = {
  start: "Start a workflow in this workspace with a stable idempotency key.",
  list: "List workflow runs in this workspace.",
  show: "Read one workflow run and its durable wait state.",
  signal: "Deliver or buffer a deduplicated signal on a workspace channel.",
  resume: "Resume a sleeping workflow after its deadline.",
  cancel: "Cancel an active workflow run in this workspace.",
  questions: "List pending human questions or answer one by its run and question IDs.",
  hooks: "List workflow webhook activations in this workspace.",
  store: "List, get, set or delete values in a workspace workflow KV namespace.",
} satisfies Record<WorkflowCommand, string>;

export function workflowTools(engine: ServerWorkflowEngine) {
  return (Object.keys(workflowCommands) as WorkflowCommand[]).map((command) => {
    const schema = workflowCommands[command];
    const descriptor = specTypeSchemas.Tool["~standard"].validate({
      name: "workflow_" + command,
      description: descriptions[command],
      inputSchema: { ...z.toJSONSchema(schema), type: "object" },
      annotations: { readOnlyHint: ["show", "list", "hooks"].includes(command), openWorldHint: false },
    });
    if (descriptor.issues) throw Error(`Invalid MCP descriptor for workflow_${command}`);
    return {
      ...descriptor.value,
      schema,
      handler: async (args: unknown) => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify((await workflowCommand(engine, command, args)) ?? null),
          },
        ],
      }),
    };
  });
}
