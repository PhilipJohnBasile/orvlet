// Task-folder tools of `orvlet mcp serve` (specs/multi-folder-projects.md, "CLI and MCP command contracts"):
// read a project's tracked folders, repositories and task folders, and launch one. The launch carries
// `viaAgent`, so Orvlet asks the user in a native sheet first; the project's Host checks every path.
import type { Tool } from "@modelcontextprotocol/server";
import type { McpBridgeClientInfo, McpBridgeMethod, McpBridgeParams, McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { z } from "zod";
import { PROJECT_TASK_FOLDER_LAUNCH_TOOL, projectTaskFolderLaunchInputSchema, type ProjectToolResult } from "./project-tools.js";

type Bridge = <M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>, client: McpBridgeClientInfo) => Promise<McpBridgeResult<M>>;

const TOOL_LIST_TASK_FOLDERS: Tool = {
  name: "list_task_folders",
  title: "List an Orvlet project's task folders",
  description: "The repositories a task folder can check out in an open project (trackedFolders), its tracked repositories, and every task folder with its repository checkouts.",
  inputSchema: {
    type: "object",
    properties: { workspace: { type: "string", description: "A workspace exactly as list_workspaces returns it (a project open in Orvlet)." } },
    required: ["workspace"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TASK_FOLDER_TOOLS: Tool[] = [TOOL_LIST_TASK_FOLDERS, PROJECT_TASK_FOLDER_LAUNCH_TOOL];
export const taskFolderInputSchemas = {
  list_task_folders: z.object({ workspace: z.string().trim().min(1).max(4096) }).strict(),
  create_task_folder: projectTaskFolderLaunchInputSchema,
} as const;

export async function runTaskFolderTool(
  name: keyof typeof taskFolderInputSchemas,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
): Promise<ProjectToolResult> {
  if (name === "list_task_folders") {
    const args = taskFolderInputSchemas.list_task_folders.parse(input);
    return { value: await bridge("taskFolders.list", { workspace: args.workspace }, client) };
  }
  const args = projectTaskFolderLaunchInputSchema.safeParse(input);
  if (!args.success) return { error: args.error.issues[0]?.message ?? "Invalid task folder launch arguments." };
  return { value: await bridge("taskFolders.create", { ...args.data, viaAgent: true }, client) };
}
