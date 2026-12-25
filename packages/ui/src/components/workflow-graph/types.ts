import type { ToolCallCreateWorkflowCausalityGraph } from "@orvlet/shared/orvlet-protocol-v4";

/**
 * The graph the renderer consumes is exactly the bounded display payload from the
 * CreateWorkflow tool — one vocabulary from analyzer to pixels. A future live runtime
 * view reuses the same component by feeding `statuses` (and flipping `animatedEdges`);
 * absence of both renders the static analysis picture.
 *
 * The whole visual vocabulary, deliberately small
 *
 *   a module = a phase · a card = a participant (a subagent, or the workspace, in that
 *   phase) · a collapsed module = a deck of its participants' cards · an arrow = "runs
 *   after" · a terminal dot = the returned artifact
 * Hand-off arrows inside a module are causality facts quotiented by participant; arrows
 * between modules are control flow (the CFG's phase quotient); both are the same arrow.
 * `back` marks a loop's back edge for ranking only — same ink. Steps and lanes stay in the
 * payload as the run-status join key and the inspector's material; neither is drawn.
 */
export type WorkflowCausalityGraphData = ToolCallCreateWorkflowCausalityGraph;
export type WorkflowStepData = WorkflowCausalityGraphData["steps"][number];
export type WorkflowLaneData = WorkflowCausalityGraphData["lanes"][number];
export type WorkflowParticipantData = WorkflowCausalityGraphData["participants"][number];
export type WorkflowHandoffData = WorkflowCausalityGraphData["handoffs"][number];
/**
 * The author groups structure via `phase("…")`. The plain
 * label is the first layer; a label not scripted by the UI marks a hidden phase (participant-model.ts). `phases` /
 * `phaseEdges` are optional, so these two are removed first when undefined — the consumer always gets an array.
 */
export type WorkflowPhaseData = NonNullable<WorkflowCausalityGraphData["phases"]>[number];
export type WorkflowPhaseEdgeData = NonNullable<WorkflowCausalityGraphData["phaseEdges"]>[number];

/** Per-step run state for the live-execution view; keyed by step id. */
export type StepRunStatus = "pending" | "running" | "done" | "failed";

/**
 * The status map indexed by step id. **The preview**: no instances observed for a step → no entries. Absence and `pending` are two things — the first is
 * "there's nothing happening here", the latter is "a real instance in line"; writing both in the same value would let the control flow go untouched
 * and the branch site pull the entire station pending.
 */
export type StepStatusTable = Partial<Record<string, StepRunStatus>>;

/**
 * Three kinds of things can be selected on the canvas: a participant card, a single-stage module,
 * and a terminal return. The `line` field is the host's convenience for locating the script line (permissions block).
 */
export type WorkflowGraphSelectionKind = "participant" | "phase" | "sink";
export interface WorkflowCausalityGraphSelection {
  id: string;
  kind: WorkflowGraphSelectionKind;
  line?: number;
}

/** The single lane every `files.*` read runs in. */
export const WORKSPACE_LANE_ID = "workspace";
/** Lane of an ask whose receiver the analysis could not resolve to an actor site. */
export const UNKNOWN_LANE_ID = "unknown";
/** The terminal marker node: the artifact the workflow returns. */
export const SINK_NODE_ID = "sink";
/**
 * The bottom stage: the first `phase()` declared before the step. It is the only hidden phase for unsigned
 * scripts (the analyst's `phase: "unphased"`). It keeps the id and has **no name** — the displayed name is localized in
 * the UI, and `workspace`/`unknown` follow the same pattern (see phase-name.ts).
 */
export const UNPHASED_PHASE_ID = "unphased";
/**
 * The id of the single hidden module for unmarked scripts (UI synthesis, see `withImplicitPhase` in participant-model.ts).
 * Separate from `unphased`: a word in the script with a label means "for the first label" (ungrouped), while hidden
 * is the whole workflow (Workflow).
 */
export const IMPLICIT_PHASE_ID = "workflow";

/**
 * What a lane IS, which is the only thing colour encodes in this view. `workspace` is
 * not an actor (no mailbox, hence no `fifo`) and `unresolved` is an ask whose receiver
 * the analysis could not site — both are real distinctions. Per-actor identity is
 * carried by the name on the card, not by a tint.
 *
 * It lives here, next to the ids it is derived from, because both the projection and the
 * naming policy (lane-name.ts) key on it.
 */
export type LaneClass = "agent" | "workspace" | "unresolved";

export function laneClassOf(laneId: string): LaneClass {
  if (laneId === WORKSPACE_LANE_ID) return "workspace";
  if (laneId === UNKNOWN_LANE_ID) return "unresolved";
  return "agent";
}

export function isSyntheticLaneId(id: string): boolean {
  return id === WORKSPACE_LANE_ID || id === UNKNOWN_LANE_ID;
}
