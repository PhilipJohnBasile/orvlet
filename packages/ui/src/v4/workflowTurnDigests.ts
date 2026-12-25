import type {
  WorkflowLaunchMeta,
  WorkflowSettingsAmendMeta,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkflowCausalityGraphData } from "@/components/workflow-graph/types.js";
import type { WorkflowRunCardSummary } from "@/ToolCallBlocks/fileSummaryTypes.js";
import { readWorkflowName } from "@/ToolCallBlocks/renderers/createWorkflowInput.js";
import type { AssistantWorkRow } from "@/v4/conversationTurnFlowItems.js";

/**
 * Analysis of the round-run card: in this round, **the source** names a
 * single run. Functionally pure, same shell as `resolveCronAutomationTurnCards`.
 *
 * Three sources, one rule — any source that names a runId is a card:
 * - Launch turn (`unit.workflowLaunch`): the data itself has runId / toolCallId /
 *   name; it is the only presentation of this round (the user line is unseen).
 * - CreateWorkflow: linked via toolCallId to the (projected) `run.toolCallId` of the start line; the line itself does not name a runId,
 *   so with no linked run it is rejected / no card.
 * - ResumeWorkflowRun: the display carries a runId (the toolCallId projected from the resume start, so the toolCallId
 *   will never be found).
 *
 * The picture is a run property: from the run's **start** toolCallId, get
 * the chart built by the host, regardless of which line the card hangs on
 * — resume therefore shows the same picture as the start line, linked
 * only to live projections (depleted) / a cold-recovery source still
 * yields the card, `summary` disappears and the card retreats into
 * neutrality
 * The same round, the same round run: only one source (the first time).
 */
export interface WorkflowTurnDigest {
  key: string;
  /** The source id of this card (passed to `resolveWorkflowRunOpenToolCallId` to substitute the start id). */
  toolCallId: string;
  runId: string;
  /** The run's `name`; when absent, the renderer localizes it. */
  name: string | undefined;
  graph: WorkflowCausalityGraphData | undefined;
  /** The summary linked to a live projection; absence = the run is not in the projection, and the card returns to a neutral single line ("Finished"). */
  summary: WorkflowRunCardSummary | undefined;
  /**
   * Set the wheel: this card's run is a "configuration"
   * from which run it was modified and what changed. On the upper line of this card: "Modified settings · …"; `at` is the moment of that round.
   */
  settings?: { amend: WorkflowSettingsAmendMeta; at?: number };
}

interface WorkflowTurnDigestSource {
  workflowLaunch?: WorkflowLaunchMeta;
  assistantWorkRows: readonly AssistantWorkRow[];
  /** The start time of this round (the time set for the round). */
  startedAt?: number;
}

interface WorkflowTurnDigestJoin {
  byToolCallId?: ReadonlyMap<string, WorkflowRunCardSummary>;
  byRunId?: ReadonlyMap<string, WorkflowRunCardSummary>;
  graphByToolCallId?: ReadonlyMap<string, WorkflowCausalityGraphData>;
}

export function resolveWorkflowTurnDigests(
  unit: WorkflowTurnDigestSource,
  join: WorkflowTurnDigestJoin,
): WorkflowTurnDigest[] {
  const digests: WorkflowTurnDigest[] = [];
  const seen = new Set<string>();
  const graphOf = (originToolCallId: string | undefined) =>
    originToolCallId === undefined ? undefined : join.graphByToolCallId?.get(originToolCallId);

  const launch = unit.workflowLaunch;
  if (launch !== undefined) {
    seen.add(launch.runId);
    digests.push({
      graph: graphOf(launch.toolCallId),
      key: `launch:${launch.toolCallId}`,
      name: launch.name,
      runId: launch.runId,
      summary: join.byRunId?.get(launch.runId),
      toolCallId: launch.toolCallId,
      ...(launch.amend === undefined
        ? {}
        : {
            settings: {
              amend: launch.amend,
              ...(unit.startedAt === undefined ? {} : { at: unit.startedAt }),
            },
          }),
    });
  }

  for (const row of unit.assistantWorkRows) {
    if (row.kind !== "toolCall") continue;
    const created = join.byToolCallId?.get(row.toolCallId);
    if (created !== undefined) {
      if (seen.has(created.runId)) continue;
      seen.add(created.runId);
      digests.push({
        graph: graphOf(row.toolCallId),
        key: `${row.rowId}:${row.toolCallId}`,
        name: readWorkflowName(row.input),
        runId: created.runId,
        summary: created,
        toolCallId: row.toolCallId,
      });
      continue;
    }
    if (row.display?.kind !== "resume_workflow_run") continue;
    const runId = row.display.runId;
    if (seen.has(runId)) continue;
    seen.add(runId);
    const resumed = join.byRunId?.get(runId);
    digests.push({
      // Started by id Only the connection to the projection is known; not in the projection resume No maps can be found.
      graph: graphOf(resumed?.toolCallId),
      key: `${row.rowId}:${row.toolCallId}`,
      name: undefined,
      runId,
      summary: resumed,
      toolCallId: row.toolCallId,
    });
  }
  return digests;
}
