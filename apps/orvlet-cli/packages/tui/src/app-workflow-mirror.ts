// ============================================================
// TUI-side mirror of workflowRuns
// ============================================================
// Single clock: state is maintained **only** by the shared reducer (@orvlet/shared's
// workflow-runs-reducer, same implementation as the v4 project); extra cold-start / one-shot supplement during recovery.
// No queries, no setInterval — the legacy workflow panel redrawing the full volume every second is a cautionary counterexample.
//
// The mirror has two more state keys than the protocol, both intentional:
//   1. `logTailByRunId`: log events are **not in** the workflowRuns schema; they only go into the journal event log),
//      but the details view shows the log tail, so the TUI keeps the last few (with bounds).
//   2. `seedByRunId`: display-only info **shown** from a cold `listDynamicWorkflowRuns` (label / updatedAt).
//      Runtime state (state, step count, usage, resumable) is **not** from the summary: cold start / `/resume` relies on journal events
//      replayed back to the same reducer via `replayWorkflowRuns` (cold-start runs in the mirror stay consistent with the pre-restart state; `resumable` state is, in the CLI
//      run-settled decided at load time — dynamic-workflow-run.port.ts already rules on this, as before.

import {
  reduceWorkflowRunsState,
  type WorkflowRunActor,
  type WorkflowRunUsage,
  type WorkflowRunProgressEnvelope,
  type WorkflowRunState,
  type WorkflowRunsState,
} from "@orvlet/shared/orvlet-protocol-v4";

/** Log tail limits: both the number of lines and the length of a single line are capped, preventing a chatty run from bloating the mirror without bound. */
const TUI_WORKFLOW_LOG_TAIL_LIMITS = {
  maxEntries: 10,
  maxEntryLength: 200,
} as const;

/**
 * Fields the TUI renders as **display-only** from the cold summary (all runtime state is replayed; see file header).
 *
 * `label` / `updatedAt` are optional additions (see the `/dwf` spec, frontier line "amendments on expiry"):
 * When the service has not yet defined them, the rendering side falls back to runId, never fabricating a label.
 */
export type TuiWorkflowRunSeed = {
  runId: string;
  label?: string;
  updatedAt?: number;
};

export type TuiWorkflowMirror = {
  /** Shared reducer Maintenance of authority. */
  state: WorkflowRunsState;
  logTailByRunId: Readonly<Record<string, readonly string[]>>;
  seedByRunId: Readonly<Record<string, TuiWorkflowRunSeed>>;
};

export const EMPTY_TUI_WORKFLOW_MIRROR: TuiWorkflowMirror = {
  state: { revision: 0, runs: [] },
  logTailByRunId: {},
  seedByRunId: {},
};

/**
 * Each dwf progress event → the new mirror.
 *
 * **Returns the same reference when nothing changed**, so React's setState skips re-rendering entirely:
 * The shared reducer's "null = no change" contract becomes "no repair" here and requires no additional equality check.
 */
export function applyWorkflowProgressToMirror(
  mirror: TuiWorkflowMirror,
  envelope: WorkflowRunProgressEnvelope,
): TuiWorkflowMirror {
  const state = reduceWorkflowRunsState(mirror.state, envelope);
  const logTailByRunId = appendWorkflowLogTail(mirror.logTailByRunId, envelope);
  if (state === null && logTailByRunId === mirror.logTailByRunId) return mirror;
  return {
    ...mirror,
    ...(state === null ? {} : { state }),
    logTailByRunId,
  };
}

/**
 * The Cold: Take `listDynamicWorkflowRuns` From the session level summary**Showing the name**and in the mirror.
 *
 * fill metadata only, **no** fake operating articles — it is cold (`replayWorkflowRuns` → shared reducer)
 * It is the first thing to do before the re-start; the summary is not the same thing label There is no one created here.
 */
export function seedWorkflowMirror(
  mirror: TuiWorkflowMirror,
  seeds: readonly TuiWorkflowRunSeed[],
): TuiWorkflowMirror {
  if (seeds.length === 0) return mirror;
  const seedByRunId = { ...mirror.seedByRunId };
  let changed = false;
  for (const seed of seeds) {
    if (!seed.runId) continue;
    const existing = seedByRunId[seed.runId];
    if (existing && sameSeed(existing, seed)) continue;
    seedByRunId[seed.runId] = seed;
    changed = true;
  }
  return changed ? { ...mirror, seedByRunId } : mirror;
}

/**
 * The progress of steps:**Finished / has been arranged**(settled / observed).
 *
 * The dynamic workflow has no static total, so the divider is the number of nodes that have been arranged and never fills the percentage of the whole process
 * GUI of `packages/ui/src/v4/workflowRunCardJoin.ts`(The same rule’s desktop side is the only implementation);
 * TUI must not import packages/ui (that is Electron renderer of React So here it is rewrite according to the same rules.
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

/** All the facts that card rendering needs — let the view be props the purity function (TUI tested according to functional calling components). */
export type TuiWorkflowCard = {
  runId: string;
  status: WorkflowRunState["status"];
  /** `stopped` The cause; reducer from run-settled Transportation of cargo. */
  stopReason?: WorkflowRunState["stopReason"];
  nodesSettled: number;
  nodesTotal: number;
  label?: string;
  resumable?: boolean;
  usage?: WorkflowRunUsage;
  actors: readonly WorkflowRunActor[];
  logTail: readonly string[];
  error?: string;
  resultPreview?: string;
  truncated?: boolean;
};

/**
 * Link from a tool card → workflow run, keyed by `toolCallId` (schema comment: "tool card → the link key on the detail page").
 * and the GUI `buildWorkflowRunByToolCallId` function have a single source — the mirror (live events and
 * cold replay through the same reducer), differing only in display names.
 */
export function buildTuiWorkflowCardIndex(
  mirror: TuiWorkflowMirror,
): ReadonlyMap<string, TuiWorkflowCard> {
  const byToolCallId = new Map<string, TuiWorkflowCard>();
  for (const run of mirror.state.runs) {
    // no toolCallId of run No connected cards, no tables.
    if (!run.toolCallId) continue;
    byToolCallId.set(run.toolCallId, cardFromRun(run, mirror));
  }
  return byToolCallId;
}

function cardFromRun(run: WorkflowRunState, mirror: TuiWorkflowMirror): TuiWorkflowCard {
  const { nodesSettled, nodesTotal } = workflowRunStepCounts(run);
  const seed = mirror.seedByRunId[run.runId];
  return {
    runId: run.runId,
    status: run.status,
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    nodesSettled,
    nodesTotal,
    // label Only the servers know; the project item does not bring it, and the fate of the supplement is used to supplement it.
    ...(seed?.label === undefined ? {} : { label: seed.label }),
    // resumable It is a state ( CLI in run-settled The decision on the load, reducer and transportation), TUI Not to be guided.
    ...(run.resumable === undefined ? {} : { resumable: run.resumable }),
    usage: run.usage,
    actors: run.actors,
    logTail: mirror.logTailByRunId[run.runId] ?? [],
    ...(run.error === undefined ? {} : { error: run.error }),
    ...(run.resultPreview === undefined ? {} : { resultPreview: run.resultPreview }),
    ...(run.truncated === undefined ? {} : { truncated: run.truncated }),
  };
}

function appendWorkflowLogTail(
  current: Readonly<Record<string, readonly string[]>>,
  envelope: WorkflowRunProgressEnvelope,
): Readonly<Record<string, readonly string[]>> {
  if (envelope.eventType !== "log" || !envelope.runId) return current;
  const message = logMessage(envelope.payload);
  if (message === undefined) return current;
  const previous = current[envelope.runId] ?? [];
  const appended = [...previous, message].slice(-TUI_WORKFLOW_LOG_TAIL_LIMITS.maxEntries);
  return { ...current, [envelope.runId]: appended };
}

function logMessage(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  const raw = payload.message;
  if (typeof raw !== "string") return undefined;
  const collapsed = raw.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.slice(0, TUI_WORKFLOW_LOG_TAIL_LIMITS.maxEntryLength);
}

function sameSeed(left: TuiWorkflowRunSeed, right: TuiWorkflowRunSeed): boolean {
  return left.label === right.label && left.updatedAt === right.updatedAt;
}
