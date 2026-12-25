import type {
  WorkflowRunActor,
  WorkflowRunNode,
  WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import { phaseBinder } from "./instance-phases.js";
import {
  isSyntheticLaneId,
  type StepRunStatus,
  type StepStatusTable,
  type WorkflowCausalityGraphData,
} from "./types.js";

/**
 * Real time viewing ( live view v1)The pure selector.
 *
 * This view is intentionally **not opened** for example: it is the static
 * causal diagram as submitted, plus a layer of state decoration. **The
 * nodes and side-collections of the chart do not change while running** —
 * rank is a single-tone, non-weighted layout by structure, because the
 * overload never puts the card. It costs only one thing: a static step
 * matched to N instances (cycle / fan-out) must reduce its state, and "round
 * 3 failed, round 4 running" is something one card cannot say.
 */
export interface WorkflowRunOverlay {
  /**
   * Maps step ID to evaluated execution status.
   */
  statuses: StepStatusTable;
  /** Whether any steps are actively running (triggers edge animation). */
  animatedEdges: boolean;
}

/**
 * Maps runtime execution node phase to high-level StepRunStatus.
 *
 * `executing`, `repairing`, and `nudged` map to "running".
 * `settled` maps to "failed" or "done" depending on outcome.
 * `queued`, `dispatched`, and `waiting` map to "pending".
 */
export function statusOfRunNode(node: WorkflowRunNode): StepRunStatus {
  switch (node.phase) {
    case "executing":
    case "repairing":
    case "nudged":
      return "running";
    case "settled":
      return node.outcome === "failed" || node.outcome === "cancelled" ? "failed" : "done";
    default:
      return "pending";
  }
}

/**
 * Aggregates a list of instance execution statuses into a single summary status:
 * - Empty -> undefined
 * - Any "running" -> "running"
 * - Both pending and settled -> "running" (in progress)
 * - All pending -> "pending"
 * - Settled: any "failed" -> "failed", otherwise "done"
 */
export function aggregateRunStatuses(
  statuses: readonly StepRunStatus[],
): StepRunStatus | undefined {
  if (statuses.length === 0) return undefined;
  if (statuses.includes("running")) return "running";
  const queued = statuses.includes("pending");
  const settled = statuses.some((status) => status === "done" || status === "failed");
  if (queued) return settled ? "running" : "pending";
  return statuses.includes("failed") ? "failed" : "done";
}

interface OverlayTarget {
  instances: StepRunStatus[];
  lane?: string;
  phase?: string;
}

export function workflowRunOverlay(
  run: WorkflowRunState | undefined,
  graph: WorkflowCausalityGraphData,
): WorkflowRunOverlay {
  // Static preview: return empty table when run is undefined.
  if (!run) return { statuses: {}, animatedEdges: false };

  // Correlate execution nodes to graph steps by siteId, lane, and phase.
  const byStepId = new Map<string, StepRunStatus[]>();
  const targetsBySiteId = new Map<string, OverlayTarget[]>();
  for (const step of graph.steps) {
    const instances: StepRunStatus[] = [];
    byStepId.set(step.id, instances);
    // Preserve candidate lane associations for multi-lane steps.
    const target: OverlayTarget = {
      instances,
      ...(step.source === undefined ? {} : { lane: step.lane }),
      ...(step.phase === undefined ? {} : { phase: step.phase }),
    };
    const siteId = step.source ?? step.id;
    const targets = targetsBySiteId.get(siteId);
    if (targets === undefined) targetsBySiteId.set(siteId, [target]);
    else targets.push(target);
  }

  const binder = phaseBinder(graph, run);
  for (const node of run.nodes) {
    // Ignore nodes without matching siteIds in graph.
    const targets = targetsBySiteId.get(node.siteId);
    if (targets === undefined) continue;
    const status = statusOfRunNode(node);
    for (const target of targets) {
      // Filter out nodes belonging to a different lane.
      const belongsToOtherLane =
        target.lane !== undefined &&
        node.actorSiteId !== undefined &&
        node.actorSiteId !== target.lane;
      if (belongsToOtherLane) continue;
      // Filter out nodes belonging to a different workflow phase.
      const belongsToOtherPhase =
        target.phase !== undefined && !binder.has(target.phase, node.phaseName);
      if (belongsToOtherPhase) continue;
      target.instances.push(status);
    }
  }

  const statuses: StepStatusTable = {};
  let anyRunning = false;
  for (const [stepId, instanceStatuses] of byStepId) {
    const status = aggregateRunStatuses(instanceStatuses);
    if (status === undefined) continue;
    statuses[stepId] = status;
    if (status === "running") anyRunning = true;
  }

  return { statuses, animatedEdges: anyRunning };
}

/**
 * Returns runtime actors belonging to a specific lane, ordered by ordinal.
 * Synthetic lanes (`workspace`, `unknown`) return an empty list.
 */
export function workflowRunActorsForLane(
  run: WorkflowRunState | undefined,
  laneId: string,
): WorkflowRunActor[] {
  if (!run || isSyntheticLaneId(laneId)) return [];
  return run.actors
    .filter((actor) => actor.siteId === laneId)
    .sort((left, right) => left.ordinal - right.ordinal);
}
