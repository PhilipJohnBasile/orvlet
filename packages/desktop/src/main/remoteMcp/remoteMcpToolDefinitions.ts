// Tool definitions of the remote MCP endpoint (specs/remote-mcp-access-modes.md): names, schemas and
// annotations. Which of them a grant sees is decided by its access mode.
import { mcpToolsForMode, type McpAccessGrant } from "@orvlet/shared/mcp-access";

export const REMOTE_MCP_MAX_WAIT_SECONDS = 120;
export const REMOTE_MCP_MAX_BATCH = 5;

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const taskIdInput = {
  type: "object",
  properties: { task_id: { type: "string", minLength: 1, maxLength: 512 } },
  required: ["task_id"],
  additionalProperties: false,
} as const;
const emptyInput = { type: "object", properties: {}, additionalProperties: false } as const;
const modeProp = { type: "string", enum: ["ask", "plan"], description: "Highest permission mode wanted; lowered to what the grant allows." } as const;

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
}

export const REMOTE_MCP_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  { name: "list_workspaces", title: "List Orvlet projects", description: "Projects open in Orvlet windows on this Mac.", inputSchema: emptyInput, annotations: readOnly },
  {
    name: "list_tasks",
    title: "List Orvlet tasks",
    description: "Active and recent tasks with their status.",
    inputSchema: { type: "object", properties: { workspace: { type: "string", description: "A workspace exactly as list_workspaces returns it." } }, additionalProperties: false },
    annotations: readOnly,
  },
  { name: "get_task", title: "Get an Orvlet task", description: "A task's status, what it waits for (answered by the user in Orvlet), and its result once settled.", inputSchema: taskIdInput, annotations: readOnly },
  {
    name: "read_transcript",
    title: "Read an Orvlet task's transcript",
    description: "The task's recent user and assistant messages and one line per tool call. Tool output and file contents are not included.",
    inputSchema: taskIdInput,
    annotations: readOnly,
  },
  { name: "list_models", title: "List Orvlet models", description: "Models the user enabled in Orvlet.", inputSchema: emptyInput, annotations: readOnly },
  {
    name: "wait_for_task",
    title: "Wait for an Orvlet task",
    description: `Waits up to timeout_seconds (at most ${REMOTE_MCP_MAX_WAIT_SECONDS}) until the task settles or needs the user, then returns it like get_task with timed_out.`,
    inputSchema: { type: "object", properties: { task_id: taskIdInput.properties.task_id, timeout_seconds: { type: "integer", minimum: 1, maximum: REMOTE_MCP_MAX_WAIT_SECONDS } }, required: ["task_id"], additionalProperties: false },
    annotations: readOnly,
  },
  {
    name: "start_task",
    title: "Start an Orvlet task",
    description: "Starts a task in a project this client was given. Supervised access asks the user in Orvlet first and starts plan-only tasks.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string" },
        prompt: { type: "string", minLength: 1, maxLength: 20_000 },
        mode: modeProp,
        worktree: { type: "boolean" },
        provider: { type: "string", maxLength: 256 },
        model: { type: "string", maxLength: 512 },
      },
      required: ["workspace", "prompt"],
      additionalProperties: false,
    },
    annotations: writes,
  },
  {
    name: "send_message",
    title: "Message an Orvlet task",
    description: "Sends a message to a task in scope. Supervised access asks the user in Orvlet first.",
    inputSchema: { type: "object", properties: { task_id: taskIdInput.properties.task_id, text: { type: "string", minLength: 1, maxLength: 20_000 } }, required: ["task_id", "text"], additionalProperties: false },
    annotations: writes,
  },
  { name: "interrupt_task", title: "Stop an Orvlet task's run", description: "Stops the run a task in scope has now.", inputSchema: taskIdInput, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
  {
    name: "update_task",
    title: "Update an Orvlet task",
    description: "Renames, pins or archives a task in scope.",
    inputSchema: { type: "object", properties: { task_id: taskIdInput.properties.task_id, title: { type: "string", maxLength: 200 }, pinned: { type: "boolean" }, archived: { type: "boolean" } }, required: ["task_id"], additionalProperties: false },
    annotations: writes,
  },
  {
    name: "create_batch",
    title: "Start several Orvlet tasks",
    description: `Starts up to ${REMOTE_MCP_MAX_BATCH} tasks in one project at once and returns a batch_id.`,
    inputSchema: { type: "object", properties: { workspace: { type: "string" }, prompts: { type: "array", minItems: 1, maxItems: REMOTE_MCP_MAX_BATCH, items: { type: "string", minLength: 1, maxLength: 20_000 } }, mode: modeProp }, required: ["workspace", "prompts"], additionalProperties: false },
    annotations: writes,
  },
  {
    name: "cancel_batch",
    title: "Cancel a batch",
    description: "Stops the runs of every task a batch started that is still in scope.",
    inputSchema: { type: "object", properties: { batch_id: { type: "string" } }, required: ["batch_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "list_scheduled_tasks",
    title: "List scheduled tasks",
    description: "The scheduled tasks of a project this client was given.",
    inputSchema: { type: "object", properties: { workspace: { type: "string" } }, required: ["workspace"], additionalProperties: false },
    annotations: readOnly,
  },
  {
    name: "manage_scheduled_task",
    title: "Manage a scheduled task",
    description: "Enables, disables or runs a scheduled task now.",
    inputSchema: { type: "object", properties: { workspace: { type: "string" }, id: { type: "string" }, action: { type: "string", enum: ["enable", "disable", "run_now"] } }, required: ["workspace", "id", "action"], additionalProperties: false },
    annotations: writes,
  },
];

/** The tools a grant sees: only those its mode admits (a read-only grant lists only declared reads). */
export function remoteMcpToolsFor(access: McpAccessGrant): readonly ToolDefinition[] {
  const admitted = new Set(mcpToolsForMode(access.mode).map((tool) => tool.name));
  return REMOTE_MCP_TOOL_DEFINITIONS.filter((tool) => admitted.has(tool.name));
}

