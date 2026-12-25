// ============================================================
// Todo Tools - session task checklist
// ============================================================
// References: session todo and planning tool behavior

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const TodoStatus = {
  Pending: "pending",
  InProgress: "in_progress",
  Completed: "completed",
} as const;

export type TodoStatus = (typeof TodoStatus)[keyof typeof TodoStatus];

export const TodoPriority = {
  High: "high",
  Medium: "medium",
  Low: "low",
} as const;

export type TodoPriority = (typeof TodoPriority)[keyof typeof TodoPriority];

export const TodoItemSchema = z.object({
  content: z.string().min(1).describe("Brief description of the task"),
  status: z.enum(["pending", "in_progress", "completed"]).describe("Current status of the task"),
  priority: z.enum(["high", "medium", "low"]).describe("Priority level of the task"),
  // Step identity across re-plans (specs/plan-step-identity.md): the runtime assigns `id` to a step the first
  // time it is written and keeps it while the step's text is the same; the agent may send it back.
  id: z.string().min(1).max(64).optional().describe("Stable step id assigned by the runtime; send it back unchanged"),
  summary: z.string().max(2_000).optional().describe("What was done in this step, once it is finished"),
  verification: z.string().max(2_000).optional().describe("How the step's result was checked"),
  note: z.string().max(500).optional().describe("Runtime note, for example that the step was paused"),
});

export type TodoItem = z.infer<typeof TodoItemSchema>;

export const TodoReadInputSchema = z.object({}).strict();
export type TodoReadInput = z.infer<typeof TodoReadInputSchema>;

export const TodoReadInputJsonSchema = lazyToolJsonSchema(TodoReadInputSchema);

export interface TodoReadOutput {
  todos: TodoItem[];
}

export const TodoReadOutputSchema = z
  .object({
    todos: z.array(TodoItemSchema),
  })
  .strict();

export type ParsedTodoReadOutput = z.infer<typeof TodoReadOutputSchema>;

export const TodoReadOutputJsonSchema = lazyToolJsonSchema(TodoReadOutputSchema);

export const TodoWriteInputSchema = z
  .object({
    todos: z
      .array(TodoItemSchema)
      .describe("The complete updated todo list. At most one item may be in_progress at a time."),
  })
  .strict();
// more subagent / A lot of parallel tasks are required in_progress, The Old schema Hard refusal will give
// TodoWrite Failed and triggering follow-on scheduler skipping; the entire paragraph is retained to facilitate rollback or comparison.
// .superRefine((input, context) => {
//   const inProgressCount = input.todos.filter((todo) => todo.status === "in_progress").length;
//   if (inProgressCount <= 1) return;
//   context.addIssue({
//     code: z.ZodIssueCode.custom,
//     message: "At most one todo can be in_progress",
//     path: ["todos"],
//   });
// });

export type TodoWriteInput = z.infer<typeof TodoWriteInputSchema>;

export const TodoWriteInputJsonSchema = lazyToolJsonSchema(TodoWriteInputSchema);

export interface TodoSummary {
  total: number;
  pending: number;
  inProgress: number;
  completed: number;
}

export interface TodoWriteOutput {
  oldTodos: TodoItem[];
  todos: TodoItem[];
  summary: TodoSummary;
  /** In-band nudge: open steps exist but none is in progress (specs/plan-step-identity.md). */
  reminder?: string;
  /** Steps demoted to pending because another step was started. */
  paused?: string[];
}

export const TodoSummarySchema = z
  .object({
    total: contractInteger().nonnegative(),
    pending: contractInteger().nonnegative(),
    inProgress: contractInteger().nonnegative(),
    completed: contractInteger().nonnegative(),
  })
  .strict();

export const TodoWriteOutputSchema = z
  .object({
    oldTodos: z.array(TodoItemSchema),
    todos: z.array(TodoItemSchema),
    summary: TodoSummarySchema,
    reminder: z.string().optional(),
    paused: z.array(z.string()).optional(),
  })
  .strict();

export type ParsedTodoWriteOutput = z.infer<typeof TodoWriteOutputSchema>;

export const TodoWriteOutputJsonSchema = lazyToolJsonSchema(TodoWriteOutputSchema);

export interface TodoReadToolCall {
  id: ToolCallId;
  name: "TodoRead";
  input: TodoReadInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface TodoWriteToolCall {
  id: ToolCallId;
  name: "TodoWrite";
  input: TodoWriteInput;
  traceId: TraceId;
  startedAt: Date;
}

export function isTodoToolName(value: string | undefined): value is "TodoRead" | "TodoWrite" {
  return value === "TodoRead" || value === "TodoWrite";
}

export function todoItemsFromToolResultContent(content: string): TodoItem[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }

  const readResult = TodoReadOutputSchema.safeParse(parsed);
  if (readResult.success) {
    return cloneTodos(readResult.data.todos);
  }

  const writeResult = TodoWriteOutputSchema.safeParse(parsed);
  if (writeResult.success) {
    return cloneTodos(writeResult.data.todos);
  }

  return undefined;
}

export function formatTodoStateForModel(todos: readonly TodoItem[]): string {
  if (todos.length === 0) {
    return "";
  }

  return [
    "Current session todo state (authoritative):",
    ...todos.map(
      (todo, index) => `${index + 1}. [${todo.status}][${todo.priority}] ${todo.content}`,
    ),
  ].join("\n");
}

function cloneTodos(todos: readonly TodoItem[]): TodoItem[] {
  return todos.map((todo) => ({ ...todo }));
}
