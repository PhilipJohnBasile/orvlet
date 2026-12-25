/**
 * Moves the scheduler's internal types (Deferred / AskNode / Actor) out of scheduler.ts to stay within oxlint's max-lines limit (400).
 * The dependency the engine injects, SchedulerHost, is declared here; the public API is still exported from scheduler.ts
 * (SchedulerHost is re-exported there, and engine.ts is unchanged).
 *
 * The reason for a separate file is not just the line count: the free functions in scheduler-submit.ts also need AskNode / SchedulerHost,
 * so neither side needs a circular import of the other's module body.
 */

import type { ImportedActorState } from "./imported-cache.js";
import type {
  ActorId,
  ActorRef,
  AskSpec,
  AskStats,
  Caps,
  InstanceRef,
  PersonaSpec,
  RunEvent,
  SessionRef,
  ValidateFn,
  WorkflowDriver,
  WorkflowError,
} from "./types.js";

/** A promise settled externally. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The dependency side injected by the engine into the scheduler. */
export interface SchedulerHost {
  readonly runId: string;
  readonly caps: Caps;
  readonly driver: WorkflowDriver;
  readonly validate: ValidateFn;
  /** The next allocation sequence number (world-read/actor share one counter). */
  nextOrdinal(siteId: string): number;
  /**
   * Release one replay hit through the first-life settle order (replay-order.ts). Runs `release`
   * immediately outside a resume or for an instance the order does not know.
   */
  holdForReplay(instance: InstanceRef, release: () => void): void;
  /** The journal of events that landed (Boundary C). */
  record(event: RunEvent): void;
  isRunSettled(): boolean;
  /** The error used when the run settlement is rejected. */
  runError(): WorkflowError;
  /** run Class of failure. */
  failRun(error: WorkflowError): void;
  /**
   * Whether the import cache is closed (amend-resume). Closed by the engine itself
   * (driver-reported askMutating, or live world-run); read-only at this position — an ask turning live by itself
   * does **not** close it: nothing has changed.
   */
  importCacheClosed(): boolean;
  /** The running record from before live crashed (the engine recovers from the event on resume; not resumed when this is false). */
  wasLiveBeforeResume(instance: InstanceRef): boolean;
}

/** A live node (an ask node that actually needs to be executed). */
export interface AskNode {
  instance: InstanceRef;
  actor: Actor;
  actorSeq: number;
  instructions: string;
  hash: string;
  spec: AskSpec;
  deferred: Deferred<unknown>;
  repairsRemaining: number;
  nudgesRemaining: number;
  settled: boolean;
  dispatched: boolean;
  lastStats?: AskStats;
}

/** The operation whose actor is held by the scheduler. */
export interface Actor {
  ref: ActorRef;
  id: ActorId;
  persona: PersonaSpec;
  name?: string;
  /** The sequence number of the last ask node that must be acted upon as recorded in the journal — on replay, live nodes must wait until all accesses are released. */
  recordedCount: number;
  /** The actorSeq to be accessed next. */
  nextAdmitSeq: number;
  /** Release actions for recorded nodes that have arrived but not been accessed, with actorSeq pending (holding the rule). */
  pendingRecorded: Map<number, () => void>;
  /** Release actions for recorded nodes that have arrived but are waiting for live nodes to empty, in arrival order. */
  pendingLive: Array<() => void>;
  /** Live nodes sent for access (FIFO = access order). */
  liveQueue: AskNode[];
  /** is being implemented live The Node ( actor A series, up to one). */
  current?: AskNode;
  /** session creation, cache of promise (Every one actor and once). */
  sessionPromise?: Promise<SessionRef>;
  session?: SessionRef;
  /**
   * amend-resume The imported consumption system (the engine in createActor by name + persona Hear up after matching, see
   * imported-cache.ts of `matchImportedActor`). The absence is actor A whole new run.
   */
  imported?: ImportedActorState;
}
