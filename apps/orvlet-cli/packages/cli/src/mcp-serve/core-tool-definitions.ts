import type { Tool } from "@modelcontextprotocol/server";
import { OUTPUT_SCHEMA_TOOL_PROPERTY } from "./typed-output-tools.js";

export const MAX_WAIT_SECONDS = 120;

export const ORVLET_MCP_INSTRUCTIONS = [
  "Orvlet is a local AI workbench on this Mac. These tools reach the running Orvlet app.",
  "start_task asks the user in Orvlet before a task is created; the task runs in “Ask before changes” (or “Plan”) and every tool it runs is approved by the user in Orvlet.",
  "Use list_workspaces for valid workspace values, then get_task (with wait_seconds) or read_transcript to follow a task.",
  "search_tasks finds listed tasks by title, project name or worktree branch. interrupt_task, update_task, set_task_config and drain_task_queue change a task only after the user confirms them in Orvlet; read_task_queue lists the task's queued messages without changing anything.",
  "create_project, clone_project, update_project and delete_project change the user's project list only after the user approves each one in Orvlet.",
].join(" ");

const workspaceField = {
  type: "string",
  description: "A workspace exactly as list_workspaces returns it (a project open in Orvlet).",
} as const;

export const TOOL_LIST_WORKSPACES: Tool = {
  name: "list_workspaces",
  title: "List Orvlet projects",
  description: "Projects open in Orvlet windows. start_task only works in one of these.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_START_TASK: Tool = {
  name: "start_task",
  title: "Start an Orvlet task",
  description:
    "Asks the user in Orvlet to start a task with this prompt in a project. The task runs in “Ask before changes” (default) or “Plan”; every change it makes is approved by the user in Orvlet. Returns the task id; follow it with get_task.",
  inputSchema: {
    type: "object",
    properties: {
      workspace: workspaceField,
      prompt: { type: "string", minLength: 1, maxLength: 20_000, description: "What the task should do." },
      mode: {
        type: "string",
        enum: ["ask", "plan"],
        default: "ask",
        description: "“ask”: Ask before changes. “plan”: plan only, no changes.",
      },
      output_schema: OUTPUT_SCHEMA_TOOL_PROPERTY,
    },
    required: ["workspace", "prompt"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export const TOOL_LIST_TASKS: Tool = {
  name: "list_tasks",
  title: "List Orvlet tasks",
  description: "Active and recent tasks with their status (approval, question, running, failed, stopped, done).",
  inputSchema: {
    type: "object",
    properties: { workspace: { ...workspaceField, description: "Only tasks of this workspace." } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_GET_TASK: Tool = {
  name: "get_task",
  title: "Get an Orvlet task",
  description:
    "A task's status, what it waits for (an approval or a question the user answers in Orvlet), and its result (the last assistant message) once it is settled. With wait_seconds, waits while the task is running.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string" },
      wait_seconds: { type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS, default: 0 },
    },
    required: ["task_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_READ_TRANSCRIPT: Tool = {
  name: "read_transcript",
  title: "Read an Orvlet task's transcript",
  description:
    "The task's recent conversation: user and assistant messages and one line per tool call. Tool output and file contents are not included.",
  inputSchema: {
    type: "object",
    properties: { task_id: { type: "string" } },
    required: ["task_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};
