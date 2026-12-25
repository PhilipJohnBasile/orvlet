// ============================================================
// Todo Tool Handlers
// ============================================================

import {
  CoreErrorType,
  TodoReadInputJsonSchema,
  TodoReadInputSchema,
  TodoReadOutputJsonSchema,
  TodoReadOutputSchema,
  TodoWriteInputSchema,
  TodoWriteOutputJsonSchema,
  TodoWriteOutputSchema,
  createCoreError,
  type TodoItem,
  type TodoReadOutput,
  type TodoWriteInput,
  type TodoWriteOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";
import { reconcileTodoWrite } from "./todo-reconcile.js";

const MAX_TODO_MODEL_BYTES = 100_000;

// TodoWrite's advertised schema is hand-sized (specs/provider-neutral-models.md, "Prompt
// size"): the description names the item fields, and TodoWriteInputSchema stays authoritative.
const TODO_WRITE_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["todos"],
  properties: {
    todos: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["content", "status", "priority"],
        properties: {
          content: { type: "string" },
          status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          priority: { type: "string", enum: ["high", "medium", "low"] },
          id: { type: "string" },
          summary: { type: "string" },
          verification: { type: "string" },
          note: { type: "string" },
        },
      },
    },
  },
} as const;

const todoReadHandler: ToolHandler = async (input, context) => {
  TodoReadInputSchema.parse(input);

  if (!context.sessionStore) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "SessionStorePort is not configured for TodoRead",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "TodoRead",
        },
        recoverable: false,
      },
    );
  }

  return {
    todos: await context.sessionStore.readTodos({ sessionID: context.sessionId }),
  } satisfies TodoReadOutput;
};

const todoWriteHandler: ToolHandler = async (input, context) => {
  const { todos } = TodoWriteInputSchema.parse(input) as TodoWriteInput;

  if (!context.sessionStore) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "SessionStorePort is not configured for TodoWrite",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "TodoWrite",
        },
        recoverable: false,
      },
    );
  }

  const oldTodos = await context.sessionStore.readTodos({ sessionID: context.sessionId });
  // Steps keep their identity and progress across a re-plan (specs/plan-step-identity.md).
  const reconciled = reconcileTodoWrite(oldTodos, todos);
  await context.sessionStore.updateTodos({ sessionID: context.sessionId, todos: reconciled.todos });

  return {
    oldTodos,
    todos: reconciled.todos,
    summary: summarizeTodos(reconciled.todos),
    ...(reconciled.paused.length > 0 ? { paused: reconciled.paused } : {}),
    ...(reconciled.reminder ? { reminder: reconciled.reminder } : {}),
  } satisfies TodoWriteOutput;
};

export const todoReadToolEntry: ToolEntry = {
  capability: "Read the current session todo list without modifying external state",
  metadata: {
    name: "TodoRead",
    description: "Read the current session todo list",
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 30000,
    maxOutputBytes: MAX_TODO_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: todoReadHandler,
  inputSchema: TodoReadInputJsonSchema,
  outputSchema: TodoReadOutputJsonSchema,
  runtimeInputSchema: TodoReadInputSchema,
  runtimeOutputSchema: TodoReadOutputSchema,
  permission: {
    permission: "todo.read",
    reason: "TodoRead only reads session-local task state",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_TODO_MODEL_BYTES,
    maxModelBytes: MAX_TODO_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_TODO_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "TodoRead was cancelled before todo state was returned",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

export const todoWriteToolEntry: ToolEntry = {
  capability:
    "Replace the current session todo list to track multi-step task progress and resume state",
  metadata: {
    name: "TodoWrite",
    description: `Manage the session checklist displayed to the user as your live progress plan.

- Each entry specifies \`content\`, \`status\` ("pending" | "in_progress" | "completed"), and \`priority\` ("high" | "medium" | "low").
- Pass the complete list on every call; matching step text preserves each item's \`id\`, completion state, \`summary\`, and \`verification\`.
- Mark only a single step \`in_progress\` at once and flip it to \`completed\` once verified; starting another step automatically pauses the previous active item.
- Completed steps may record a brief \`summary\` of changes and a \`verification\` note.
- If pending items remain with none \`in_progress\`, the tool output includes a \`reminder\`.`,
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30000,
    maxOutputBytes: MAX_TODO_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: todoWriteHandler,
  inputSchema: TODO_WRITE_INPUT_SCHEMA as unknown as ToolEntry["inputSchema"],
  outputSchema: TodoWriteOutputJsonSchema,
  runtimeInputSchema: TodoWriteInputSchema,
  runtimeOutputSchema: TodoWriteOutputSchema,
  permission: {
    permission: "todo.write",
    reason: "TodoWrite only updates session-local task state for progress tracking",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_TODO_MODEL_BYTES,
    maxModelBytes: MAX_TODO_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_TODO_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "TodoWrite was cancelled before todo state was updated",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function summarizeTodos(todos: TodoItem[]) {
  return {
    total: todos.length,
    pending: todos.filter((todo) => todo.status === "pending").length,
    inProgress: todos.filter((todo) => todo.status === "in_progress").length,
    completed: todos.filter((todo) => todo.status === "completed").length,
  };
}
