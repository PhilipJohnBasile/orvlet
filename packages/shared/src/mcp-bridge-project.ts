// The project, theme and open bridge requests (specs/project-theme-cli.md), split from mcp-bridge.ts
// for file size. Task-folder requests share the project route. Only the owning Host changes checkouts.
import { z } from "zod";
import { COLOR_THEME_IDS, userColorThemeSchema } from "./color-themes.js";
import { ideWorkspaceFolderSchema } from "./ide-context.js";
import { codeWorkspaceSuggestionSchema, discoveredRepositorySchema, PROJECT_TRACKED_REPOSITORIES_MAX, taskFolderRewindResultSchema } from "./task-folders.js";
import { taskFolderCreateRequestSchema, taskFolderAttachRequestSchema, taskFolderRewindRequestSchema, taskFolderTaskTargetSchema } from "./task-folder-view.js";

/** A workspace key: `workspaceIdentity?.trim() || workspacePath`. */
const workspaceKey = z.string().trim().min(1).max(4096);
const nonCustomThemeIds = COLOR_THEME_IDS.filter((id) => id !== "custom") as [string, ...string[]];

export const MCP_BRIDGE_PROJECT_NAME_MAX = 100;

/**
 * `viaAgent`: the request comes from an agent's MCP tool (`orvlet mcp serve`), so Main asks the user in a native
 * sheet before anything changes (specs/project-theme-cli.md, "Project tools for agents"). The CLI never sets it.
 */
const viaAgent = z.boolean().optional();
const repositoryPaths = z.array(ideWorkspaceFolderSchema).max(16).optional();

export const mcpBridgeProjectParamsSchemas = {
  /** `orvlet project add <path>`: registers a local folder as a project. */
  "projects.add": z.object({ path: ideWorkspaceFolderSchema, viaAgent }).strict(),
  /** An agent creates a new empty folder (its parent must exist) and registers it. Always asks. */
  "projects.create": z.object({ path: ideWorkspaceFolderSchema, viaAgent }).strict(),
  /** An agent clones a repository into a new folder and registers it. Always asks. */
  "projects.clone": z.object({ url: z.string().trim().min(1).max(2048), path: ideWorkspaceFolderSchema, viaAgent }).strict(),
  /** `orvlet project rename`: sets a display name only; an empty name restores the folder name. */
  "projects.rename": z.object({ workspace: workspaceKey, name: z.string().trim().max(MCP_BRIDGE_PROJECT_NAME_MAX), viaAgent }).strict(),
  /** `orvlet project remove`: forgets the project; files and task history stay. */
  "projects.remove": z.object({ workspace: workspaceKey, viaAgent }).strict(),
  /**
   * `orvlet open` / `orvlet app`: focus the open project containing `path` (Main resolves `workspace` from it),
   * optionally with a new-task draft. Never opens a folder that is not already a project.
   */
  "projects.open": z
    .object({
      path: ideWorkspaceFolderSchema.optional(),
      workspace: workspaceKey.optional(),
      newTask: z.boolean().optional(),
      trackedFolders: repositoryPaths,
      repositories: repositoryPaths,
    })
    .strict()
    .refine((value) => value.path !== undefined || value.workspace !== undefined, "needs a path or a workspace"),
  /** MCP `list_task_folders` (specs/multi-folder-projects.md, "CLI and MCP command contracts"): a read. */
  "taskFolders.list": z.object({
    workspace: workspaceKey,
    discover: z.strictObject({ codeWorkspaceFile: workspaceKey.optional() }).optional(),
  }).strict(),
  /** MCP `create_task_folder`: agent-originated, so Main asks the user first; the window's Host launches. */
  "taskFolders.create": taskFolderCreateRequestSchema.omit({ workspacePath: true, workspaceIdentity: true }).extend({ workspace: workspaceKey, viaAgent }).strict(),
  /** `orvlet task-folder attach|restore|rewind`: the project's Host checks every path, as in the Git pane. */
  "taskFolders.attach": taskFolderAttachRequestSchema.omit({ workspacePath: true, workspaceIdentity: true }).extend({ workspace: workspaceKey, viaAgent }).strict(),
  "taskFolders.restore": taskFolderTaskTargetSchema.omit({ workspacePath: true, workspaceIdentity: true }).extend({ workspace: workspaceKey, viaAgent }).strict(),
  "taskFolders.rewind": taskFolderRewindRequestSchema.omit({ workspacePath: true, workspaceIdentity: true }).extend({ workspace: workspaceKey, viaAgent }).strict(),
  /** `orvlet remote pair [--scope name]...` (row 3063): opens a pairing session; repeated scopes replace the default grant. */
  "remote.pair": z.object({ scopes: z.array(z.string().trim().min(1).max(64)).max(32).optional() }).strict(),
  /** `orvlet theme show`. */
  "theme.read": z.object({}).strict(),
  /** `orvlet theme set`: a built-in theme id, or a validated custom theme (installed as the app's custom theme). */
  "theme.set": z
    .object({ builtIn: z.enum(nonCustomThemeIds).optional(), custom: userColorThemeSchema.optional() })
    .strict()
    .refine((value) => (value.builtIn === undefined) !== (value.custom === undefined), "needs exactly one of builtIn or custom"),
  /** `orvlet theme clear`: back to the system default theme. */
  "theme.clear": z.object({}).strict(),
} as const;

const themeStateSchema = z
  .object({
    colorTheme: z.string().max(100),
    customThemeName: z.string().max(100).optional(),
    /** A per-appearance slot theme is configured; it still wins over `colorTheme` in that slot. */
    slotOverrides: z.boolean(),
  })
  .strict();

const taskFolderSummarySchema = z.object({
  taskId: z.string().max(200),
  branch: z.string().max(512),
  rootPath: z.string().max(4096),
  repositories: z.array(z.object({ name: z.string().max(300), repositoryPath: z.string().max(4096), worktreePath: z.string().max(4096) }).strict()).max(PROJECT_TRACKED_REPOSITORIES_MAX),
}).strict();

export const mcpBridgeProjectResultSchemas = {
  "projects.add": z.object({ workspace: workspaceKey, name: z.string().max(300), added: z.boolean() }).strict(),
  "projects.create": z.object({ workspace: workspaceKey, name: z.string().max(300), added: z.boolean() }).strict(),
  /** `cloning`: the clone was still running when the answer was due; the project is added when it finishes. */
  "projects.clone": z.object({ workspace: workspaceKey, name: z.string().max(300), added: z.boolean(), cloning: z.boolean() }).strict(),
  "projects.rename": z.object({ workspace: workspaceKey, name: z.string().max(300) }).strict(),
  "projects.remove": z.object({ workspace: workspaceKey, removed: z.literal(true) }).strict(),
  "projects.open": z.object({ workspace: workspaceKey, opened: z.literal(true) }).strict(),
  "taskFolders.list": z.object({
    workspace: workspaceKey,
    projectKey: workspaceKey,
    trackedFolders: z.array(z.string().max(4096)).max(PROJECT_TRACKED_REPOSITORIES_MAX + 1),
    trackedRepositories: z.array(z.object({ path: z.string().max(4096), name: z.string().max(300) }).strict()).max(PROJECT_TRACKED_REPOSITORIES_MAX),
    taskFolders: z.array(taskFolderSummarySchema).max(256),
    discovery: z.strictObject({
      repositories: z.array(discoveredRepositorySchema).max(PROJECT_TRACKED_REPOSITORIES_MAX),
      suggestions: z.array(codeWorkspaceSuggestionSchema).max(PROJECT_TRACKED_REPOSITORIES_MAX),
    }).optional(),
  }).strict(),
  "taskFolders.create": z.object({ workspace: workspaceKey, taskFolder: taskFolderSummarySchema, layout: z.string().max(2000).optional() }).strict(),
  "taskFolders.attach": z.object({ workspace: workspaceKey, taskFolder: taskFolderSummarySchema }).strict(),
  "taskFolders.restore": z.object({ workspace: workspaceKey, taskFolder: taskFolderSummarySchema }).strict(),
  "taskFolders.rewind": z.object({ workspace: workspaceKey, rewind: taskFolderRewindResultSchema }).strict(),
  "remote.pair": z
    .object({
      code: z.string().min(1).max(64),
      expiresAt: z.number(),
      scopes: z.array(z.string().max(64)).max(32),
      /** No --scope: every permission, which includes access management. */
      includesAccessManagement: z.boolean(),
    })
    .strict(),
  "theme.read": themeStateSchema.extend({ available: z.array(z.string().max(100)).max(200) }).strict(),
  "theme.set": themeStateSchema,
  "theme.clear": themeStateSchema,
} as const;
