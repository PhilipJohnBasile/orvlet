// The model and usage tools of `orvlet mcp serve` (specs/mcp-server-mode.md, "Usage"): which models
// the user enabled, and what Orvlet counted locally and the providers last reported. Read-only;
// every answer comes from the running app over the bridge, and this process decides nothing.
import type { Tool } from "@modelcontextprotocol/server";
import type { McpBridgeClientInfo, McpBridgeMethod, McpBridgeParams, McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { z } from "zod";
import type { ProjectToolResult } from "./project-tools.js";

type Bridge = <M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>, client: McpBridgeClientInfo) => Promise<McpBridgeResult<M>>;

export const TOOL_LIST_MODELS: Tool = {
  name: "list_models",
  title: "List Orvlet models",
  description: "Models the user enabled in Orvlet, and whether each runs on this Mac or the local network.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_GET_USAGE: Tool = {
  name: "get_usage",
  title: "Get Orvlet usage and provider limits",
  description:
    "Local usage counted by Orvlet on this Mac (tokens, sessions, turns and cost where prices are known, totals and per model) for the range, plus — when task_id names a task from list_tasks — the rate limits each provider last reported to that task's workspace agent (remaining amounts and reset times, exactly as the providers sent them; Orvlet never estimates quotas).",
  inputSchema: {
    type: "object",
    properties: {
      range: { type: "string", enum: ["7d", "30d", "all"], default: "30d", description: "How far back the local usage counts." },
      task_id: { type: "string", description: "A task from list_tasks; only routes the rate-limit read to that task's workspace agent." },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const usageInputSchemas = {
  list_models: z.object({}).strict(),
  get_usage: z
    .object({
      range: z.enum(["7d", "30d", "all"]).default("30d"),
      task_id: z.string().trim().min(1).max(512).optional(),
    })
    .strict(),
} as const;

export type UsageToolName = keyof typeof usageInputSchemas;

export async function runUsageTool(
  name: UsageToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
): Promise<ProjectToolResult> {
  if (name === "list_models") return { value: await bridge("models.list", {}, client) };
  const args = input as z.infer<(typeof usageInputSchemas)["get_usage"]>;
  return { value: await bridge("usage.read", { range: args.range, ...(args.task_id ? { taskId: args.task_id } : {}) }, client) };
}
