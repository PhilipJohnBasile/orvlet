// The task-control tools of `orvlet mcp serve` (specs/mcp-server-mode.md, row 3176, "Controlling a
// task from another app"): finding listed tasks, stopping a task's run, renaming, pinning or
// archiving it, changing its model or permission mode, and reading or draining its message queue.
// The reads are read-only; every write goes to Main, which shows the user a sheet
// and only then lets the task's own window act — this process decides nothing about permissions.
import type { Tool } from "@modelcontextprotocol/server";
import { MCP_BRIDGE_TASK_QUEUE_MAX, MCP_BRIDGE_TASK_MODES, type McpBridgeClientInfo, type McpBridgeMethod, type McpBridgeParams, type McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { z } from "zod";
import type { ProjectToolResult } from "./project-tools.js";

type Bridge = <M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>, client: McpBridgeClientInfo) => Promise<McpBridgeResult<M>>;

const workspaceField = {
  type: "string",
  description: "A workspace exactly as list_workspaces returns it (a project open in Orvlet).",
} as const;
const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export const TOOL_SEARCH_TASKS: Tool = {
  name: "search_tasks",
  title: "Search Orvlet tasks",
  description:
    "Find tasks open in Orvlet whose title, project name or worktree branch contains this text (case-insensitive). Returns the same task rows as list_tasks, with branch when the task has one.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 200, description: "Text in a task's title, project or branch." },
      workspace: { ...workspaceField, description: "Only tasks of this workspace." },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_INTERRUPT_TASK: Tool = {
  name: "interrupt_task",
  title: "Stop an Orvlet task's run",
  description:
    "Asks the user in Orvlet to stop the task's current run, exactly like pressing Stop in the task. The task keeps its conversation and can be started again; a refused or unanswered request changes nothing.",
  inputSchema: {
    type: "object",
    properties: { task_id: { type: "string" } },
    required: ["task_id"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_UPDATE_TASK: Tool = {
  name: "update_task",
  title: "Rename, pin, archive or re-tag an Orvlet task",
  description:
    "Asks the user in Orvlet to rename (title), pin or unpin (pinned), archive or restore (archived), or set the organizational tags (tags; replaces them outright, an empty list clears) of a task. Pass at least one of title, pinned, archived or tags; only those change. The run is not affected.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string" },
      title: { type: "string", minLength: 1, maxLength: 200 },
      pinned: { type: "boolean" },
      archived: { type: "boolean" },
    },
    required: ["task_id"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_SET_TASK_CONFIG: Tool = {
  name: "set_task_config",
  title: "Change an Orvlet task's model or permission mode",
  description:
    "Asks the user in Orvlet to change the task's model (provider and model exactly as list_models returns them, with optional reasoning_level) or its permission mode. Pass at least one of model or mode; only those change, and the conversation is not affected. A model that list_models does not return is refused before anything changes. The answer reports what the task has now.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string" },
      model: {
        type: "object",
        properties: {
          provider: { type: "string", description: "The provider exactly as list_models returns it." },
          model: { type: "string", description: "The model id exactly as list_models returns it." },
          reasoning_level: { type: "string", description: "A reasoning level the chosen model offers, when any." },
        },
        required: ["provider", "model"],
        additionalProperties: false,
      },
      mode: { type: "string", enum: [...MCP_BRIDGE_TASK_MODES], description: "The task's permission mode." },
    },
    required: ["task_id"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_READ_TASK_QUEUE: Tool = {
  name: "read_task_queue",
  title: "Read an Orvlet task's queued messages",
  description:
    `List the messages waiting in the task's composer queue, oldest first, up to ${MCP_BRIDGE_TASK_QUEUE_MAX}. Read-only: nothing is sent or changed. The answer also says how many messages the queue holds in total.`,
  inputSchema: {
    type: "object",
    properties: { task_id: { type: "string" } },
    required: ["task_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_DRAIN_TASK_QUEUE: Tool = {
  name: "drain_task_queue",
  title: "Drain an Orvlet task's queued messages",
  description:
    `Asks the user in Orvlet to empty the task's message queue, up to ${MCP_BRIDGE_TASK_QUEUE_MAX} messages per call. mode "send" (default) delivers each queued message now, oldest first, like pressing Send now (Join); mode "discard" deletes them without sending. The answer reports how many left the queue and how many remain.`,
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string" },
      mode: {
        type: "string",
        enum: ["send", "discard"],
        description: "send delivers the queued messages now (default); discard deletes them unsent.",
      },
    },
    required: ["task_id"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const taskControlInputSchemas = {
  move_task: z.object({ task_id: z.string().trim().min(1).max(200), workspace: z.string().min(1).max(4096) }).strict(),
  search_tasks: z
    .object({
      query: z.string().trim().min(1).max(200),
      workspace: z.string().trim().min(1).max(4096).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    })
    .strict(),
  interrupt_task: z.object({ task_id: z.string().trim().min(1).max(512) }).strict(),
  update_task: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      title: z.string().trim().min(1).max(200).optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    })
    .strict()
    .refine((value) => value.title !== undefined || value.pinned !== undefined || value.archived !== undefined || value.tags !== undefined, {
      message: "Pass at least one of title, pinned, archived or tags.",
    }),
  set_task_config: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      model: z
        .object({
          provider: z.string().trim().min(1).max(256),
          model: z.string().trim().min(1).max(512),
          reasoning_level: z.string().trim().min(1).max(64).optional(),
        })
        .strict()
        .optional(),
      mode: z.enum(MCP_BRIDGE_TASK_MODES).optional(),
    })
    .strict()
    .refine((value) => value.model !== undefined || value.mode !== undefined, {
      message: "Pass at least one of model or mode.",
    }),
  read_task_queue: z.object({ task_id: z.string().trim().min(1).max(512) }).strict(),
  drain_task_queue: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      mode: z.enum(["send", "discard"]).optional(),
    })
    .strict(),
} as const;

export type TaskControlToolName = keyof typeof taskControlInputSchemas;

export async function runTaskControlTool(
  name: TaskControlToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
): Promise<ProjectToolResult> {
  switch (name) {
    case "move_task": {
      const args = input as z.infer<(typeof taskControlInputSchemas)["move_task"]>;
      return { value: await bridge("tasks.move", { taskId: args.task_id, workspace: args.workspace }, client) };
    }
    case "search_tasks": {
      const args = input as z.infer<(typeof taskControlInputSchemas)["search_tasks"]>;
      return {
        value: await bridge(
          "tasks.search",
          { query: args.query, ...(args.workspace ? { workspace: args.workspace } : {}), limit: args.limit },
          client,
        ),
      };
    }
    case "interrupt_task": {
      const args = input as z.infer<(typeof taskControlInputSchemas)["interrupt_task"]>;
      return { value: await bridge("tasks.interrupt", { taskId: args.task_id }, client) };
    }
    case "update_task": {
      const args = input as z.infer<(typeof taskControlInputSchemas)["update_task"]>;
      return {
        value: await bridge("tasks.update", {
          taskId: args.task_id,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.pinned !== undefined ? { pinned: args.pinned } : {}),
          ...(args.archived !== undefined ? { archived: args.archived } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
        }, client),
      };
    }
    case "set_task_config": {
      const args = input as z.infer<(typeof taskControlInputSchemas)["set_task_config"]>;
      // The caller's ceiling for a model is list_models; refuse here so the user never sees a sheet
      // for a model Orvlet cannot run (the task's own service is the final authority).
      if (args.model !== undefined) {
        const { models } = await bridge("models.list", {}, client);
        const wanted = args.model;
        if (!models.some((entry) => entry.provider === wanted.provider && entry.model === wanted.model)) {
          return { error: "That model is not in list_models. Choose a provider and model exactly as list_models returns them." };
        }
      }
      return {
        value: await bridge("tasks.setConfig", {
          taskId: args.task_id,
          ...(args.model
            ? {
                model: {
                  providerId: args.model.provider,
                  modelId: args.model.model,
                  ...(args.model.reasoning_level !== undefined ? { reasoningLevel: args.model.reasoning_level } : {}),
                },
              }
            : {}),
          ...(args.mode !== undefined ? { mode: args.mode } : {}),
        }, client),
      };
    }
    case "read_task_queue": {
      const args = input as z.infer<(typeof taskControlInputSchemas)["read_task_queue"]>;
      return { value: await bridge("tasks.queue", { taskId: args.task_id, action: "list" }, client) };
    }
    case "drain_task_queue": {
      const args = input as z.infer<(typeof taskControlInputSchemas)["drain_task_queue"]>;
      return {
        value: await bridge("tasks.queue", {
          taskId: args.task_id,
          action: "drain",
          ...(args.mode !== undefined ? { mode: args.mode } : {}),
        }, client),
      };
    }
  }
}

export const TOOL_MOVE_TASK: Tool = {
  name: "move_task", title: "Move an Orvlet task to another workspace",
  description: "Move a saved idle independent task to an already open workspace on the same host, keeping its id and conversation. The user confirms the exact destination in Orvlet. Uses the full remote workspace identity, never a remote path alone.",
  inputSchema: { type: "object", properties: { task_id: { type: "string" }, workspace: workspaceField }, required: ["task_id", "workspace"], additionalProperties: false },
  annotations: WRITE_ANNOTATIONS,
};
