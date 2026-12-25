// Access modes of an approved outside MCP client (specs/remote-mcp-access-modes.md, row 3061).
// Pure policy: which tools a mode admits, the highest task mode a started task may have, and whether a
// target is inside a grant's scope. Main enforces it; no window or CLI decides it.
import { z } from "zod";

/** `read` is the default for every approval. Only the user raises it, in Settings. */
export const MCP_ACCESS_MODES = ["read", "supervised", "full"] as const;
export const mcpAccessModeSchema = z.enum(MCP_ACCESS_MODES);
export type McpAccessMode = z.infer<typeof mcpAccessModeSchema>;
export const MCP_ACCESS_DEFAULT_MODE: McpAccessMode = "read";

/** Most projects one grant's scope can list; matches the bridge's workspace limit. */
export const MCP_ACCESS_MAX_WORKSPACES = 50;
/** Task ids one grant remembers as launched by it. */
export const MCP_ACCESS_MAX_LAUNCHED = 200;

export const mcpAccessGrantSchema = z
  .object({
    mode: mcpAccessModeSchema,
    /** Workspace keys (`workspaceIdentity?.trim() || workspacePath`) the client may start tasks in and steer tasks of. */
    workspaces: z.array(z.string().trim().min(1).max(4096)).max(MCP_ACCESS_MAX_WORKSPACES),
    /** Tasks this grant started: always in scope, whatever `workspaces` says. */
    launched: z.array(z.string().min(1).max(512)).max(MCP_ACCESS_MAX_LAUNCHED),
  })
  .strict();
export type McpAccessGrant = z.infer<typeof mcpAccessGrantSchema>;

/** What Settings sends when the user picks a mode and projects for one client. */
export const remoteMcpAccessChoiceSchema = z
  .object({ mode: mcpAccessModeSchema, workspaces: z.array(z.string().trim().min(1).max(4096)).max(MCP_ACCESS_MAX_WORKSPACES) })
  .strict();

export const MCP_ACCESS_READ_ONLY_GRANT: McpAccessGrant = { mode: MCP_ACCESS_DEFAULT_MODE, workspaces: [], launched: [] };

/**
 * `read`: tools that only read. `write`: starts or steers one task; the user confirms each call in Orvlet
 * under `supervised`, and it runs unconfirmed (still under the task's own tool approvals) under `full`.
 * `operate`: every other change; `full` only.
 */
export type McpToolClass = "read" | "write" | "operate";

export interface McpAccessToolSpec {
  readonly name: string;
  readonly class: McpToolClass;
  /** Does the tool take a task id that must be in scope? */
  readonly targetsTask: boolean;
}

export const MCP_ACCESS_TOOLS = [
  { name: "list_workspaces", class: "read", targetsTask: false },
  { name: "list_tasks", class: "read", targetsTask: false },
  { name: "get_task", class: "read", targetsTask: false },
  { name: "read_transcript", class: "read", targetsTask: false },
  { name: "list_models", class: "read", targetsTask: false },
  { name: "wait_for_task", class: "read", targetsTask: false },
  { name: "start_task", class: "write", targetsTask: false },
  { name: "send_message", class: "write", targetsTask: true },
  { name: "interrupt_task", class: "operate", targetsTask: true },
  { name: "update_task", class: "operate", targetsTask: true },
  { name: "create_batch", class: "operate", targetsTask: false },
  { name: "cancel_batch", class: "operate", targetsTask: false },
  { name: "list_scheduled_tasks", class: "operate", targetsTask: false },
  { name: "manage_scheduled_task", class: "operate", targetsTask: false },
] as const satisfies readonly McpAccessToolSpec[];

export type McpAccessToolName = (typeof MCP_ACCESS_TOOLS)[number]["name"];

const RANK: Record<McpAccessMode, number> = { read: 0, supervised: 1, full: 2 };
const NEEDED: Record<McpToolClass, McpAccessMode> = { read: "read", write: "supervised", operate: "full" };

export function mcpToolSpec(name: string): McpAccessToolSpec | undefined {
  return (MCP_ACCESS_TOOLS as readonly McpAccessToolSpec[]).find((tool) => tool.name === name);
}

/** Is a tool of this class admitted under this mode? */
export function mcpModeAdmitsClass(mode: McpAccessMode, toolClass: McpToolClass): boolean {
  return RANK[mode] >= RANK[NEEDED[toolClass]];
}

/** Tools a mode lists (read-only mode lists only tools declared as reads). */
export function mcpToolsForMode(mode: McpAccessMode): readonly McpAccessToolSpec[] {
  return (MCP_ACCESS_TOOLS as readonly McpAccessToolSpec[]).filter((tool) => mcpModeAdmitsClass(mode, tool.class));
}

export type McpTaskMode = "ask" | "plan";
const TASK_MODE_RANK: Record<McpTaskMode, number> = { plan: 0, ask: 1 };

/** The highest permission mode a task started under this access mode may have. `read` starts nothing. */
export function mcpTaskModeCeiling(mode: McpAccessMode): McpTaskMode | null {
  if (mode === "read") return null;
  return mode === "supervised" ? "plan" : "ask";
}

/** The requested task mode, lowered to the ceiling; null when the mode starts nothing. */
export function capMcpTaskMode(mode: McpAccessMode, requested: McpTaskMode): McpTaskMode | null {
  const ceiling = mcpTaskModeCeiling(mode);
  if (!ceiling) return null;
  return TASK_MODE_RANK[requested] <= TASK_MODE_RANK[ceiling] ? requested : ceiling;
}

/** Is a task inside the grant's scope: launched by this grant, or in one of its workspaces? */
export function mcpScopeAllowsTask(grant: McpAccessGrant, task: { taskId: string; workspace: string }): boolean {
  return grant.launched.includes(task.taskId) || grant.workspaces.includes(task.workspace);
}

export function mcpScopeAllowsWorkspace(grant: McpAccessGrant, workspace: string): boolean {
  return grant.workspaces.includes(workspace);
}

export function describeMcpAccessMode(mode: McpAccessMode): string {
  switch (mode) {
    case "read":
      return "Read only: list and read tasks, nothing changes.";
    case "supervised":
      return "Supervised: starts and messages are confirmed in Orvlet first; new tasks plan only.";
    case "full":
      return "Full: starts and steers tasks in its projects without asking; each task's own tool approvals still apply.";
  }
}
