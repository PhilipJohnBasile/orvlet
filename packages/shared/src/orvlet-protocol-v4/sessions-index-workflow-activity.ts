// ============================================================
// sessions-index workflow activity summary
// ============================================================
// The sidebar should draw a column under the session title: a Workflow icon + mini orbit lights + the current phase name, but it cannot subscribe to the whole
// `workflowRuns` (that is, the conversation's authoritative Projects; per run this is the same change. (more...) here is the same snapshot of
// `workflowRuns` + `backgroundWorks` create a subset **with boundaries, only the fields that are actually read by the sidebar** — the summary:
// Functions, no clock — "when the line is finished and when it is overlapped" is determined by the renderer from the confirmed collection; the time is not recorded here.

import { z } from "zod";
import { timestampSchema } from "./core.js";
import type { BackgroundWorkSummary } from "./snapshot.js";
import {
  WORKFLOW_RUNS_LIMITS,
  workflowRunSchema,
  type WorkflowRunNode,
  type WorkflowRunState,
  type WorkflowRunsState,
} from "./workflow-runs.js";

/** Maximum number of runs per session: runs are ordered by start time, with the most recently finished after. */
export const SESSION_WORKFLOW_ACTIVITY_MAX_RUNS = 4;

/**
 * The four states of the status dot, using the same terminology as the card timeline (`STATUS_DOT`). Control flow maps to the outer states: while the phase is
 * running, entered done, the rest pending; completed entered done; errored current failed; stopped current pending.
 *
 * The member nodes add one: when the run is running,
 * **born on this station** and at this moment the node is truly lit. Parallel phases can therefore burn at the same time — control flow only remembers the last marker
 * while A is a child of B, the marker is still working after. The nodes will only say "they are still running," and never change it to done / failed / pending
 * changed to another: failure is left to control flow.
 */
export const sessionWorkflowPhaseStatusSchema = z.enum(["pending", "running", "done", "failed"]);
export type SessionWorkflowPhaseStatus = z.infer<typeof sessionWorkflowPhaseStatusSchema>;

export const sessionWorkflowPhaseSummarySchema = z.object({
  name: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxPhaseNameLength),
  status: sessionWorkflowPhaseStatusSchema,
  /**
   * The other stations still running when entering this station are the **downline** (it falls in this `phases` array, from
   * `run.phaseAlongside`). The sidebar uses this to draw the two parallel stations as a double line. It only declares that the path has this fact —
   * a degraded path has entered the phase). It is set out by entry order, with no parallelism to speak of, so the whole key is absent.
   */
  alongside: z.array(z.number().int().nonnegative()).max(WORKFLOW_RUNS_LIMITS.maxPhases).optional(),
});
export type SessionWorkflowPhaseSummary = z.infer<typeof sessionWorkflowPhaseSummarySchema>;

export const sessionWorkflowRunSummarySchema = z.object({
  runId: z.string().min(1),
  /** Starting tool call id: the key that opens the run pane on click; directly started runs also have one (`launch-` prefix, as with the predecessor). */
  toolCallId: z.string().min(1).optional(),
  /** Title of the workflow background (= the run's display name); present in the project while the corresponding background is running. */
  name: z.string().min(1).optional(),
  status: workflowRunSchema.shape.status,
  stopReason: workflowRunSchema.shape.stopReason,
  resumable: workflowRunSchema.shape.resumable,
  resumedFrom: workflowRunSchema.shape.resumedFrom,
  /** Elapsed-time tooltip at the start of the run; present while the background run is active. */
  startedAt: timestampSchema.optional(),
  /**
   * Phase list, in declaration order: `run.phaseNames` (use it when the run has launched; otherwise fall back to already entered
   * phases + current phase — not chronologically grouped, so the UI renders a hidden "Workflow" placeholder).
   */
  phases: z.array(sessionWorkflowPhaseSummarySchema).max(WORKFLOW_RUNS_LIMITS.maxPhases),
  currentPhase: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxPhaseNameLength).optional(),
  /** Subagent count when status === "running" (tooltip: "{n} agents working"). */
  agentsWorking: z.number().int().nonnegative(),
});
export type SessionWorkflowRunSummary = z.infer<typeof sessionWorkflowRunSummarySchema>;

export const sessionWorkflowActivitySchema = z.object({
  runs: z.array(sessionWorkflowRunSummarySchema).max(SESSION_WORKFLOW_ACTIVITY_MAX_RUNS),
});
export type SessionWorkflowActivity = z.infer<typeof sessionWorkflowActivitySchema>;

export function isSessionWorkflowRunLive(status: SessionWorkflowRunSummary["status"]): boolean {
  return status === "pending" || status === "running";
}

/**
 * "This node is really running right now": it must agree with `statusOfRunNode` in packages/ui and the
 * running reducer's same actor group ( workflow-runs-reducer.ts); the UI side's
 * "{n} agents working" always says the same thing: "running".
 *
 * `dispatched` / `waiting` do not count: the former is the brief state of "session ready, first request not yet received", the latter is pending
 * or has escaped — only actually emitting `node-executing` counts.
 */
function isRunNodeRunning(node: WorkflowRunNode): boolean {
  return node.phase === "executing" || node.phase === "repairing" || node.phase === "nudged";
}

/**
 * Static name ↔ existence marker rule, matching `phaseNameMatches` in packages/ui (workflow-graph/phase-name.ts):
 * match exactly and only strip the prefix when the name was truly truncated, otherwise a "plan" activity is read as
 * "plan repair". The helper lives in the ui layer and shared cannot depend on it, so the rule is repeated here.
 */
function phaseNameMatches(stationName: string, stamp: string): boolean {
  return (
    stationName === stamp ||
    (stationName.length >= WORKFLOW_RUNS_LIMITS.maxPhaseNameLength && stamp.startsWith(stationName))
  );
}

function derivePhases(run: WorkflowRunState): SessionWorkflowPhaseSummary[] {
  const entered = new Set((run.phases ?? []).map((phase) => phase.name));
  const current = run.currentPhase;
  let names: string[];
  // The declaration table (phaseAlongside) aligns with declared phase names.
  // Fall back to entered phases plus current phase if declared names are not present.
  let alongside: readonly (readonly number[])[] | undefined;
  if (run.phaseNames !== undefined && run.phaseNames.length > 0) {
    names = run.phaseNames;
    alongside = run.phaseAlongside;
  } else {
    names = (run.phases ?? []).map((phase) => phase.name);
    if (current !== undefined && !entered.has(current)) names = [...names, current];
  }
  const live = isSessionWorkflowRunLive(run.status);
  // Identify active phases from running nodes. When the run is no longer active,
  // no phases should be marked running even if a node settlement event was delayed.
  const burning = live
    ? run.nodes.filter(isRunNodeRunning).flatMap((node) => node.phaseName ?? [])
    : [];
  const emitted = Math.min(names.length, WORKFLOW_RUNS_LIMITS.maxPhases);
  return names.slice(0, WORKFLOW_RUNS_LIMITS.maxPhases).map((name, index) => {
    const isCurrent = name === current;
    const wasEntered = entered.has(name) || isCurrent;
    // Nodes spawned in this phase are still running, so mark the phase active even if control flow moved ahead.
    const burningHere = burning.some((stamp) => phaseNameMatches(name, stamp));
    let status: SessionWorkflowPhaseStatus;
    if (live) {
      status = isCurrent || burningHere ? "running" : wasEntered ? "done" : "pending";
    } else if (run.status === "completed") {
      status = wasEntered ? "done" : "pending";
    } else if (run.status === "errored") {
      status = isCurrent ? "failed" : wasEntered ? "done" : "pending";
    } else {
      // stopped: control flow stops at the moment phase, it was not completed or failed — keep the lights empty.
      status = isCurrent ? "pending" : wasEntered ? "done" : "pending";
    }
    // After the discharge, the downmark space continues to become narrow: the reference to the discharged station is lost together, the remaining empty is not built.
    const beside = (alongside?.[index] ?? []).filter(
      (other) => Number.isInteger(other) && other >= 0 && other < emitted && other !== index,
    );
    return { name, status, ...(beside.length === 0 ? {} : { alongside: beside }) };
  });
}

function summarizeRun(
  run: WorkflowRunState,
  work: BackgroundWorkSummary | undefined,
): SessionWorkflowRunSummary {
  const name = work?.title.trim();
  return {
    runId: run.runId,
    ...(run.toolCallId === undefined ? {} : { toolCallId: run.toolCallId }),
    ...(name === undefined || name.length === 0 ? {} : { name }),
    status: run.status,
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    ...(run.resumable ? { resumable: true } : {}),
    ...(run.resumedFrom ? { resumedFrom: run.resumedFrom } : {}),
    ...(work === undefined ? {} : { startedAt: work.startedAt }),
    phases: derivePhases(run),
    ...(run.currentPhase === undefined ? {} : { currentPhase: run.currentPhase }),
    agentsWorking: run.actors.filter((actor) => actor.status === "running").length,
  };
}

/**
 * From the same snapshot of `workflowRuns` + `backgroundWorks` The workflow of the departure session is running a summary.
 * in running run (pending / running)by `runs[]` The Order (= Starting order) before; then it is finished, working on the background
 * `endedAt` Registered, No endedAt Time to `runs[]` The later the new (the later the new) the total number of 4.
 * Session One run No one → `undefined`(The entire absence, the old CLI Therefore nothing has changed).
 */
export function deriveSessionWorkflowActivity(input: {
  workflowRuns: WorkflowRunsState | undefined;
  backgroundWorks: readonly BackgroundWorkSummary[];
}): SessionWorkflowActivity | undefined {
  const runs = input.workflowRuns?.runs;
  if (runs === undefined || runs.length === 0) return undefined;
  const workByRunId = new Map<string, BackgroundWorkSummary>();
  for (const work of input.backgroundWorks) {
    if (work.kind === "workflow") workByRunId.set(work.workId, work);
  }
  const live: SessionWorkflowRunSummary[] = [];
  const settled: { summary: SessionWorkflowRunSummary; endedAt: number; index: number }[] = [];
  runs.forEach((run, index) => {
    const work = workByRunId.get(run.runId);
    const summary = summarizeRun(run, work);
    if (isSessionWorkflowRunLive(run.status)) live.push(summary);
    else settled.push({ summary, endedAt: work?.endedAt ?? 0, index });
  });
  settled.sort((a, b) => b.endedAt - a.endedAt || b.index - a.index);
  return {
    runs: [...live, ...settled.map((entry) => entry.summary)].slice(
      0,
      SESSION_WORKFLOW_ACTIVITY_MAX_RUNS,
    ),
  };
}
