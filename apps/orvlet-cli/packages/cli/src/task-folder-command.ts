// `orvlet task-folder` (specs/multi-folder-projects.md, "CLI and MCP command contracts"): asks the running
// Orvlet app over the local MCP bridge. The window that has the project open answers through the Host that
// owns it, with the same checks as the Git pane (launch choices, the approved worktree layout, workspace
// identity). The CLI never reads or writes the task-folder store and never runs Git itself.
import { isAbsolute } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { McpBridgeMethod, McpBridgeParams } from "@orvlet/shared/mcp-bridge";
import { PROJECT_TRACKED_REPOSITORIES_MAX, taskFolderLaunchRequestSchema } from "@orvlet/shared/task-folders";
import { z } from "zod";
import { bridgeCall, bridgeErrorMessage, canonicalFolder, parseBridgeCliArgs, type BridgeCliContext } from "./bridge-cli.js";

const launchFields = taskFolderLaunchRequestSchema.shape;
const absolutePath = launchFields.workspacePath.refine(isAbsolute, "Expected an absolute path.");
const workspaceSchema = z.strictObject({
  workspacePath: absolutePath,
  workspaceIdentity: launchFields.workspaceIdentity,
});
const taskSchema = workspaceSchema.extend({ taskId: launchFields.taskId });
const targetRef = z.string().trim().min(1).max(512)
  .refine((ref) => !ref.includes("\0") && !ref.startsWith("-"), "Expected a Git checkpoint ref.");

const commandSchemas = {
  discover: workspaceSchema.extend({ codeWorkspaceFile: absolutePath.optional() }),
  list: workspaceSchema,
  create: taskFolderLaunchRequestSchema.extend({
    workspacePath: absolutePath,
    repositories: z.array(absolutePath).min(1).max(PROJECT_TRACKED_REPOSITORIES_MAX).optional(),
  }).omit({ trackedFolders: true }),
  attach: taskSchema.extend({ repositoryPath: absolutePath, baseBranch: launchFields.baseBranch }),
  restore: taskSchema,
  rewind: taskSchema.extend({
    targetRefs: z.record(absolutePath, targetRef)
      .refine((refs) => Object.keys(refs).length <= PROJECT_TRACKED_REPOSITORIES_MAX, "Too many checkpoint refs.")
      .optional(),
  }),
};

export const TASK_FOLDER_USAGE = [
  "Task folder actions: list | create | attach | restore | rewind | discover",
  "Discover lists repositories. Optional codeWorkspaceFile selects suggestions from a workspace file found by the Host.",
  "Pass one JSON object with an absolute workspacePath (and workspaceIdentity for a remote project).",
  "Create requires taskId and branch, and accepts repositories (launch choices that `list` shows as trackedFolders).",
  "Attach, restore, and rewind require taskId. Attach requires repositoryPath. Rewind accepts targetRefs.",
  "The project must be open in the running Orvlet app (Settings → MCP → Use Orvlet from other apps); its Host",
  "does the work and runs a custom worktree layout only when you approved it in the app.",
  "Options: --bridge-file <path>",
  "",
].join("\n");

export type TaskFolderCommandContext = BridgeCliContext;

type Action = keyof typeof commandSchemas;
const isAction = (value: string | undefined): value is Action => value !== undefined && Object.hasOwn(commandSchemas, value);

/** The bridge's workspace key: `workspaceIdentity?.trim() || workspacePath` (a local path in its canonical form). */
async function workspaceKeyOf(input: { workspacePath: string; workspaceIdentity?: string }, cwd: string): Promise<string> {
  const identity = input.workspaceIdentity?.trim();
  if (identity) {
    // Only a remote identity names a different machine; a local identity must be the path itself.
    if (!isRemoteWorkspaceIdentity(identity) && identity !== input.workspacePath) {
      throw new Error("workspaceIdentity must be a remote workspace identity (remote:…); leave it out for a local project.");
    }
    return identity;
  }
  return await canonicalFolder(input.workspacePath, cwd);
}

async function execute(context: TaskFolderCommandContext, bridgeFile: string | undefined, action: Action, input: unknown) {
  const call = <M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>) =>
    bridgeCall(context, { bridgeFile }, "orvlet task-folder", method, params, 120_000);
  const cwd = context.cwd?.() ?? process.cwd();
  switch (action) {
    case "discover": {
      const { codeWorkspaceFile, ...workspace } = commandSchemas.discover.parse(input);
      const view = await call("taskFolders.list", {
        workspace: await workspaceKeyOf(workspace, cwd),
        discover: codeWorkspaceFile ? { codeWorkspaceFile } : {},
      });
      if (!view.discovery) throw new Error("The running app does not support repository discovery.");
      return view.discovery;
    }
    case "list": {
      const parsed = commandSchemas.list.parse(input);
      return call("taskFolders.list", { workspace: await workspaceKeyOf(parsed, cwd) });
    }
    case "create": {
      const { workspacePath, workspaceIdentity, ...launch } = commandSchemas.create.parse(input);
      return call("taskFolders.create", { workspace: await workspaceKeyOf({ workspacePath, workspaceIdentity }, cwd), ...launch });
    }
    case "attach": {
      const { workspacePath, workspaceIdentity, ...rest } = commandSchemas.attach.parse(input);
      return call("taskFolders.attach", { workspace: await workspaceKeyOf({ workspacePath, workspaceIdentity }, cwd), ...rest });
    }
    case "restore": {
      const { workspacePath, workspaceIdentity, taskId } = commandSchemas.restore.parse(input);
      return call("taskFolders.restore", { workspace: await workspaceKeyOf({ workspacePath, workspaceIdentity }, cwd), taskId });
    }
    case "rewind": {
      const { workspacePath, workspaceIdentity, ...rest } = commandSchemas.rewind.parse(input);
      return call("taskFolders.rewind", { workspace: await workspaceKeyOf({ workspacePath, workspaceIdentity }, cwd), ...rest });
    }
  }
}

export async function runTaskFolderCommand(context: TaskFolderCommandContext): Promise<number> {
  const parsed = parseBridgeCliArgs(context.argv);
  const [action, input] = parsed.positionals;
  if (parsed.help && parsed.positionals.length === 0) {
    context.stdout.write(TASK_FOLDER_USAGE);
    return 0;
  }
  if (parsed.error || parsed.positionals.length !== 2 || !isAction(action) || input === undefined) {
    context.stderr.write(parsed.error ? `${parsed.error}\n${TASK_FOLDER_USAGE}` : TASK_FOLDER_USAGE);
    return 1;
  }
  try {
    const result = await execute(context, parsed.bridgeFile, action, JSON.parse(input) as unknown);
    context.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof z.ZodError
      ? error.issues.map(({ path, message: issue }) => [path.join("."), issue].filter(Boolean).join(": ")).join("\n")
      : bridgeErrorMessage(error);
    context.stderr.write(`Task folder ${action} failed: ${message}\n`);
    return 1;
  }
}

/** The `orvlet task-folder` light-command entrypoint. */
export async function runTaskFolderCliCommand(context: TaskFolderCommandContext): Promise<number> {
  return runTaskFolderCommand(context);
}
