// Typed structured turn outputs for `orvlet mcp serve` (specs/typed-turn-outputs.md):
// adds `output_schema` support to `start_task` and exposes `send_task` (confirmed in Orvlet).
import type { Tool } from "@modelcontextprotocol/server";
import {
  MCP_BRIDGE_MAX_PROMPT_CHARS,
  mcpBridgeParamsSchemas,
  type McpBridgeClientInfo,
  type McpBridgeMethod,
  type McpBridgeParams,
  type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import { outputRequestProblem, outputSchemaProblem } from "@orvlet/shared/run-output";
import { z } from "zod";

type TypedOutputBridgeCaller = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  client: McpBridgeClientInfo,
) => Promise<McpBridgeResult<M>>;

export const OUTPUT_SCHEMA_TOOL_PROPERTY = {
  type: "object",
  description:
    "Optional JSON Schema (Draft 7 / 2020-12, at most 32 KB) that the turn must match by calling `submit_output` before finishing. The validated JSON value is returned on `get_task` under `output`.",
} as const;

export const outputSchemaArgSchema = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    const problem = outputSchemaProblem(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

export const TOOL_SEND_TASK: Tool = {
  name: "send_task",
  title: "Send a message to an Orvlet task",
  description:
    "Asks the user in Orvlet to send a follow-up message to an existing task. Optionally attaches an `output_schema` JSON Schema (<= 32 KB) so the agent must call `submit_output` with matching JSON before finishing. Follow the result with get_task.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", minLength: 1, maxLength: 512, description: "Existing task id from start_task or list_tasks." },
      text: {
        type: "string",
        minLength: 1,
        maxLength: MCP_BRIDGE_MAX_PROMPT_CHARS,
        description: "Message to send to the task.",
      },
      output_schema: OUTPUT_SCHEMA_TOOL_PROPERTY,
    },
    required: ["task_id", "text"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export const typedOutputInputSchemas = {
  start_task: z
    .object({
      workspace: z.string().trim().min(1).max(4096),
      prompt: z.string().trim().min(1).max(MCP_BRIDGE_MAX_PROMPT_CHARS),
      mode: z.enum(["ask", "plan"]).default("ask"),
      output_schema: outputSchemaArgSchema.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.output_schema !== undefined) {
        const problem = outputRequestProblem(value.output_schema, value.prompt);
        if (problem) ctx.addIssue({ code: "custom", path: ["output_schema"], message: problem });
      }
    }),
  send_task: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      text: z.string().trim().min(1).max(MCP_BRIDGE_MAX_PROMPT_CHARS),
      output_schema: outputSchemaArgSchema.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.output_schema !== undefined) {
        const problem = outputRequestProblem(value.output_schema, value.text);
        if (problem) ctx.addIssue({ code: "custom", path: ["output_schema"], message: problem });
      }
    }),
} as const;

export type TypedOutputToolName = "send_task";

export type TypedOutputToolResult = { value: Record<string, unknown> } | { error: string };

export async function runTypedOutputTool(
  name: TypedOutputToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: TypedOutputBridgeCaller,
): Promise<TypedOutputToolResult> {
  if (name === "send_task") {
    const args = input as z.infer<(typeof typedOutputInputSchemas)["send_task"]>;
    const params = mcpBridgeParamsSchemas["tasks.send"].parse({
      taskId: args.task_id,
      text: args.text,
      ...(args.output_schema ? { outputSchema: args.output_schema } : {}),
    });
    const sent = await bridge("tasks.send", params, client);
    return {
      value: {
        task_id: sent.taskId,
        note: "The message was sent to the task in Orvlet. Follow it with get_task.",
      },
    };
  }
  return { error: `Unknown typed-output tool: ${String(name)}` };
}
