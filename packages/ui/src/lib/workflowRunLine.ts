// A pure model of the sidebar workflow run line.
// The input is the confirmed collection of rendered workflowActivity from sessions-index; the output is "which lines, and how many lights each line has".
// No clock, no clock DOM: when a line is finished or lines overlap, only the confirmation of completion is visible, not the time.
import type {
  SessionWorkflowActivity,
  SessionWorkflowPhaseSummary,
  SessionWorkflowRunSummary,
} from "@orvlet/shared/orvlet-protocol-v4";
import { isSessionWorkflowRunLive } from "@orvlet/shared/orvlet-protocol-v4";
import { bandOf, foldPhaseBands, trackOf } from "../components/workflow-timeline/timeline-bands.js";

/** The number of running lines for a session is capped; the rest is collapsed into "+n". */
const WORKFLOW_RUN_LINE_MAX_LINES = 2;
/** Maximum number of stations drawn on the mini orbit; around the active station keep ±2 and put "+n" at the end. */
const WORKFLOW_RUN_RAIL_MAX_STATIONS = 6;
/** Number of stations kept on each side of the active station when overlapping. */
const RAIL_FOLD_RADIUS = 2;

export interface WorkflowRunRailStation {
  name: string;
  status: SessionWorkflowPhaseSummary["status"];
  /** The trail entering this station has already passed a controlled flow (active section). */
  reached: boolean;
  /**
   * The entrance to this station is **two lines**: this station is on the same band as the previous station, but on a different route, so control flow does not come from that station
   * to this station — the two are parallel.
   * The marker hangs **above the standing station** rather than on the segment, so it can be drawn through the window below.
   */
  twin?: true;
}

export interface WorkflowRunRail {
  stations: WorkflowRunRailStation[];
  /** The number of unrendered items ("+n" at the end; 0 means the end suffix is not drawn). */
  hidden: number;
  /** Screenshots have no stage dictionary: they draw a hidden site workflow. */
  implicit: boolean;
}

/** Check whether the flow has arrived at this station: running / done / failed are all counted. */
function isWorkflowRunStationReached(status: SessionWorkflowPhaseSummary["status"]): boolean {
  return status !== "pending";
}

/**
 * The mini orbit: ≤ 6 stages show the full picture; with more, it centers on the running station (if there is no running station, take the last station reached; if still none, take the first station)
 * and keeps 5 stations within ±2, collapsing the rest into "+n" at the end. This is a **fixed window** rather than scrolling: the side bar does not move horizontally.
 */
export function foldWorkflowRunRail(
  phases: readonly SessionWorkflowPhaseSummary[],
): WorkflowRunRail {
  if (phases.length === 0) {
    return { stations: [], hidden: 0, implicit: true };
  }
  // The band must be **laid out in full**: the window only takes a part of it, and the band is connected in declaration order, clipped within the window.
  // It splits the band at the window borders. When split again by a window, the double-line marker goes along with the station.
  const bands = foldPhaseBands(
    phases.length,
    phases.map((phase) => phase.alongside ?? []),
  );
  const all: WorkflowRunRailStation[] = phases.map((phase, index) => {
    const band = index === 0 ? undefined : bandOf(bands, index);
    const twin =
      band !== undefined &&
      band === bandOf(bands, index - 1) &&
      trackOf(bands, index) !== trackOf(bands, index - 1);
    return {
      name: phase.name,
      status: phase.status,
      reached: isWorkflowRunStationReached(phase.status),
      ...(twin ? { twin: true as const } : {}),
    };
  });
  if (all.length <= WORKFLOW_RUN_RAIL_MAX_STATIONS) {
    return { stations: all, hidden: 0, implicit: false };
  }
  let anchor = all.findIndex((station) => station.status === "running");
  if (anchor < 0) {
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (all[index]!.reached) {
        anchor = index;
        break;
      }
    }
  }
  if (anchor < 0) anchor = 0;
  const windowSize = RAIL_FOLD_RADIUS * 2 + 1;
  let start = Math.max(0, anchor - RAIL_FOLD_RADIUS);
  const end = Math.min(all.length, start + windowSize);
  start = Math.max(0, end - windowSize);
  const stations = all.slice(start, end);
  return { stations, hidden: all.length - stations.length, implicit: false };
}

/** Connection between parallel stages: several stations running at the same time are laid out in parallel rows, not in a single row. */
const WORKFLOW_RUN_PARALLEL_SEPARATOR = " ∥ ";

/**
 * When several stations run at the same time, the connecting tooltip is parallel, and the "current stage" is no longer a single station — no one is more present than the others,
 * so that part changes to all the running stations.
 *
 * When only one (or zero) station is running, return `undefined`: the caller falls back to `currentPhase`, and the text is unchanged.
 */
export function workflowRunParallelPhaseLabel(
  phases: readonly SessionWorkflowPhaseSummary[],
): string | undefined {
  const running = phases.filter((phase) => phase.status === "running");
  return running.length > 1
    ? running.map((phase) => phase.name).join(WORKFLOW_RUN_PARALLEL_SEPARATOR)
    : undefined;
}

interface WorkflowRunLineSelection {
  lines: SessionWorkflowRunSummary[];
  /** No painted lines (+n"the word). */
  overflow: number;
}

/**
 * Choose the line to paint: in running forever paint; the ended only in**not confirmed**The time of confirmation (confirmed) = The session was opened.
 * The input order has been arranged by the projections (in the run by the start order before, then recently ended), here only filters and cuts.
 */
export function selectWorkflowRunLines(
  activity: SessionWorkflowActivity | undefined,
  isAcknowledged: (runId: string) => boolean,
): WorkflowRunLineSelection {
  if (activity === undefined) return { lines: [], overflow: 0 };
  const visible = activity.runs.filter(
    (run) => isSessionWorkflowRunLive(run.status) || !isAcknowledged(run.runId),
  );
  return {
    lines: visible.slice(0, WORKFLOW_RUN_LINE_MAX_LINES),
    overflow: Math.max(0, visible.length - WORKFLOW_RUN_LINE_MAX_LINES),
  };
}

/** It has been completed (confirmed) run id: The whole group confirmed at the opening of the meeting. */
export function settledWorkflowRunIds(activity: SessionWorkflowActivity | undefined): string[] {
  if (activity === undefined) return [];
  return activity.runs
    .filter((run) => !isSessionWorkflowRunLive(run.status))
    .map((run) => run.runId);
}

/** in running run Number (the number and number of pulse lamps on the front of the project group). */
export function countLiveWorkflowRuns(activity: SessionWorkflowActivity | undefined): number {
  if (activity === undefined) return 0;
  return activity.runs.filter((run) => isSessionWorkflowRunLive(run.status)).length;
}
