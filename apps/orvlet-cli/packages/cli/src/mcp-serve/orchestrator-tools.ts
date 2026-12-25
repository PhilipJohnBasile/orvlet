// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// MCP Tool descriptors for WS-2A orchestrator extensions (specs/mcp-server-mode.md):
// `send_to_user`, `attachment_prepare_upload`, `attachment_discard`, `send_task_attachments`,
// `edit_task_queue_item`, `reorder_task_queue_item`, and `promote_task_queue_item_to_steer`.
import type { Tool } from "@modelcontextprotocol/server";
import {
  MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES,
  MCP_BRIDGE_ATTACHMENT_MAX_BYTES,
  MCP_BRIDGE_ATTACHMENT_MAX_MESSAGE_CHARS,
  MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS,
  MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS,
  MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND,
  MCP_BRIDGE_SEND_TO_USER_MAX_BYTES,
  MCP_BRIDGE_TASK_QUEUE_EDIT_MAX_CHARS,
} from "@orvlet/shared/mcp-bridge";

import {
  BACKGROUND_WAIT_DEFAULT_TIMEOUT_SECONDS,
  BACKGROUND_WAIT_MAX_TASK_IDS,
  BACKGROUND_WAIT_MAX_TIMEOUT_SECONDS,
  isOrchestratorToolName,
  orchestratorInputSchemas,
  runOrchestratorTool,
  type BackgroundWaitHandler,
  type BackgroundWaitResult,
  type OrchestratorToolContext,
  type OrchestratorToolName,
} from "./orchestrator-tool-schemas.js";

export {
  BACKGROUND_WAIT_DEFAULT_TIMEOUT_SECONDS,
  BACKGROUND_WAIT_MAX_TASK_IDS,
  BACKGROUND_WAIT_MAX_TIMEOUT_SECONDS,
  isOrchestratorToolName,
  orchestratorInputSchemas,
  runOrchestratorTool,
  type BackgroundWaitHandler,
  type BackgroundWaitResult,
  type OrchestratorToolContext,
  type OrchestratorToolName,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const TOOL_SEND_TO_USER: Tool = {
  name: "send_to_user",
  title: "Send a verbatim message to the user",
  description:
    "Show the user a verbatim Markdown message (up to 64 KiB) in the task's transcript before your turn ends — for drafts, code blocks, or context for a question. Don't repeat it in your reply.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: {
        type: "string",
        minLength: 1,
        maxLength: 512,
        description: "Target Orvlet task id (optional when server has --task-id).",
      },
      workspace: {
        type: "string",
        minLength: 1,
        maxLength: 4096,
        description: "Optional workspace key from list_workspaces to disambiguate workspace identity.",
      },
      message: {
        type: "string",
        minLength: 1,
        maxLength: MCP_BRIDGE_SEND_TO_USER_MAX_BYTES,
        description: "Markdown shown verbatim in the task transcript (<= 64 KiB UTF-8).",
      },
    },
    required: ["message"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export const TOOL_ATTACHMENT_PREPARE_UPLOAD: Tool = {
  name: "attachment_prepare_upload",
  title: "Prepare a staged attachment upload",
  description:
    "Reserve a private Main-owned staged file (up to 16 MiB) for this MCP session. Write exact size_bytes to upload_path (or pass content_base64 for files <= 512 KiB), then attach via send_task_attachments.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        minLength: 1,
        maxLength: MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS,
        description: "Plain file name (no path separators).",
      },
      mime_type: {
        type: "string",
        minLength: 3,
        maxLength: MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS,
        description: "Valid non-executable MIME type (e.g. image/png, text/plain, application/pdf).",
      },
      size_bytes: {
        type: "integer",
        minimum: 1,
        maximum: MCP_BRIDGE_ATTACHMENT_MAX_BYTES,
        description: "Exact byte length of the file (1..16 MiB).",
      },
      type: {
        type: "string",
        enum: ["image", "file"],
        description: "Attachment kind; inferred from mime_type when omitted.",
      },
      content_base64: {
        type: "string",
        description: `Optional inline base64 payload (decoded <= ${MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES} bytes).`,
      },
    },
    required: ["name", "mime_type", "size_bytes"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_ATTACHMENT_DISCARD: Tool = {
  name: "attachment_discard",
  title: "Discard a pending staged attachment",
  description: "Atomically delete a pending staged attachment created by this session (refused for already-sent attachments).",
  inputSchema: {
    type: "object",
    properties: {
      attachment_id: { type: "string", description: "The attachment_id returned by attachment_prepare_upload." },
    },
    required: ["attachment_id"],
    additionalProperties: false,
  },
  annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
};

export const TOOL_SEND_TASK_ATTACHMENTS: Tool = {
  name: "send_task_attachments",
  title: "Send staged attachments to an Orvlet task",
  description:
    `Send 1 to ${MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND} staged attachments (with an optional message) to a local Orvlet task after the user confirms every attachment in Orvlet.`,
  inputSchema: {
    type: "object",
    properties: {
      task_id: {
        type: "string",
        minLength: 1,
        maxLength: 512,
        description: "Target Orvlet task id (optional when server has --task-id).",
      },
      workspace: { type: "string", minLength: 1, maxLength: 4096, description: "Optional workspace key from list_workspaces." },
      message: {
        type: "string",
        maxLength: MCP_BRIDGE_ATTACHMENT_MAX_MESSAGE_CHARS,
        description: "Optional message accompanying the attachments.",
      },
      attachments: {
        type: "array",
        minItems: 1,
        maxItems: MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND,
        items: {
          type: "object",
          properties: {
            attachment_id: { type: "string" },
            name: { type: "string", maxLength: MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS },
            mime_type: { type: "string", maxLength: MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS },
          },
          required: ["attachment_id"],
          additionalProperties: false,
        },
      },
    },
    required: ["attachments"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_EDIT_TASK_QUEUE_ITEM: Tool = {
  name: "edit_task_queue_item",
  title: "Edit a queued message on an Orvlet task",
  description:
    "Asks the user in Orvlet to replace the text of one queued message (preserving its attachments and queue position). Fails cleanly if the item is no longer queued or is a /compact item.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", minLength: 1, maxLength: 512 },
      queue_item_id: { type: "string", minLength: 1, maxLength: 256, description: "queueItemId from read_task_queue." },
      text: {
        type: "string",
        minLength: 1,
        maxLength: MCP_BRIDGE_TASK_QUEUE_EDIT_MAX_CHARS,
        description: "Replacement queued message text.",
      },
    },
    required: ["task_id", "queue_item_id", "text"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_REORDER_TASK_QUEUE_ITEM: Tool = {
  name: "reorder_task_queue_item",
  title: "Reorder a queued message on an Orvlet task",
  description:
    "Asks the user in Orvlet to move one queued message before before_queue_item_id (or to the end of the queue when null). Fails cleanly if either item is no longer queued.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", minLength: 1, maxLength: 512 },
      queue_item_id: { type: "string", minLength: 1, maxLength: 256, description: "queueItemId from read_task_queue to move." },
      before_queue_item_id: {
        type: ["string", "null"],
        description: "Move before this queueItemId, or pass null to move to the end of the queue.",
      },
    },
    required: ["task_id", "queue_item_id", "before_queue_item_id"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_PROMOTE_TASK_QUEUE_ITEM_TO_STEER: Tool = {
  name: "promote_task_queue_item_to_steer",
  title: "Promote a queued message to steer the active turn",
  description:
    "Asks the user in Orvlet to promote one queued message immediately as steering into the task's active turn (Send now / Join). Fails cleanly if the item is no longer queued.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", minLength: 1, maxLength: 512 },
      queue_item_id: { type: "string", minLength: 1, maxLength: 256, description: "queueItemId from read_task_queue." },
    },
    required: ["task_id", "queue_item_id"],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
};

export const TOOL_BACKGROUND_WAIT: Tool = {
  name: "background_wait",
  title: "Wait on background Orvlet tasks",
  description:
    `Wait up to ${BACKGROUND_WAIT_MAX_TIMEOUT_SECONDS} seconds for 1–${BACKGROUND_WAIT_MAX_TASK_IDS} background or child Orvlet tasks to settle (including waiting on human approval or a question). Pass waiting=false to inspect/clear without polling. Never stops tasks or answers approvals.`,
  inputSchema: {
    type: "object",
    properties: {
      task_ids: {
        type: "array",
        minItems: 1,
        maxItems: BACKGROUND_WAIT_MAX_TASK_IDS,
        items: { type: "string", minLength: 1, maxLength: 512 },
        description: "Unique task IDs to wait on (1–20).",
      },
      waiting: {
        type: "boolean",
        default: true,
        description: "When true (default), poll until tasks settle or timeout_seconds elapses; when false, return immediately.",
      },
      timeout_seconds: {
        type: "integer",
        minimum: 0,
        maximum: BACKGROUND_WAIT_MAX_TIMEOUT_SECONDS,
        default: BACKGROUND_WAIT_DEFAULT_TIMEOUT_SECONDS,
        description: `Maximum wait duration in seconds (0–${BACKGROUND_WAIT_MAX_TIMEOUT_SECONDS}, default ${BACKGROUND_WAIT_DEFAULT_TIMEOUT_SECONDS}).`,
      },
    },
    required: ["task_ids"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

export const ORCHESTRATOR_TOOLS: readonly Tool[] = [
  TOOL_SEND_TO_USER,
  TOOL_ATTACHMENT_PREPARE_UPLOAD,
  TOOL_ATTACHMENT_DISCARD,
  TOOL_SEND_TASK_ATTACHMENTS,
  TOOL_EDIT_TASK_QUEUE_ITEM,
  TOOL_REORDER_TASK_QUEUE_ITEM,
  TOOL_PROMOTE_TASK_QUEUE_ITEM_TO_STEER,
  TOOL_BACKGROUND_WAIT,
];
