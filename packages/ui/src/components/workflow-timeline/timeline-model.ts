import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { laneRefsById, type LaneRef } from "@/components/workflow-graph/lane-name.js";
import {
  collapseStatuses,
  liveParticipantView,
  participantStatus,
  participantsOfPhase,
  withImplicitPhase,
} from "@/components/workflow-graph/participant-model.js";
import { phaseBinder } from "@/components/workflow-graph/instance-phases.js";
import { phaseNameMatches, type PhaseNaming } from "@/components/workflow-graph/phase-name.js";
import { phaseMembers } from "@/components/workflow-graph/phase-model.js";
import { workflowRunOverlay } from "@/components/workflow-graph/run-status.js";
import {
  laneClassOf,
  type LaneClass,
  type StepRunStatus,
  type WorkflowCausalityGraphData,
} from "@/components/workflow-graph/types.js";
import {
  assignAirLanes,
  bandOf,
  foldPhaseBands,
  foldPhaseEdges,
  trackOf,
  type RailSpec,
  type TimelineRailKind,
} from "./timeline-bands.js";

/**
 * The timeline model.
 *
 * A pure display function splits `workflowRuns` into three parts: station (phase), orbit segment (the range and the
 * side between two stations), and arc (not the adjacent side). Chat cards, check-in windows and the sidebar list all start from here — one source,
 * "One model, three places of consumption." React, no DOM, no time.
 *
 * The order is **declaration order** (the loaded `phases[]` = the order the first `phase()` was declared in), no longer split: two sibling phases that share only the front drive
 * are ordered in a column by declaration order, and the side between them becomes an arc decided by **direction** (the target is on the left), not by reading the loaded
 * `back` — the analyst is re-inserted (the second `phase("plan")` marker) on the front side, and on the picture it remains to the left.
 */

export type TimelineInk = "faint" | "strong" | "march";
export type { TimelineRailKind } from "./timeline-bands.js";
// Splitting the arc is a pure segment composition, living alongside the overlapping bands in timeline-bands.ts; here we go. The rendering layer's entry points remain the same.
export { arcLaneCount, assignArcLanes } from "./timeline-bands.js";

export interface TimelinePill {
  /** Participants after resolving the id (e.g. card `${participant}@${ordinal}`); used as the React key. */
  key: string;
  lane: LaneRef;
  laneClass: LaneClass;
  /** The engine is running (the persona may rewrite the name in the script; the render path shows the name when absent). */
  runtimeName?: string;
  /** The workflow avatar number assigned by agent identity, reused across stages. */
  avatarIndex?: number;
  /** none when run is undefined (stat pills, same styling as pending). */
  status: StepRunStatus | undefined;
  /** The pill corresponds to the state; it is not synthesized (workspace / unknown). */
  instance?: { siteId: string; ordinal: number; sessionId?: string };
  /**
   * Slot labels are assigned as follows: if there are instances, the number is the instance number; if there are none, it is the **future**
   * number — member card `member.index + 1`, and the single card and `many` each add 1 (the engine assigns them in site order). Only live runs
   * on the agent path have it; with it, a subsidiary that has not yet started can also open a placeholder transcript tab.
   */
  slot?: { siteId: string; ordinal: number };
  /**
   * Slot screenshots:
   * When there is no instance and no session, it can open the **whole run's script transcript**, the first card at this station.
   * and `slot` only exists on live runs on the workspace path; with no run there is nothing to open.
   */
  workspace?: { phaseId: string };
  /** The participant at this stage's step id (used for side-rail activity and counting). */
  stepIds: string[];
  /** This is an instance of the upgrade question (`run.pendingQuestions`); the list rules read it. */
  asking?: true;
}

export interface TimelineStation {
  id: string;
  naming: PhaseNaming;
  pills: TimelinePill[];
  /** Member step's overlapping state; undefined when there is no run. */
  status: StepRunStatus | undefined;
  /** Whether any node in the projection falls on this station's site. */
  visited: boolean;
  /** The greatest ordinal among the nodes on the site; 0 = not reached. */
  rounds: number;
  /** Whether it is the source or target of any loop (left-to-left arc) — only this station shows `⟳ n`. */
  onLoop: boolean;
  /** where the trail is (`timeline-bands.ts`); Take all out 0, The main line. */
  track: number;
  /** `settled / observed`; No one nodes were observed when they were absent. */
  fraction?: { settled: number; observed: number };
  /** The last station not closed yet in the flow draft. */
  typing?: true;
}

/** A trail between the two stations connected in front and in the back of a trail; the bottom point indicates the direction `stations`. */
export interface TimelineRail {
  from: number;
  to: number;
  ink: TimelineInk;
  /** The absence = A normal section on one orbit; the two ends are `fork` / `merge`, The two stages on the trail are `twin`. */
  kind?: TimelineRailKind;
}

/**
 * Not in the neighborhood:`to < from` It is back.`lane` from 0 Close to the track is 0; Only in x on**Related**The arc is divided
 * (see {@link assignArcLanes}), They are unrelated to each other.
 */
export interface TimelineArc {
  from: number;
  to: number;
  lane: number;
  ink: TimelineInk;
  /** Which orbit is painted in the air; the divide is calculated by space, so `arcLaneCount` First to press `air` and screening. */
  air: number;
}

/** a trail within the band;`stations` It is its member, the declaration order. */
export interface TimelineTrack {
  stations: number[];
  /** Crossing into this orbit; without the front drive, the front stands to the point of arrival. */
  entry: TimelineInk;
  /** This trail combines out the paint; no combining station at the end stands to not arrive. */
  exit: TimelineInk;
}

/** A band: a continuous sequence of declared phases grouped into tracks (`timeline-bands.ts`). */
export interface TimelineBand {
  from: number;
  to: number;
  /** Preceding fork station on main line. */
  pred?: number;
  /** Subsequent join station on main line. */
  join?: number;
  tracks: TimelineTrack[];
}

export interface WorkflowTimelineModel {
  stations: TimelineStation[];
  rails: TimelineRail[];
  arcs: TimelineArc[];
  /** Parallel phase execution bands; empty if no concurrency declared. */
  bands: TimelineBand[];
  /** Currently executing station index, if any. */
  runningIndex: number | undefined;
  /** Whether backed by an active run state. */
  live: boolean;
  /** Draft authoring metadata from parser (`draft-scan.ts`). */
  draft?: { agents: number };
}

interface ObservedPhase {
  visited: boolean;
  rounds: number;
  settled: number;
  observed: number;
  /** The control flow has entered this station (`run.phases` It has its entry records.) */
  entered: boolean;
}

type WorkflowRunPhaseEntry = NonNullable<WorkflowRunState["phases"]>[number];

/**
 * The entry record: by name linked (`phaseNameMatches`, Rules are taken phase-name.ts, The same one is linked to the same one 128 Words
 * There may be two records under the front line, the exact one priority.
 */
function phaseEntryFor(
  run: WorkflowRunState | undefined,
  name: string | undefined,
): WorkflowRunPhaseEntry | undefined {
  const entries = run?.phases;
  if (entries === undefined || name === undefined) return undefined;
  return (
    entries.find((entry) => entry.name === name) ??
    entries.find((entry) => phaseNameMatches(name, entry.name))
  );
}

/** `currentPhase` Related to one station, with {@link phaseEntryFor} The same name rule. */
function isCurrentPhase(run: WorkflowRunState | undefined, name: string | undefined): boolean {
  return phaseNameMatches(name, run?.currentPhase);
}

/**
 * Station indicator status resolution:
 * Prioritizes active running or failed node states, then run control-flow position (`currentPhase`).
 * Finished or skipped phases reflect completed or pending states accordingly.
 */
function stationStatus(
  run: WorkflowRunState | undefined,
  nodeStatus: StepRunStatus | undefined,
  current: boolean,
  entered: boolean,
): StepRunStatus | undefined {
  if (run === undefined) return undefined;
  if (nodeStatus === "running" || nodeStatus === "failed") return nodeStatus;
  const live = run.status === "running" || run.status === "pending";
  if (current && live) return "running";
  // If the run reached a terminal state while this phase was active, reflect completed or failed.
  if (current) return run.status === "completed" ? "done" : "failed";
  if (nodeStatus !== undefined) return nodeStatus;
  return entered ? "done" : "pending";
}

/**
 * Aggregates observed node execution metrics for a specific workflow phase.
 */
function observePhase(
  run: WorkflowRunState | undefined,
  siteIds: ReadonlySet<string>,
  entry: WorkflowRunPhaseEntry | undefined,
  belongs: (node: WorkflowRunState["nodes"][number]) => boolean,
): ObservedPhase {
  const result: ObservedPhase = {
    entered: false,
    observed: 0,
    rounds: 0,
    settled: 0,
    visited: false,
  };
  if (run === undefined) return result;
  for (const node of run.nodes) {
    if (!siteIds.has(node.siteId) || !belongs(node)) continue;
    result.visited = true;
    result.observed += 1;
    if (node.ordinal > result.rounds) result.rounds = node.ordinal;
    if (node.phase === "settled") result.settled += 1;
  }
  // Record phase entry and rounds from runtime execution phase log.
  if (entry !== undefined) {
    result.entered = true;
    result.visited = true;
    if (entry.rounds > result.rounds) result.rounds = entry.rounds;
  }
  return result;
}

/**
 * Collects step site identifiers for steps belonging to a phase.
 */
function siteIdsOf(steps: readonly WorkflowCausalityGraphData["steps"][number][]): Set<string> {
  return new Set(steps.map((step) => step.source ?? step.id));
}

export function buildWorkflowTimeline(
  input: WorkflowCausalityGraphData,
  run: WorkflowRunState | undefined,
): WorkflowTimelineModel {
  const graph = withImplicitPhase(input);
  const phases = graph.phases ?? [];
  const index = new Map(phases.map((phase, i) => [phase.id, i]));
  const members = phaseMembers(graph);
  const overlay = workflowRunOverlay(run, graph);
  const live = liveParticipantView(graph, run);
  const binder = phaseBinder(graph, run);
  const laneRefs = laneRefsById(graph.lanes);
  const sessionByInstance = new Map(
    (run?.actors ?? []).map((actor) => [`${actor.siteId}@${actor.ordinal}`, actor.sessionId]),
  );
  const askingInstances = new Set(
    (run?.pendingQuestions ?? [])
      .filter(
        (question) => question.actorSiteId !== undefined && question.actorOrdinal !== undefined,
      )
      .map((question) => `${question.actorSiteId}@${question.actorOrdinal}`),
  );

  // Deduplicate directed edges between phases.
  const edges: { from: number; to: number }[] = [];
  const seen = new Set<string>();
  for (const edge of graph.phaseEdges ?? []) {
    const from = index.get(edge.from);
    const to = index.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}>${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from, to });
  }
  const folded = foldPhaseBands(
    phases.length,
    phases.map((phase) =>
      (phase.alongside ?? []).flatMap((id) => {
        const at = index.get(id);
        return at === undefined ? [] : [at];
      }),
    ),
  );
  const fold = foldPhaseEdges(phases.length, folded, edges);
  const arcPairs = [...fold.arcs].sort(
    (left, right) => Math.abs(left.from - left.to) - Math.abs(right.from - right.to),
  );
  // Track loop phases from back-arcs.
  const onLoop = new Set<number>();
  for (const arc of arcPairs) {
    if (arc.to >= arc.from) continue;
    for (const end of [arc.from, arc.to]) {
      const band = bandOf(folded, end);
      if (band === undefined) onLoop.add(end);
      else for (let i = band.from; i <= band.to; i += 1) onLoop.add(i);
    }
  }

  // Consistent avatar indexing per agent lane across phases.
  const avatarIndexes = new Map<string, number>();
  const stations: TimelineStation[] = phases.map((phase, i) => {
    const memberSteps = members.get(phase.id) ?? [];
    const observed = observePhase(
      run,
      siteIdsOf(memberSteps),
      phaseEntryFor(run, phase.name),
      (node) => binder.has(phase.id, node.phaseName),
    );
    const pills: TimelinePill[] = participantsOfPhase(live.graph, phase.id).map((participant) => {
      const instance = live.instances[participant.id];
      const lane = laneRefs.get(participant.lane) ?? {
        id: participant.lane,
        laneClass: laneClassOf(participant.lane),
      };
      // When run is undefined, pills are static and unrun.
      const status =
        run === undefined
          ? undefined
          : (participantStatus(participant, overlay.statuses, live.participantStatuses) ??
            "pending");
      const sessionId =
        instance === undefined
          ? undefined
          : sessionByInstance.get(`${participant.lane}@${instance.ordinal}`);
      const slot =
        run !== undefined && lane.laneClass === "agent"
          ? {
              ordinal: instance?.ordinal ?? (participant.member?.index ?? 0) + 1,
              siteId: participant.lane,
            }
          : undefined;
      const avatarKey = `${participant.lane}@${instance?.ordinal ?? (participant.member?.index ?? 0) + 1}`;
      if (lane.laneClass === "agent" && !avatarIndexes.has(avatarKey)) {
        avatarIndexes.set(avatarKey, avatarIndexes.size);
      }
      return {
        ...(lane.laneClass === "agent" ? { avatarIndex: avatarIndexes.get(avatarKey)! } : {}),
        key: participant.id,
        lane,
        laneClass: lane.laneClass,
        ...(instance?.name === undefined ? {} : { runtimeName: instance.name }),
        status,
        ...(instance === undefined
          ? {}
          : {
              instance: {
                ordinal: instance.ordinal,
                siteId: participant.lane,
                ...(sessionId === undefined ? {} : { sessionId }),
              },
            }),
        ...(slot === undefined ? {} : { slot }),
        ...(run !== undefined && lane.laneClass === "workspace"
          ? { workspace: { phaseId: phase.id } }
          : {}),
        stepIds: [...participant.steps],
        ...(instance !== undefined && askingInstances.has(`${participant.lane}@${instance.ordinal}`)
          ? { asking: true as const }
          : {}),
      };
    });
    return {
      id: phase.id,
      naming: { id: phase.id, ...(phase.name === undefined ? {} : { name: phase.name }) },
      pills,
      status: stationStatus(
        run,
        collapseStatuses(
          memberSteps.map((step) => step.id),
          overlay.statuses,
        ),
        isCurrentPhase(run, phase.name),
        observed.entered,
      ),
      visited: observed.visited,
      rounds: observed.rounds,
      onLoop: onLoop.has(i),
      track: trackOf(folded, i),
      ...(observed.observed === 0
        ? {}
        : { fraction: { observed: observed.observed, settled: observed.settled } }),
    };
  });

  const visited = (i: number): boolean => stations[i]?.visited === true;
  let runningIndex: number | undefined;
  for (let i = stations.length - 1; i >= 0; i -= 1) {
    if (stations[i]?.status === "running") {
      runningIndex = i;
      break;
    }
  }

  const rails: TimelineRail[] = fold.rails.map((rail: RailSpec) => ({
    from: rail.from,
    ink: visited(rail.from) && visited(rail.to) ? ("strong" as TimelineInk) : "faint",
    ...(rail.kind === undefined ? {} : { kind: rail.kind }),
    to: rail.to,
  }));
  const lanes = assignAirLanes(arcPairs);
  const arcs: TimelineArc[] = arcPairs.map((arc, at) => {
    const back = arc.to < arc.from;
    const strong = back
      ? visited(arc.from) && (stations[arc.to]?.rounds ?? 0) >= 2
      : visited(arc.from) && visited(arc.to);
    return {
      air: arc.air,
      from: arc.from,
      ink: strong ? "strong" : "faint",
      lane: lanes[at] ?? 0,
      to: arc.to,
    };
  });

  // Highlight active rails or arcs entering running stations.
  for (let r = 0; r < stations.length; r += 1) {
    if (stations[r]?.status !== "running") continue;
    const entry = bandOf(folded, r)?.from ?? r;
    const reentry = arcs.find(
      (arc) =>
        arc.to === entry && arc.from > arc.to && visited(arc.from) && stations[r]!.rounds >= 2,
    );
    if (reentry !== undefined) {
      reentry.ink = "march";
      continue;
    }
    const inbound = rails.filter(
      (rail) => rail.to === r && rail.kind !== "twin" && visited(rail.from),
    );
    if (inbound.length > 0) {
      for (const rail of inbound) rail.ink = "march";
      continue;
    }
    const landing = arcs.find((arc) => arc.to === r && visited(arc.from));
    if (landing !== undefined) landing.ink = "march";
  }

  const railInk = (from: number, to: number): TimelineInk =>
    rails.find((rail) => rail.from === from && rail.to === to && rail.kind !== "twin")?.ink ??
    "faint";
  const bands: TimelineBand[] = fold.bands.map((band) => ({
    from: band.from,
    ...(band.join === undefined ? {} : { join: band.join }),
    ...(band.pred === undefined ? {} : { pred: band.pred }),
    to: band.to,
    tracks: band.tracks.map((members) => {
      const head = members[0]!;
      const tail = members[members.length - 1]!;
      return {
        entry:
          band.pred === undefined
            ? ((visited(head) ? "strong" : "faint") as TimelineInk)
            : railInk(band.pred, head),
        exit:
          band.join === undefined
            ? ((visited(tail) ? "strong" : "faint") as TimelineInk)
            : railInk(tail, band.join),
        stations: [...members],
      };
    }),
  }));

  return { arcs, bands, live: run !== undefined, rails, runningIndex, stations };
}

/** Summarizes activity for a participant pill: step label and counts of ask/read steps. */
export function pillActivity(
  graph: WorkflowCausalityGraphData,
  run: WorkflowRunState | undefined,
  pill: TimelinePill,
): { label: string; asks: number; reads: number } {
  const stepsById = new Map(graph.steps.map((step) => [step.id, step]));
  const statuses = run === undefined ? {} : workflowRunOverlay(run, graph).statuses;
  let asks = 0;
  let reads = 0;
  let running: string | undefined;
  let done: string | undefined;
  let first: string | undefined;
  for (const id of pill.stepIds) {
    const step = stepsById.get(id);
    if (step === undefined) continue;
    if (step.kind === "world-read") reads += 1;
    else asks += 1;
    first ??= step.label;
    const status = statuses[id];
    if (status === "running") running ??= step.label;
    else if (status === "done" || status === "failed") done = step.label;
  }
  return { asks, label: running ?? done ?? first ?? "", reads };
}
