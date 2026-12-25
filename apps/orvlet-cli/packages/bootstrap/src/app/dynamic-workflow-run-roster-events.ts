// ============================================================
// The case is close to **the event index**: one pass over the clean journal events yields everything "how long ago"
// ============================================================
// Stage table, sub-agent list, health -- 3 groups
// It takes only one source -- `StoredEvent.timeCreated`, the moment the event lands in the journal. node
// (`NodeRecord`) has no timeline, so the question here is not when it started, but "when did it last move?"
// It can only be taken from the event.
//
// This module is the scan, and only the scan: pure functions, no I/O, not aware of the port type. Three consumers
// (-roster-phases / -roster-subagents / -roster) share the output once getRunDetail
// read-only — this read is run-length expensive: the longer the run, the more expensive it is, and it doubles.

import type { StoredEvent } from "@orvlet/dynamic-workflow";

/**
 * "Is it still moving?" **Which** event type: the script itself advanced, or some request advanced.
 *
 * `phase-entered` and `log` are included, because they are **script** proof of motion: if the script's request events do not occur between two runs,
 * excluding them would misreport that time as stagnation.
 *
 * `node-waiting` intentionally **does not** count: by definition, waiting is itself waiting, not progress, so
 * `stalledSince` will never be set — and that is exactly the most typical form of stagnation. `concurrency-changed` and
 * `run-stalled` are different: they are **about not moving**, not movement.
 */
const PROGRESS_EVENT_TYPES: ReadonlySet<string> = new Set([
  "node-queued",
  "node-dispatched",
  "node-executing",
  "node-settled",
  "node-progress",
  "phase-entered",
  "log",
  "report",
  "artifact-published",
  "usage-updated",
]);

/**
 * Node **lifecycle** events (state transitions). `node-progress` is not one — a round of analysis is not a lifecycle
 * transition, and the reducer discipline is the same; the sub-agent `waiting` decision therefore will not be interrupted by progress events.
 */
const NODE_LIFECYCLE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "node-queued",
  "node-dispatched",
  "node-executing",
  "node-waiting",
  "node-repairing",
  "node-nudged",
  "node-settled",
]);

/** Example key: `siteId@ordinal`, same form as the engine's `refToString`. */
export function instanceKey(siteId: string, ordinal: number): string {
  return `${siteId}@${ordinal}`;
}

/** current ask What is waiting for (the last one) `node-waiting` The observation + Go to the moment of waiting.) */
export interface RosterWaitTrace {
  cause: "slot" | "backoff" | "memory";
  reason?: string;
  retryAfterMs?: number;
  since?: number;
}

/** A nod instance leaves a trace on the event track. */
export interface RosterNodeTrace {
  /** The last time in the world `node-dispatched` the moment (`node-queued` It will be cleared: the rearrangement is a new life). */
  dispatchedAt?: number;
  /** The last life cycle incident type; The child agent `waiting` The judgment is to see whether it is `node-waiting`. */
  lastLifecycleType?: string;
  /** Only at this moment waiting The time is present (any other life cycle event will eliminate it). */
  wait?: RosterWaitTrace;
  /** The last one**with lastTool** of `node-progress` The moment. */
  lastToolAt?: number;
  /** This instance is the last moment of progressive class events. */
  lastActivityAt?: number;
}

/** one stage**Last time**The moment of entering and leaving. */
export interface RosterPhaseTrace {
  enteredAt?: number;
  exitedAt?: number;
}

/** One nod settlement (in the event order), the health side failure and cache life are all counted from this series. */
export interface RosterSettlement {
  key: string;
  outcome: string;
  cached: boolean;
}

/** All of the products scanned. */
export interface RosterEventIndex {
  nodes: ReadonlyMap<string, RosterNodeTrace>;
  phases: ReadonlyMap<string, RosterPhaseTrace>;
  settlements: readonly RosterSettlement[];
  /** All of run The last moment of progressive events. */
  lastProgressAt?: number;
  /** The last one `run-stalled` The moment, and after that there is no progressive event; otherwise there is no absence. */
  stalledSince?: number;
  /** The last one `concurrency-changed` The reason and time (the number above the limit) reducer The side is given). */
  concurrencyReason?: string;
  concurrencySince?: number;
}

/**
 * Repeat the incident and get the whole moment of the situation.
 *
 * `now` is the reading timestamp used as an upper bound: journal entries might be inspected on a machine with clock skew.
 * If journal timestamps are absent, falling back without `now` bounds could erroneously mark historical entries as recent.
 */
export function indexRosterEvents(events: readonly StoredEvent[], now: number): RosterEventIndex {
  const nodes = new Map<string, RosterNodeTrace>();
  const phases = new Map<string, RosterPhaseTrace>();
  const settlements: RosterSettlement[] = [];
  let lastProgressAt: number | undefined;
  let stalledAt: number | undefined;
  let stalledPending = false;
  let concurrencyReason: string | undefined;
  let concurrencySince: number | undefined;
  let lastPhaseName: string | undefined;

  for (const stored of events) {
    const { event } = stored;
    const at = timeOf(stored, now);

    if (PROGRESS_EVENT_TYPES.has(event.type)) {
      lastProgressAt = laterOf(lastProgressAt, at);
      // As long as there is any progress, the stagnation is over — even if this progress has no time to stick:
      // State transitions and timestamps are distinct; phase advances do not depend on the wall clock.
      stalledPending = false;
    }

    if (event.type === "run-stalled") {
      stalledAt = at;
      stalledPending = true;
      continue;
    }
    if (event.type === "concurrency-changed") {
      concurrencyReason = event.reason;
      concurrencySince = at;
      continue;
    }
    if (event.type === "phase-entered") {
      lastPhaseName = trackPhase(phases, event.name, lastPhaseName, at);
      continue;
    }
    // Run-level usage (it may name the ask that spent the tokens; the roster does not track that).
    if (event.type === "usage-updated") continue;
    if (!("instance" in event)) continue;

    const key = instanceKey(event.instance.siteId, event.instance.ordinal);
    const trace = nodes.get(key) ?? {};
    if (PROGRESS_EVENT_TYPES.has(event.type)) {
      trace.lastActivityAt = laterOf(trace.lastActivityAt, at);
    }
    if (NODE_LIFECYCLE_EVENT_TYPES.has(event.type)) {
      trackLifecycle(trace, event.type, at);
    }
    if (event.type === "node-waiting") {
      // Waiting to keep**Entering that moment**: Escalation will take several steps node-waiting, The reader asks
      // Measures duration rather than when the last observation occurred, taking the latest sample.
      const since = trace.wait?.since ?? at;
      trace.wait = {
        cause: event.cause,
        ...(event.reason === undefined ? {} : { reason: event.reason }),
        ...(event.retryAfterMs === undefined ? {} : { retryAfterMs: event.retryAfterMs }),
        ...(since === undefined ? {} : { since }),
      };
    }
    if (event.type === "node-progress" && event.lastTool !== undefined && at !== undefined) {
      trace.lastToolAt = at;
    }
    if (event.type === "node-settled") {
      settlements.push({ key, outcome: event.outcome, cached: event.cached === true });
    }
    nodes.set(key, trace);
  }

  return {
    nodes,
    phases,
    settlements,
    ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
    ...(stalledPending && stalledAt !== undefined ? { stalledSince: stalledAt } : {}),
    ...(concurrencyReason === undefined ? {} : { concurrencyReason }),
    ...(concurrencySince === undefined ? {} : { concurrencySince }),
  };
}

/**
 * Note once `phase-entered`: It opened itself and ended one**the unnamed**The stage.
 * Re-entering a phase with the same name updates the entrance timestamp rather than creating a duplicate entry, returning the latest entered phase name.
 */
function trackPhase(
  phases: Map<string, RosterPhaseTrace>,
  name: string,
  lastPhaseName: string | undefined,
  at: number | undefined,
): string {
  if (lastPhaseName !== undefined && lastPhaseName !== name && at !== undefined) {
    const previous = phases.get(lastPhaseName);
    if (previous !== undefined) previous.exitedAt = at;
  }
  // Use the latest entry rather than the first: for loops through a phase, we want to know how long the current iteration has been running.
  // Return to the time of the last round — it is now open again.
  phases.set(name, at === undefined ? {} : { enteredAt: at });
  return name;
}

/** Record a life cycle event: re-arranging cleansing the past life’s departure moment, any waiting The incident was deleted waiting. */
function trackLifecycle(trace: RosterNodeTrace, type: string, at: number | undefined): void {
  trace.lastLifecycleType = type;
  if (type !== "node-waiting") trace.wait = undefined;
  if (type === "node-queued") trace.dispatchedAt = undefined;
  if (type === "node-dispatched" && at !== undefined) trace.dispatchedAt = at;
}

/**
 * Absent, infinite, or non-positive values are treated as missing timestamps; 0 represents 1970.
 * It may only be a waste somewhere, not a real moment.
 */
function timeOf(stored: StoredEvent, now: number): number | undefined {
  const time = stored.timeCreated;
  if (typeof time !== "number" || !Number.isFinite(time) || time <= 0) return undefined;
  return Math.min(time, now);
}

/** The one that was later in the absence of two. */
export function laterOf(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
}
