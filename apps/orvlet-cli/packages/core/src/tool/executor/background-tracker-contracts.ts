import type {
  ExecutionPort,
  DynamicWorkflowRunSnapshot,
  SubagentTaskSnapshot,
  WorkflowTaskSnapshot,
} from "@orvlet/contracts";

export type BackgroundTaskSnapshot =
  | NonNullable<Awaited<ReturnType<NonNullable<ExecutionPort["getBackgroundTask"]>>>>
  | SubagentTaskSnapshot
  | WorkflowTaskSnapshot
  // The workflow run snapshot takes the `WorkflowTaskSnapshot` form, but the output is relaxed to `unknown` (produced by the script
  // The top-level return value is determined), so it is not necessarily a subtype of `WorkflowTaskSnapshot`.
  | DynamicWorkflowRunSnapshot
  // An MCP call moved to the background by Send now (Join) (row 1661).
  | import("../mcp-background-calls.js").McpBackgroundCallSnapshot;

export type BackgroundTaskWaiter = {
  waitForBackgroundTask(
    taskId: string,
    options?: { signal?: AbortSignal },
  ): Promise<BackgroundTaskSnapshot | undefined>;
};

export type WorkflowTaskWaiter = {
  waitForTask(
    taskId: string,
    options?: { signal?: AbortSignal },
  ): Promise<BackgroundTaskSnapshot | undefined>;
};

/**
 * A tool’s backbone life cycle provider. these five things are divided in five places according to the tool’s name `if (toolCall.name === …)`,
 * Every one backward tool should be remembered to change five places at the same time — `canCancelBackgroundTask` yes legacy `Workflow`
 * hard back false It will be the place of change: it will started payload of cancellable On holiday, the entrance cancelled directly.
 * By the tool name checking a table to get this structure, five divisions degrade to the field to read it.
 *
 * The absence of the province meaning (field absence) consists in the first letter of the spread: No getSnapshot → No quick photo provider (wonder) 1s the questioning;
 * none waitForTerminal → No direct attendees; cancellable Lack of province false.
 */
export interface BackgroundTaskLifecycleProvider {
  /** 1s The source of the query. */
  getSnapshot?: (taskId: string) => Promise<BackgroundTaskSnapshot | undefined>;
  /** The endpoint is the direct waiting (more timely than the query, and the only endpoint source when the query source is absent). */
  waitForTerminal?: (taskId: string) => Promise<BackgroundTaskSnapshot | undefined>;
  /** whether the task running can be cancelled by the user; to decide started/updated payload of `cancellable`. */
  cancellable?: boolean;
}
