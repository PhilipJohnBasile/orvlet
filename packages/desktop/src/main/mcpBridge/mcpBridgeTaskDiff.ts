// The IDE-only task diff request: validate the window projection and guard its workspace paths.
import {
  mcpBridgeError,
  mcpBridgeResultSchemas,
  type McpBridgeParams,
  type McpBridgeMethod,
  type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import { guardIdeTaskDiff } from "./mcpBridgeIdeContext.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

export async function readIdeTaskDiff(
  request: McpBridgeParams<"tasks.diff">,
  signal: AbortSignal,
  askFirst: (
    method: McpBridgeMethod,
    params: unknown,
    signal: AbortSignal,
    notFound: string,
  ) => Promise<unknown>,
): Promise<McpBridgeResult<"tasks.diff">> {
  const result = await askFirst(
    "tasks.diff",
    request,
    signal,
    "No local Orvlet window has a diff for this task.",
  );
  const parsed = mcpBridgeResultSchemas["tasks.diff"].safeParse(result);
  if (!parsed.success || parsed.data.taskId !== request.taskId) {
    throw new McpBridgeRequestError(
      mcpBridgeError("unavailable", "The task diff could not be read in Orvlet."),
    );
  }
  return guardIdeTaskDiff(request.workspace, parsed.data);
}
