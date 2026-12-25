// TaskCreated hooks (specs/hooks.md, "Runtime events"), raised from the tool results of a model
// step. They only observe. (PermissionDenied is raised where the reviewer denies, in the executor.)
import { HookEventName, type TodoItem } from "@orvlet/contracts";
import type { ToolExecutionResult } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { startRuntimeEventHook } from "./hooks-runtime-events.js";

const SUBJECT_MAX_CHARS = 500;

function todoContents(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const content = (item as Partial<TodoItem> | null)?.content;
        return typeof content === "string" ? [content] : [];
      })
    : [];
}

/** The items a TodoWrite result added to the task list (an item whose text was not in the old list). */
export function newTaskSubjects(output: unknown): string[] {
  if (typeof output !== "object" || output === null) return [];
  const { oldTodos, todos } = output as { oldTodos?: unknown; todos?: unknown };
  const before = new Set(todoContents(oldTodos));
  return todoContents(todos).filter((content) => !before.has(content));
}

export function startToolResultRuntimeHooks(
  runtime: AgentRuntimeInternal,
  results: readonly ToolExecutionResult[],
): void {
  for (const result of results) {
    if (result.success && result.toolName === "TodoWrite") {
      newTaskSubjects(result.output).forEach((subject, index) => {
        void startRuntimeEventHook(runtime, {
          hookEventName: HookEventName.TaskCreated,
          taskId: `${result.toolCallId}:${index}`,
          subject: subject.slice(0, SUBJECT_MAX_CHARS),
        });
      });
    }
  }
}
