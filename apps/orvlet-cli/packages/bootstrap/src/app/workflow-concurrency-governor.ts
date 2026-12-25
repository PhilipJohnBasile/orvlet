// ============================================================
// Workflow Process Controller (process level) provider key bucket; **each model requests access to it**.
// ============================================================
// The owner agent runs within the CLI process.
// Sharing one provider controller, so the controller is **process-level**: one bucket per `${providerId}/${modelId}`,
// A clean AIMD state machine per bucket (`ConcurrencyController`, @orvlet/dynamic-workflow) + one per run and turn
// Access to the team.
//
// The gate is **per attempt on a model request**: the runner `acquire`s before every attempt and `release`s when the attempt ends,
// Backoff sleep does not hold the bucket during that period. The ticket is the state of the attempt: the runner takes the try
// `ModelNetworkStatus` events are submitted to the same ticket; the Governor reads the results from the ticket. This program
// **Do not** use adapter-level `addStatusSink` again—the same event cannot be passed to the ticket and then consumed again by the adapter sink.
//
// This is the controller's **only** interface with the clock/timer: the controller only receives `now`; the cold end wakes those waiting
// So I need one setTimeout (can be injected, unref).

import type {
  ModelNetworkStatusEvent,
  ModelRequestAdmission,
  ModelRequestAdmissionTicket,
  ModelRequestTarget,
} from "@orvlet/contracts";
import {
  ConcurrencyController,
  type ConcurrencyChange,
  type ConcurrencyControllerSnapshot,
  type ConcurrencyThrottleReason,
} from "@orvlet/dynamic-workflow";
import { resolveWorkflowConcurrencyCeiling } from "./workflow-concurrency-ceiling.js";

/** provider key: The most specific quota key. */
export function workflowConcurrencyKey(model: ModelRequestTarget): string {
  return `${String(model.providerId)}/${String(model.modelId)}`;
}

/**
 * driver See the narrow port (not the entire controller).
 *
 * - `tryAdmit`: synchronize the fast route — the door opened **and no
 *   one is in line** only to give ticket; otherwise undefined, calling again
 *   `admit` queues requests when concurrency slots are saturated to ensure fair scheduling.
 *   The road is over other things run of the team.
 * - `admit`: The group ( run to turn until `inFlight < cap` and not Retry-After the cooling;`signal` being abort that is
 *   The team and reject (reject The reason is `signal.reason`).
 * - `subscribe`: this run Anything touched key on cap Change, only to get out**at this moment key There is a flight or line request**of
 *   run.
 */
export interface WorkflowConcurrencyPort {
  tryAdmit(runId: string, key: string): ModelRequestAdmissionTicket | undefined;
  admit(runId: string, key: string, signal: AbortSignal): Promise<ModelRequestAdmissionTicket>;
  subscribe(runId: string, listener: (change: ConcurrencyChange) => void): () => void;
}

interface WorkflowConcurrencyGovernor extends WorkflowConcurrencyPort {
  /**
   * The master agent admission: acquire release immediately — not to see,
   * not to cool — but **counted inFlight**
   * The sign (the request) provider The same is seen by the Lord turn Never to be workflow traffic is blocked.
   */
  observer(): ModelRequestAdmission;
  /** Control read-only snapshot; no such key When the bar is undefined. */
  snapshot(key: string): ConcurrencyControllerSnapshot | undefined;
}

interface WorkflowConcurrencyGovernorOptions {
  /** The roof: the initial value of the bar when created with the upper bound; the process is counted once when the process starts. */
  ceiling: number;
  /** The clock is injected. */
  now?: () => number;
  /** Timer (injectable): cooling ends awakening the waiting. return the cancellation function. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

/** Retry reasons that signal provider throttling and lower the controller's cap. */
const THROTTLE_REASONS: ReadonlySet<string> = new Set<ConcurrencyThrottleReason>([
  "rate_limited",
  "provider_overloaded",
]);
/** Not provider failed retry reasons: not reduced cap, not clear streak
 * — just try to end. */
const NON_FAILURE_RETRY_REASONS: ReadonlySet<string> = new Set([
  "reasoning_signature_repair",
  "auth_refresh",
]);

interface Waiter {
  runId: string;
  resolve: (ticket: ModelRequestAdmissionTicket) => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
}

interface Bucket {
  readonly key: string;
  readonly controller: ConcurrencyController;
  /** each of run The number of requests on the flight (accessed untold) (founded on the basis: there are requests on flight or line run Only received cap The change). */
  readonly inFlightByRun: Map<string, number>;
  /** Waiting for run The group ( run The round, big fan-out I can’t be hungry after a little run). */
  readonly queues: Map<string, Waiter[]>;
  /** Touring: Last Released run, The next time I start looking for it. */
  lastGrantedRun?: string;
  cancelCooldownWake?: () => void;
}

/** Observer run identity: not tracked as an active run in concurrency governor. */
const OBSERVER_RUN_ID = "\0observer";

const defaultSchedule = (callback: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(callback, delayMs);
  // Do not allow a cooling timer to stop the process: run It should not have the right to vote when the process is to withdraw.
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  return () => clearTimeout(timer);
};

function createWorkflowConcurrencyGovernor(
  options: WorkflowConcurrencyGovernorOptions,
): WorkflowConcurrencyGovernor {
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? defaultSchedule;
  const buckets = new Map<string, Bucket>();
  /** run Class subscription (not to be key): When it comes out on the bar engaged Collect the filter. */
  const listeners = new Map<string, Set<(change: ConcurrencyChange) => void>>();

  const bucketFor = (key: string): Bucket => {
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      // Inertic construction bar, initial value = The roof, after that run Go and don’t put it back (only free) 5 The minute meeting).
      bucket = {
        key,
        controller: new ConcurrencyController(key, options.ceiling),
        inFlightByRun: new Map(),
        queues: new Map(),
      };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  const waiterCount = (bucket: Bucket): number => {
    let total = 0;
    for (const queue of bucket.queues.values()) total += queue.length;
    return total;
  };

  /** It’s just in this moment key There is a flight or line request run. */
  const fanOut = (bucket: Bucket, changes: ConcurrencyChange[]): void => {
    if (changes.length === 0) return;
    for (const [runId, set] of listeners) {
      const engaged =
        (bucket.inFlightByRun.get(runId) ?? 0) > 0 || (bucket.queues.get(runId)?.length ?? 0) > 0;
      if (!engaged) continue;
      for (const change of changes) {
        for (const listener of set) listener(change);
      }
    }
  };

  const bumpInFlight = (bucket: Bucket, runId: string, delta: number): void => {
    const next = (bucket.inFlightByRun.get(runId) ?? 0) + delta;
    if (next <= 0) bucket.inFlightByRun.delete(runId);
    else bucket.inFlightByRun.set(runId, next);
  };

  /**
   * Once accessed attempt ticket: The event map is consistent. Either end map is settled (idempotent);`release()`
   * Not seen the end of the event `ended` processing after publish /
   * release all inertia — runner on very few routes
   * (The attempt after the end of the incident) may still be submitted.
   */
  const mintTicket = (
    bucket: Bucket,
    runId: string,
    epoch: number,
  ): ModelRequestAdmissionTicket => {
    let settled = false;
    const settle = (signal: (at: number) => ConcurrencyChange[]): void => {
      if (settled) return;
      settled = true;
      const changes = signal(now());
      // First out and then down in the flight: the request to produce this
      // change is just the run it is still counted at this moment engaged —
      // otherwise one run the only
      // Half the drop in the flight request, will be leaked to it itself because of “no longer flying”.
      fanOut(bucket, changes);
      bumpInFlight(bucket, runId, -1);
      // The settlement releases a number (or changes) cap), The rowers may be released.
      drain(bucket);
    };
    return {
      publish(event: ModelNetworkStatusEvent) {
        if (settled) return;
        switch (event.type) {
          case "model_request_started":
            // Access is counted inFlight, There is no new information here.
            return;
          case "model_request_completed":
            settle((at) => bucket.controller.succeeded(at, epoch));
            return;
          case "model_retry_scheduled": {
            const reason: string = event.reason;
            if (NON_FAILURE_RETRY_REASONS.has(reason)) {
              settle((at) => bucket.controller.ended(at));
              return;
            }
            if (THROTTLE_REASONS.has(reason)) {
              settle((at) =>
                bucket.controller.throttled(
                  at,
                  epoch,
                  reason as ConcurrencyThrottleReason,
                  event.retryAfterMs,
                ),
              );
              return;
            }
            settle((at) => bucket.controller.failedTransient(at));
            return;
          }
          case "model_request_failed":
            // retryable:true of failed follow one retry_scheduled — that is
            // the signal.
            if (event.retryable) return;
            // Non-retry limit stream:
            // The master dialogue / the tool collides 3008 this sort of
            // classification is terminated 429, it is a letterally-signal
            // signal —
            // Only when the “chain ends” will be cap It is never because it has fallen. the quota code goes this: more than a half, run Stop immediately, no harm.
            if (event.reason === "rate_limited") {
              settle((at) =>
                bucket.controller.throttled(at, epoch, "rate_limited", event.retryAfterMs),
              );
              return;
            }
            settle((at) => bucket.controller.ended(at));
            return;
          default:
            return;
        }
      },
      release() {
        settle((at) => bucket.controller.ended(at));
      },
    };
  };

  /** Give a request:`observe` Before (access is also a “signal”), again `admitted` Take it epoch. */
  const grant = (bucket: Bucket, runId: string): ModelRequestAdmissionTicket => {
    fanOut(bucket, bucket.controller.observe(now()));
    const epoch = bucket.controller.admitted(now());
    bumpInFlight(bucket, runId, 1);
    bucket.lastGrantedRun = runId;
    return mintTicket(bucket, runId, epoch);
  };

  /** Choose the next one waiting run. */
  const nextRunWithWaiters = (bucket: Bucket): string | undefined => {
    const runs = [...bucket.queues.keys()].filter(
      (runId) => (bucket.queues.get(runId)?.length ?? 0) > 0,
    );
    if (runs.length === 0) return undefined;
    const last = bucket.lastGrantedRun;
    const lastIndex = last === undefined ? -1 : runs.indexOf(last);
    return runs[(lastIndex + 1) % runs.length];
  };

  const armCooldownWake = (bucket: Bucket): void => {
    bucket.cancelCooldownWake?.();
    bucket.cancelCooldownWake = undefined;
    if (waiterCount(bucket) === 0) return;
    const until = bucket.controller.snapshot().cooldownUntil;
    if (until === undefined) return;
    const delay = Math.max(0, until - now());
    bucket.cancelCooldownWake = schedule(() => {
      bucket.cancelCooldownWake = undefined;
      drain(bucket);
    }, delay);
  };

  /** Leave as many people as possible to wait inFlight < cap And not cooling waiters, Cold the alarm when necessary. */
  const drain = (bucket: Bucket): void => {
    fanOut(bucket, bucket.controller.observe(now()));
    for (;;) {
      fanOut(bucket, bucket.controller.waiters(now(), waiterCount(bucket)));
      if (!bucket.controller.canAdmit(now())) break;
      const runId = nextRunWithWaiters(bucket);
      if (runId === undefined) break;
      const queue = bucket.queues.get(runId)!;
      const waiter = queue.shift()!;
      if (queue.length === 0) bucket.queues.delete(runId);
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(grant(bucket, runId));
    }
    fanOut(bucket, bucket.controller.waiters(now(), waiterCount(bucket)));
    armCooldownWake(bucket);
  };

  const tryAdmit: WorkflowConcurrencyPort["tryAdmit"] = (runId, key) => {
    const bucket = bucketFor(key);
    fanOut(bucket, bucket.controller.observe(now()));
    if (waiterCount(bucket) > 0 || !bucket.controller.canAdmit(now())) return undefined;
    return grant(bucket, runId);
  };

  const admit: WorkflowConcurrencyPort["admit"] = (runId, key, signal) => {
    const bucket = bucketFor(key);
    if (signal.aborted) return Promise.reject(abortedError(signal));
    return new Promise<ModelRequestAdmissionTicket>((resolve, reject) => {
      const waiter: Waiter = { runId, resolve, reject, signal, onAbort: () => {} };
      waiter.onAbort = () => {
        const queue = bucket.queues.get(runId);
        if (queue !== undefined) {
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          if (queue.length === 0) bucket.queues.delete(runId);
        }
        reject(abortedError(signal));
        fanOut(bucket, bucket.controller.waiters(now(), waiterCount(bucket)));
        armCooldownWake(bucket);
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      const queue = bucket.queues.get(runId) ?? [];
      queue.push(waiter);
      bucket.queues.set(runId, queue);
      drain(bucket);
    });
  };

  const subscribe: WorkflowConcurrencyPort["subscribe"] = (runId, listener) => {
    const set = listeners.get(runId) ?? new Set();
    set.add(listener);
    listeners.set(runId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) listeners.delete(runId);
    };
  };

  // Not to be rooted, not to be cooled; observe in grant The road is fast, so runner I will never be the boss
  // The request is sent queued / admitted.
  const observerAdmission: ModelRequestAdmission = {
    tryAcquire: ({ model }) => grant(bucketFor(workflowConcurrencyKey(model)), OBSERVER_RUN_ID),
    acquire: ({ model }) =>
      Promise.resolve(grant(bucketFor(workflowConcurrencyKey(model)), OBSERVER_RUN_ID)),
  };

  return {
    tryAdmit,
    admit,
    subscribe,
    observer: () => observerAdmission,
    snapshot(key) {
      return buckets.get(key)?.controller.snapshot();
    },
  };
}

function abortedError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error("workflow request admission aborted");
}

let processGovernor: WorkflowConcurrencyGovernor | undefined;

/**
 * Process level single example: the roof is counted once at the first collection; after that each app (The Lord of Meeting runtime Hanging it
 * observer, run service Take the same port driver.
 */
export function getWorkflowConcurrencyGovernor(): WorkflowConcurrencyGovernor {
  processGovernor ??= createWorkflowConcurrencyGovernor({
    ceiling: resolveWorkflowConcurrencyCeiling(),
  });
  return processGovernor;
}
