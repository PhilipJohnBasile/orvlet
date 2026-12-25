import type { ConversationRow, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkflowCausalityGraphData } from "@/components/workflow-graph/types.js";
import type { WorkflowRunCardSummary } from "@/ToolCallBlocks/shared.js";

/**
 * Step progress: **completed / scheduled** (settled / observed). A dynamic workflow has no static total, so the denominator is
 * the number of scheduled nodes, and it never reaches a full percentage.
 *
 * Exported instead of staying in the builder function: state capsules and the Workflows division read the same rule. This file is the only implementation of that rule.
 */
export function workflowRunStepCounts(run: WorkflowRunState): {
  nodesSettled: number;
  nodesTotal: number;
} {
  let nodesSettled = 0;
  for (const node of run.nodes) {
    if (node.phase === "settled") nodesSettled += 1;
  }
  return { nodesSettled, nodesTotal: run.nodes.length };
}

/**
 * The tool card → workflow run connection.
 *
 * The source of truth is each run's `toolCallId` in `workflowRuns` (the schema note calls it
 * "the link key from the tool card to the details page"); the tools' own output in v4 only leaves
 * `formatCreateWorkflowModelContent`'s chosen words, and `status` / `backgroundTaskId`
 * and other structured fields are not present at all.
 *
 * It is a pure function, not part of the component's `useMemo`: the word count (settled vs observed) is the only
 * rule that differs here, and the difference Map does not need to render anything.
 */
export function buildWorkflowRunByToolCallId(
  runs: readonly WorkflowRunState[] | undefined,
): ReadonlyMap<string, WorkflowRunCardSummary> {
  const byToolCallId = new Map<string, WorkflowRunCardSummary>();
  for (const run of runs ?? []) {
    // No toolCallId for the run, so there are no pointable cards or tables.
    if (!run.toolCallId) continue;
    const { nodesSettled, nodesTotal } = workflowRunStepCounts(run);
    byToolCallId.set(run.toolCallId, {
      runId: run.runId,
      status: run.status,
      ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
      nodesSettled,
      // It is observed (not the total number): the number of nodes in the dynamic workflow is determined by the script at runtime.
      nodesTotal,
      agents: run.actors.length,
      // Live projections are all on: the card timeline connected to lights, pills, and tints.
      run,
      // The constraint is the state (CLI run-settled loaded on resume; the gate, reducer, and transport decide), not the UI.
      ...(run.resumable === true ? { resumable: true as const } : {}),
    });
  }
  return byToolCallId;
}

/**
 * runId is the key link (a run can have multiple cards).
 *
 * ResumeWorkflowRun tools have a toolCallId **never found** on the run—in the project, run.toolCallId is transformed by trans;
 * resume follows the original CreateWorkflow "detail page" join and does not change the wording; and resume's
 * display carries the runId (≡ backgroundTaskId ≡ workId), connecting the same project by runId.
 * The sidebar run tab identity also uses runId as key, so opening from the original resume or the original create opens the same tab.
 */
export function buildWorkflowRunByRunId(
  runs: readonly WorkflowRunState[] | undefined,
): ReadonlyMap<string, WorkflowRunCardSummary> {
  const byRunId = new Map<string, WorkflowRunCardSummary>();
  for (const run of runs ?? []) {
    const { nodesSettled, nodesTotal } = workflowRunStepCounts(run);
    byRunId.set(run.runId, {
      runId: run.runId,
      status: run.status,
      ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
      nodesSettled,
      nodesTotal,
      agents: run.actors.length,
      run,
      ...(run.resumable === true ? { resumable: true as const } : {}),
      // Open the request link: WorkflowRunSidePane finds the CreateWorkflow start line (image and script).
      // all on that line). A resume's own id cannot be used—its display has no image.
      ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
    });
  }
  return byRunId;
}

/**
 * In the sidebar run view request, which `toolCallId` should be filled? Not the line in the point, but the **start run's
 * CreateWorkflow** — `WorkflowRunSidePane` goes to the window to find the start line's causalityGraph with the script.
 * The original is displayed on that line; a resume display has no image, and filling it yourself makes the detail page
 * say "You can see this workflow map not in history." `toolCallId` is the permanent projection value; absence
 * returns the middle id—at the opening point the two were equal.
 *
 * Pollution coverage: `openWorkflowRunSidePane` does `{...existing, ...nextTab}` to an existing tab;
 * if the request has the wrong id, it will write the normal tab bad.
 */
export function resolveWorkflowRunOpenToolCallId(
  rowToolCallId: string,
  workflowRun: WorkflowRunCardSummary | undefined,
): string {
  return workflowRun?.toolCallId ?? rowToolCallId;
}

/**
 * runId → the currently stopped qid and gathering for the run. Workflow notification manifest Waiting→Answered is the only data source to turn to.
 *
 * The key is present ⟺ the run is in the projection (cold return after ending); the run's pendingQuestions has a value from the run-settled reducer; the value is a Set (maybe empty = finally answered
 * one; missing key = run not present (with the 8 limit eliminated, neutral Question)).
 *
 * The entire pendingQuestions key is absent (workflow-runs schema is common, and it is an empty Set).
 */
export function buildWorkflowRunPendingQuestionsByRunId(
  runs: readonly WorkflowRunState[] | undefined,
): ReadonlyMap<string, ReadonlySet<string>> {
  const byRunId = new Map<string, ReadonlySet<string>>();
  for (const run of runs ?? []) {
    byRunId.set(run.runId, new Set((run.pendingQuestions ?? []).map((question) => question.qid)));
  }
  return byRunId;
}

/**
 * The "start map" hangs on a line: the card is keyed by **run** characteristics,
 * found by that run's toolCallId, not by which line it hangs on—
 * - CreateWorkflow tools: `display.kind === "create_workflow"` in `causalityGraph`;
 * - Central Direct Start No Toolbar: the card hangs on the start wheel's turnHeader / userInput of
 *   `workflowLaunch`, the same data (same toolCallId, same display schema).
 *
 * A one-off script ask / files.* (No) is not worth an empty orbit; treat it as "no graph"; same judgment as the tool card.
 */
function workflowGraphOfRow(
  row: ConversationRow,
): { toolCallId: string; graph: WorkflowCausalityGraphData } | undefined {
  if (row.kind === "toolCall") {
    const display = row.display;
    if (display?.kind !== "create_workflow") return undefined;
    const graph = display.causalityGraph;
    return graph !== undefined && graph.steps.length > 0
      ? { toolCallId: row.toolCallId, graph }
      : undefined;
  }
  if (row.kind === "turnHeader" || row.kind === "userInput") {
    const launch = row.workflowLaunch;
    const display = launch?.display;
    if (launch === undefined || display?.kind !== "create_workflow") return undefined;
    const graph = display.causalityGraph;
    return graph !== undefined && graph.steps.length > 0
      ? { toolCallId: launch.toolCallId, graph }
      : undefined;
  }
  return undefined;
}

/**
 * toolCallId → card mapping table; the line window is rebuilt for a run from three sources: CreateWorkflow and
 * ResumeWorkflowRun, the start wheel, and run Details / script transcript; the side sheet is taken from this table—
 * "the card starts toolCallId lookup" is only achieved here. If the line window is bordered, the old dialog cannot turn the start line; this is normal,
 * not an error: when no graphic is available, the card falls back to the single-line table header, and the side panel shows "image is not available".
 */
export function buildWorkflowGraphByToolCallId(
  rows: readonly ConversationRow[] | undefined,
): ReadonlyMap<string, WorkflowCausalityGraphData> {
  const byToolCallId = new Map<string, WorkflowCausalityGraphData>();
  for (const row of rows ?? []) {
    const found = workflowGraphOfRow(row);
    // Start wheel turnHeader and userInput each contain the same metadata: first-view.
    if (found !== undefined && !byToolCallId.has(found.toolCallId)) {
      byToolCallId.set(found.toolCallId, found.graph);
    }
  }
  return byToolCallId;
}

/** "Configuration" is the start toolCallId of a modified run, the first one (the agent's cast `settings-<uuid>`). */
const WORKFLOW_SETTINGS_TOOL_CALL_PREFIX = "settings-";

/**
 * For the start toolCallId, there is one more attribution rule:
 * A "configuration" is a modified run (`settings-…`) before its setting is applied—the main agent is in a conversation round; the setting round waits for that round
 * to end—there is no card in the window, and at this point `resumedFrom` maps to the predecessor: its script is structurally the predecessor's.
 * Other runs are not borrowed—the changed script paints another card. The predecessor itself may also be a "configuration", so tracing back along the chain is protected.
 */
export function resolveWorkflowRunGraph(
  graphs: ReadonlyMap<string, WorkflowCausalityGraphData>,
  toolCallId: string,
  runs: readonly WorkflowRunState[] | undefined,
): WorkflowCausalityGraphData | undefined {
  let runByToolCallId: Map<string, WorkflowRunState> | null = null;
  let runByRunId: Map<string, WorkflowRunState> | null = null;
  const ensureRunMaps = () => {
    if (runByToolCallId !== null) return;
    runByToolCallId = new Map();
    runByRunId = new Map();
    for (const candidate of runs ?? []) {
      if (candidate.toolCallId) runByToolCallId.set(candidate.toolCallId, candidate);
      runByRunId.set(candidate.runId, candidate);
    }
  };
  const visited = new Set<string>();
  let current: string | undefined = toolCallId;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const graph = graphs.get(current);
    if (graph !== undefined) return graph;
    if (!current.startsWith(WORKFLOW_SETTINGS_TOOL_CALL_PREFIX)) return undefined;
    ensureRunMaps();
    const run = runByToolCallId!.get(current);
    const predecessorId = run?.resumedFrom;
    current = predecessorId === undefined ? undefined : runByRunId!.get(predecessorId)?.toolCallId;
  }
  return undefined;
}
