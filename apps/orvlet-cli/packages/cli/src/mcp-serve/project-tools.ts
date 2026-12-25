// The project tools of `orvlet mcp serve` (specs/project-theme-cli.md, "Project tools for agents"): read one project and
// create, clone, rename and remove projects. Every write carries `viaAgent`, so Orvlet asks the user in a native sheet
// before anything changes; this process decides nothing about permissions.
import type { Tool } from "@modelcontextprotocol/server";
import { mcpBridgeParamsSchemas, type McpBridgeClientInfo, type McpBridgeMethod, type McpBridgeParams, type McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { taskFolderCreateRequestSchema } from "@orvlet/shared/task-folder-view";
import { PROJECT_TRACKED_REPOSITORIES_MAX, type TaskFolderManifest } from "@orvlet/shared/task-folders";
import { z } from "zod";

type Bridge = <M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>, client: McpBridgeClientInfo) => Promise<McpBridgeResult<M>>;
export type ProjectToolResult = { value: unknown } | { error: string };

const workspaceField = {
  type: "string",
  description: "A workspace exactly as list_workspaces returns it (a project open in Orvlet).",
} as const;
const pathField = { type: "string", description: "An absolute folder path on the Mac that runs Orvlet." } as const;
const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const TOOL_READ_PROJECT: Tool = {
  name: "read_project",
  title: "Read an Orvlet project",
  description: "One project open in Orvlet: its name, whether it is remote, and how many tasks it has with their status.",
  inputSchema: { type: "object", properties: { workspace: workspaceField }, required: ["workspace"], additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

const TOOL_CREATE_PROJECT: Tool = {
  name: "create_project",
  title: "Create an Orvlet project",
  description:
    "Creates a new empty folder (its parent must exist) and adds it to Orvlet as a project. The user approves it in Orvlet first; nothing is created before that.",
  inputSchema: { type: "object", properties: { path: pathField }, required: ["path"], additionalProperties: false },
  annotations: WRITE_ANNOTATIONS,
};

const TOOL_CLONE_PROJECT: Tool = {
  name: "clone_project",
  title: "Clone a repository as an Orvlet project",
  description:
    "Clones a Git repository (https, ssh:// or user@host:path, with no credentials in the URL) into a new folder and adds it as a project. The user approves it in Orvlet first. A large clone may still be running when this returns (cloning: true); the project appears when it finishes.",
  inputSchema: {
    type: "object",
    properties: { url: { type: "string", minLength: 1, maxLength: 2048 }, path: pathField },
    required: ["url", "path"],
    additionalProperties: false,
  },
  annotations: { ...WRITE_ANNOTATIONS, openWorldHint: true },
};

const TOOL_UPDATE_PROJECT: Tool = {
  name: "update_project",
  title: "Rename an Orvlet project",
  description: "Sets the name Orvlet shows for a project (an empty name restores the folder name). The user approves it in Orvlet first.",
  inputSchema: {
    type: "object",
    properties: { workspace: workspaceField, name: { type: "string", maxLength: 100 } },
    required: ["workspace", "name"],
    additionalProperties: false,
  },
  annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
};

const TOOL_DELETE_PROJECT: Tool = {
  name: "delete_project",
  title: "Remove an Orvlet project",
  description:
    "Removes a project from Orvlet's list. Its folder, files and saved task history are not touched, and it is refused while one of its tasks is running. The user approves it in Orvlet first.",
  inputSchema: { type: "object", properties: { workspace: workspaceField }, required: ["workspace"], additionalProperties: false },
  annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true, idempotentHint: true },
};


export const PROJECT_TOOLS: Tool[] = [TOOL_READ_PROJECT, TOOL_CREATE_PROJECT, TOOL_CLONE_PROJECT, TOOL_UPDATE_PROJECT, TOOL_DELETE_PROJECT];

export const projectInputSchemas = {
  read_project: z.object({ workspace: z.string().trim().min(1).max(4096) }).strict(),
  create_project: z.object({ path: z.string().trim().min(2).max(4096) }).strict(),
  clone_project: z.object({ url: z.string().trim().min(1).max(2048), path: z.string().trim().min(2).max(4096) }).strict(),
  update_project: z.object({ workspace: z.string().trim().min(1).max(4096), name: z.string().trim().max(100) }).strict(),
  delete_project: z.object({ workspace: z.string().trim().min(1).max(4096) }).strict(),
} as const;

const repositoryPathsField = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: 4096 },
  maxItems: PROJECT_TRACKED_REPOSITORIES_MAX,
} as const;
const TRACKED_FOLDERS_DESCRIPTION = "Available repository paths on the project Host.";
const REPOSITORIES_DESCRIPTION = "Repository paths to check out. Omit to select every tracked repository.";

export const projectTaskFolderLaunchInputSchema = taskFolderCreateRequestSchema
  .omit({ workspacePath: true, workspaceIdentity: true })
  .extend({
    workspace: projectInputSchemas.read_project.shape.workspace,
    trackedFolders: taskFolderCreateRequestSchema.shape.trackedFolders.describe(TRACKED_FOLDERS_DESCRIPTION),
    repositories: taskFolderCreateRequestSchema.shape.repositories.unwrap().min(1).optional()
      .describe(REPOSITORIES_DESCRIPTION),
  });

export type ProjectTaskFolderLaunchInput = z.infer<typeof projectTaskFolderLaunchInputSchema>;

// Registration requires a dispatcher with a Host launch route that authorizes the requested paths.
export const PROJECT_TASK_FOLDER_LAUNCH_TOOL: Tool = {
  name: "create_task_folder",
  title: "Create an Orvlet task folder",
  description: "Requests coordinated worktree checkouts for a task in an open project. Orvlet authorizes the requested paths before creating checkouts.",
  inputSchema: {
    type: "object",
    properties: {
      workspace: workspaceField,
      taskId: { type: "string", description: "ID of the task the checkouts belong to." },
      branch: { type: "string", description: "Preferred branch name across the selected repositories." },
      baseBranch: { type: "string", description: "Optional base branch for the coordinated checkouts." },
      startFromOrigin: { type: "boolean", description: "Request a fetch from origin when an explicit base other than HEAD is supplied." },
      trackedFolders: { ...repositoryPathsField, description: TRACKED_FOLDERS_DESCRIPTION },
      repositories: { ...repositoryPathsField, minItems: 1, description: REPOSITORIES_DESCRIPTION },
    },
    required: ["workspace", "taskId", "branch"],
    additionalProperties: false,
  },
  annotations: { ...WRITE_ANNOTATIONS, openWorldHint: true },
};

export async function runProjectTaskFolderLaunchTool(
  input: unknown,
  client: McpBridgeClientInfo,
  launchThroughHost: (request: ProjectTaskFolderLaunchInput, client: McpBridgeClientInfo) => Promise<TaskFolderManifest>,
): Promise<ProjectToolResult> {
  const args = projectTaskFolderLaunchInputSchema.safeParse(input);
  if (!args.success) return { error: args.error.issues[0]?.message ?? "Invalid task folder launch arguments." };
  return { value: await launchThroughHost(args.data, client) };
}

export async function runProjectTool(
  name: keyof typeof projectInputSchemas,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
): Promise<ProjectToolResult> {
  switch (name) {
    case "read_project": {
      const args = input as z.infer<(typeof projectInputSchemas)["read_project"]>;
      const project = (await bridge("workspaces.list", {}, client)).workspaces.find((entry) => entry.workspace === args.workspace);
      if (!project) return { error: "No project open in Orvlet has this workspace value. Use list_workspaces." };
      const { tasks } = await bridge("tasks.list", { workspace: args.workspace }, client);
      const byStatus: Record<string, number> = {};
      for (const task of tasks) byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
      return { value: { ...project, tasks: tasks.length, tasks_by_status: byStatus } };
    }
    case "create_project": {
      const args = input as z.infer<(typeof projectInputSchemas)["create_project"]>;
      return { value: await bridge("projects.create", mcpBridgeParamsSchemas["projects.create"].parse({ path: args.path, viaAgent: true }), client) };
    }
    case "clone_project": {
      const args = input as z.infer<(typeof projectInputSchemas)["clone_project"]>;
      return { value: await bridge("projects.clone", mcpBridgeParamsSchemas["projects.clone"].parse({ url: args.url, path: args.path, viaAgent: true }), client) };
    }
    case "update_project": {
      const args = input as z.infer<(typeof projectInputSchemas)["update_project"]>;
      return { value: await bridge("projects.rename", mcpBridgeParamsSchemas["projects.rename"].parse({ workspace: args.workspace, name: args.name, viaAgent: true }), client) };
    }
    case "delete_project": {
      const args = input as z.infer<(typeof projectInputSchemas)["delete_project"]>;
      return { value: await bridge("projects.remove", mcpBridgeParamsSchemas["projects.remove"].parse({ workspace: args.workspace, viaAgent: true }), client) };
    }
  }
}
