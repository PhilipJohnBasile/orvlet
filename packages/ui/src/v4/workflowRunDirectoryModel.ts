import type {
  V4ConversationWorkflowRunSummary,
  WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";

/**
 * Pure model of the run directory; the single source is the journal.
 *
 * For the task-list footer row: "Finished - N" and the lines on the directory page **must come from the same filter with the same barrel**.
 * If split into two implementations, the page footer may show 5 open runs but only 4 finished.
 * Therefore, only two entries are exported, and counting follows the structure ≡ finished list length (see `countEndedWorkflowRuns` at the end of the file).
 */

/**
 * The number of entries at once.
 *
 * **Two callers must have the same value**: the directory page and the task list each keep one hook whose depth equals the depth
 * difference in terms (the CLI default is 16, the upper limit is 64; see
 * `DEFAULT_LIST_RUNS_LIMIT` in `dynamic-workflow-run-service.ts`). The upper limit is taken without missing anything: this page is the entire history the user can see,
 * while 64 for the journal is a cheap-read limit.
 */
export const WORKFLOW_RUN_DIRECTORY_LIMIT = 64;

/**
 * A directory line is the summary of the query; only `toolCallId` needs to be enforced—**removal happens while the table is built**,
 * so downstream consumers (pagination, counts) can never get a line whose detail page won't open, and no per-line check is needed.
 */
export type WorkflowRunDirectoryRow = V4ConversationWorkflowRunSummary & { toolCallId: string };

interface WorkflowRunDirectory {
  /** `pending` / `running`: still in motion. */
  running: WorkflowRunDirectoryRow[];
  /** `completed` / `errored` / `stopped`: done; the status word on the line is what tells the end state. */
  ended: WorkflowRunDirectoryRow[];
  /**
   * Whether a page is full (there may be more) is judged by the **number of rows the request returned**, not by the line count after filtering:
   * when a page contains old runs missing `toolCallId`, the screen shows zero lines, but "that's all" would be a lie.
   */
  truncated: boolean;
}

/**
 * Runs missing `toolCallId` have no detail page (`workflow-run` tab doesn't know about them; they sit on the same line as the parent session).
 * Users choose to remove them entirely rather than gray them out. The cost: old runs
 * from before the `tool_call_id` column existed are therefore unreachable in the GUI.
 */
function hasDetailAnchor(
  summary: V4ConversationWorkflowRunSummary,
): summary is WorkflowRunDirectoryRow {
  return summary.toolCallId !== undefined;
}

function isEnded(summary: V4ConversationWorkflowRunSummary): boolean {
  return summary.status !== "pending" && summary.status !== "running";
}

/**
 * "Not found" (not loaded yet) vs "empty" (loaded, zero rows) both look like an empty directory: callers rely on the hook returning `null` vs `[]`
 * to tell the two apart, so the models must not be mingled—it is just a barrel.
 *
 * **unsorted**: ordered = query order = last-updated-first (the reorder done when rendering in the CLI equals the decision made at the storage layer),
 * and when the two disagree, the list jumps in place on every refetch.
 */
export function buildWorkflowRunDirectory(
  summaries: readonly V4ConversationWorkflowRunSummary[] | null | undefined,
): WorkflowRunDirectory {
  const rows = (summaries ?? []).filter(hasDetailAnchor);
  return {
    running: rows.filter((row) => !isEnded(row)),
    ended: rows.filter(isEnded),
    truncated: (summaries?.length ?? 0) >= WORKFLOW_RUN_DIRECTORY_LIMIT,
  };
}

/**
 * the task-list footer count. It uses the same table-construction function, so it **equals** the number of ended lines on the directory page—
 * this invariant is why this module exists; don't reimplement it at the call site with `summaries.filter(...)`.
 */
export function countEndedWorkflowRuns(
  summaries: readonly V4ConversationWorkflowRunSummary[] | null | undefined,
): number {
  return buildWorkflowRunDirectory(summaries).ended.length;
}

/**
 * "Does this journal entry have to recover the key?" is the origin of the **live projection**.
 *
 * The value is `number of runs + number of lines`, because the directory expresses only two things: whether a line is there, and where it is
 * - A new run → the first move (it appears in "running");
 * - A running run → the second move (it moves to "ended");
 * - Node-level progress → neither moves.
 *
 * That last item is the key: `revision` is bumped once per motion event, and using it as the trigger means
 * a page read becomes a stream that follows the events; and the reader sees no difference on the directory page.
 *
 * **Two interfaces share this derivation** (task-list count and directory page), for the same reason as `countEndedWorkflowRuns`:
 * if the counts are not consistent, the freshness cannot be consistent either—the bug observed was "the island is updated, the page it opened is not".
 */
export function workflowRunDirectoryRefreshKey(
  runs: readonly WorkflowRunState[] | null | undefined,
): string {
  const all = runs ?? [];
  const settled = all.filter((run) => run.status !== "pending" && run.status !== "running").length;
  return `${all.length}:${settled}`;
}
