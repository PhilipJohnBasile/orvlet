// ============================================================
// Driver-side adaptation and half-body: per-actor access + model state observation + failure causes
// ============================================================
// from workflow-driver.ts
// The document only covers "session and turn"; that is the story, and there are three things that don't touch turn—they only put the controller ports into the package.
// An actor of `ModelRequestAdmission`, a read-only actor runtime for the session-event stream, observing only run success of class/repeated screenshot
// (stall model failure causes (original) modelFailureReasonOf)
// The adapter strategy has moved (`inspectWorkflowModelFailure`): runner and driver read the same part.

import {
  SessionEventType,
  type ModelNetworkStatusEvent,
  type ModelRequestAdmission,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";
import type {
  AskLastTool,
  AskProgress,
  AskWaitInfo,
  InstanceRef,
  RunStallInfo,
} from "@orvlet/dynamic-workflow";
import { createActorToolActivity, type ActorToolCounts } from "./workflow-driver-tool-activity.js";
import {
  workflowConcurrencyKey,
  type WorkflowConcurrencyPort,
} from "./workflow-concurrency-governor.js";

/** The same discipline as with the governor: these two retries are not provider failures and are not worth logging. */
const NON_FAILURE_RETRY_REASONS: ReadonlySet<string> = new Set([
  "reasoning_signature_repair",
  "auth_refresh",
]);

interface ActorModelActivityHandlers {
  /** Pending request: the following model requests are waiting for the slot (`cause: "slot"`) or backing off (`cause: "backoff"`). */
  onWaiting(info: AskWaitInfo): void;
  /** Pending request: the model request is actually sent out (the first request, or after a period of waiting). */
  onExecuting(): void;
  /** This actor: a request for a model (turn or tool side) completed successfully—the signal that zeroes the run-level stall clock. */
  onRequestCompleted?(): void;
  /** Runner retry signature (repair signature / except update)—run-level stall clock signal. */
  onRetryScheduled?(reason: string): void;
  /**
   * In-flight request: the sub-agent is about to execute a tool that will rewrite the workspace (at least once per request); the instance is set to `live` by this module to analyze,
   * If it is not in flight, it is not reported to the amend-resume import cache.
   */
  onMutating?(instance: InstanceRef): void;
}

/**
 * An **observation** actor: it is the runtime of `ModelRequestAdmission` (access), the model state in the session event stream
 * (executing / waiting, and the tools in the same stream (first workspace write) → entering the cache,
 * adding this ask's tool count; see workflow-driver-tool-activity.ts). All three share the per-ask lifecycle, so
 * the driver has only one object, observes / resets / unsubscribes once; after the "Sleep"
 * `model_request_started` can also be recognized as a recovery.
 */
export interface ActorModelActivity {
  /** Access port given to the runtime deps; when the controller port is absent, it is undefined (not covered by the gate). */
  readonly admission: ModelRequestAdmission | undefined;
  /** Changed ask Time to zero: the last one ask of waiting / executing Not the number and the number of tools can be brought to the next ask. */
  reset(): void;
  /** this ask The number of tools that have been observed to date (Hey) AskStats). */
  toolCounts(): ActorToolCounts;
  /** this ask The last time I was running the tool (Hey) `node-progress` of lastTool). */
  lastTool(): AskLastTool | undefined;
  /**
   * Write "around again" when the turn is done, and give the ask's progress at this moment (`turn` starts from 1).
   * Counting here and not SessionState is the same as the tool count's per-ask lifecycle:
   * the same reset to zero, the same ask and inside it; a nudge's new round is the second turn.
   */
  noteTurnResolved(): AskProgress;
  /** Subscribe to runtime session events (model status + The minimum number; the minimum number; stub runtime no subscribeEvents time space operation. */
  observe(runtime: AgentRuntime, sessionId: SessionId): void;
  unsubscribe(): void;
}

/**
 * A request chain position. chain = "a logical request and its whole
 * re-examination.” (querySource, queryId, toolCallId) entered —
 * turn step There is queryId none toolCallId, Two parallel times WebSearch Each has its own toolCallId, Compressed / The title sidecar
 * Each has querySource — repeat the exchange requestId but the key
 * doesn’t change, so the chain to escape with its next attempt is the
 * same.
 */
type ChainPhase = "queued" | "executing" | "backoff";

interface Chain {
  phase: ChainPhase;
  /** The latest information ( queued / backoff); After the chain ends, if only the waiting remains, use the latest report waiting. */
  wait?: AskWaitInfo;
  waitSeq: number;
}

/**
 * Rules of reunification (replace a single position): driver for each
 * actor maintenance of the collection in the flight request chain —
 *   - `model_request_queued`(`tryAcquire` Untold in→ The Chain queued;
 *   - `model_request_admitted` / `model_request_started` → The Chain executing;
 *   - `model_retry_scheduled`(`reasoning_signature_repair` / `auth_refresh` Except for→ The Chain backoff;
 *   - `model_request_completed` / Not to try again `model_request_failed` → The chain ends (out of the collection).
 * Sub-agent position: any chain executing → executing; There is a chain waiting → waiting (Take the latest waiting information; gathered as empty →
 * Keep the previous position, not occurring events (the same ask During the internal tool execution, the tool itself does not line the time agent still shows executing).
 * One sub-agent can hold multiple tickets at the same time (parallel tool calls), so no more single-facet places can be used.
 *
 * This is one driver **within**the observation subscription, not transcript The live channel: v4 Networks are continuously waterproofed seq, therefore
 * transcript Broadcasting must go child runtime The construction period eventSink (run service Test nailed to this; hereread-only
 * Models of network status, missing seq 1 Not important to.
 */
export function createActorModelActivity(input: {
  port: WorkflowConcurrencyPort | undefined;
  runId: string;
  /** Currently flying ask Examples of calculation / cancelled after undefined); Only the reporting of the tool activity requires it. */
  live?: () => InstanceRef | undefined;
  handlers: ActorModelActivityHandlers;
}): ActorModelActivity {
  const chains = new Map<string, Chain>();
  let executing = false;
  /** The previous information provided; executing The same period of waiting contains the same waiting content only once. */
  let reportedWait: AskWaitInfo | undefined;
  /** this ask It has been analyzed turn Number of (`node-progress` of `turn`); Changed ask to zero. */
  let turnsResolved = 0;
  let waitSeq = 0;
  let unsubscribeEvents: (() => void) | undefined;
  const { handlers, live, port, runId } = input;
  // The second reader of the same session event stream: tool call. realizing separately into the document (decision and count are there), here only put it
  // Set up the same life cycle driver The side remains only one observed object.
  const toolActivity = createActorToolActivity({
    onMutating: () => {
      const instance = live?.();
      if (instance !== undefined) handlers.onMutating?.(instance);
    },
  });

  const anyExecuting = (): boolean => {
    for (const chain of chains.values()) if (chain.phase === "executing") return true;
    return false;
  };
  /**
   * After the meeting: Report once waiting (Every part is waiting for one).
   * A subagent is parallel 4 one WebSearch, Four chains in the same millisecond line, four chains queued Reporting the incident once
   * `waiting(slot)` — testing 80 the record is waiting 26 this is a
   * repetition of the same second. Sub-agent position has not changed,
   * The incident should not be repeated: the previous reported waiting information is absorbed by field at the same time; executing Wait to report again.
   */
  const reportWaiting = (info: AskWaitInfo): void => {
    if (anyExecuting()) return;
    executing = false;
    if (reportedWait !== undefined && sameWait(reportedWait, info)) return;
    reportedWait = info;
    handlers.onWaiting(info);
  };
  const reportExecuting = (): void => {
    reportedWait = undefined;
    if (executing) return;
    executing = true;
    handlers.onExecuting();
  };
  const setWaiting = (key: string, phase: "queued" | "backoff", wait: AskWaitInfo): void => {
    waitSeq += 1;
    chains.set(key, { phase, wait, waitSeq });
    reportWaiting(wait);
  };
  /** A chain ends: if no chain is running, but there is a chain waiting,
   * the sub-agent is only right now to really enter waiting — get the
   * latest information waiting. */
  const endChain = (key: string): void => {
    if (!chains.delete(key) || anyExecuting()) return;
    let latest: Chain | undefined;
    for (const chain of chains.values()) {
      if (chain.wait !== undefined && (latest === undefined || chain.waitSeq > latest.waitSeq))
        latest = chain;
    }
    if (latest?.wait !== undefined) reportWaiting(latest.wait);
  };

  // Access port is the narrow packaging of the controller port: fast route = tryAdmit, The line = admit (waiting(slot)
  // by runner of queued The incident is no longer published by itself). acquire Continue to try the road, compatibility doesn’t go tryAcquire The calling party.
  const admission: ModelRequestAdmission | undefined =
    port === undefined
      ? undefined
      : {
          tryAcquire: ({ model }) => port.tryAdmit(runId, workflowConcurrencyKey(model)),
          acquire: async ({ model, signal }) => {
            const key = workflowConcurrencyKey(model);
            return (
              port.tryAdmit(runId, key) ??
              (await port.admit(runId, key, signal ?? new AbortController().signal))
            );
          },
        };

  return {
    admission,
    reset: () => {
      chains.clear();
      executing = false;
      reportedWait = undefined;
      turnsResolved = 0;
      toolActivity.reset();
    },
    toolCounts: () => toolActivity.counts(),
    lastTool: () => toolActivity.lastTool(),
    noteTurnResolved: () => {
      turnsResolved++;
      const lastTool = toolActivity.lastTool();
      return {
        turn: turnsResolved,
        toolCalls: toolActivity.counts().toolCalls,
        ...(lastTool === undefined ? {} : { lastTool }),
      };
    },
    observe: (runtime, sessionId) => {
      toolActivity.observe(runtime, sessionId);
      if (typeof (runtime as Partial<AgentRuntime>).subscribeEvents !== "function") return;
      unsubscribeEvents = runtime.subscribeEvents({
        onSessionEvent: (event: SessionEvent) => {
          if (event.type !== SessionEventType.ModelNetworkStatus || event.sessionId !== sessionId)
            return;
          const status = event.payload as ModelNetworkStatusEvent;
          const key = chainKey(status);
          switch (status.type) {
            case "model_request_queued":
              setWaiting(key, "queued", { cause: "slot" });
              return;
            case "model_request_admitted":
            case "model_request_started":
              chains.set(key, { phase: "executing", waitSeq: chains.get(key)?.waitSeq ?? 0 });
              reportExecuting();
              return;
            case "model_retry_scheduled": {
              if (NON_FAILURE_RETRY_REASONS.has(status.reason)) return;
              handlers.onRetryScheduled?.(status.reason);
              setWaiting(key, "backoff", {
                cause: "backoff",
                reason: status.reason,
                attempt: status.nextAttempt,
                delayMs: status.delayMs,
                ...(status.retryAfterMs === undefined ? {} : { retryAfterMs: status.retryAfterMs }),
              });
              return;
            }
            case "model_request_completed":
              handlers.onRequestCompleted?.();
              endChain(key);
              return;
            case "model_request_failed":
              // retryable:true of failed follow one retry_scheduled — that
              // only changed its position.
              if (!status.retryable) endChain(key);
              return;
            default:
              return;
          }
        },
      });
    },
    unsubscribe: () => {
      toolActivity.unsubscribe();
      unsubscribeEvents?.();
      unsubscribeEvents = undefined;
    },
  };
}

function sameWait(a: AskWaitInfo, b: AskWaitInfo): boolean {
  return (
    a.cause === b.cause &&
    a.reason === b.reason &&
    a.attempt === b.attempt &&
    a.delayMs === b.delayMs &&
    a.retryAfterMs === b.retryAfterMs
  );
}

function chainKey(status: ModelNetworkStatusEvent): string {
  const parts = [status.querySource, status.queryId, status.toolCallId].map((part) =>
    part === undefined ? "" : String(part),
  );
  return parts.some((part) => part.length > 0) ? parts.join("|") : status.requestId;
}

// ————————————————————————————— Run stall clock—————————————————————————————

/** For a long time in a row, no successful model request is notified by the owner’s agent once. */
const WORKFLOW_STALL_NOTIFY_AFTER_MS = 20 * 60_000;

/** Clock and Timer (injectable, tested for false time). */
export interface WorkflowClock {
  now?: () => number;
  /** Returning the cancellation function. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

interface RunStallClockOptions extends WorkflowClock {
  /** Lack of province {@link WORKFLOW_STALL_NOTIFY_AFTER_MS}. */
  afterMs?: number;
  onStalled: (info: RunStallInfo) => void;
}

/**
 * a run Stable observation: All actor (turn Share a table with the tool side request.
 *   - `noteSuccess`: No one `model_request_completed` → to zero, withdraw alarm clock, clean reason The number, this section ends;
 *   - `noteRetryScheduled`: once `model_retry_scheduled` → counted reason; The alarm is not yet to be set up
 *     "The last time successful + afterMs";
 *   - Alarm: from the last time ≥ afterMs At least one re-examination has been done → `onStalled` Just once (every time) stall
 *     (a) until the next success is rebounded;
 *   - `noteCap`: the governor is out cap changes — notification is
 *     presented at this moment cap (the value of the last venture; not
 *     seen and absent).
 * purely observing, not making any decisions; run After the settlement `dispose` Remove the alarm.
 */
export interface RunStallClock {
  noteSuccess(): void;
  noteRetryScheduled(reason: string): void;
  noteCap(cap: number): void;
  dispose(): void;
}

export function createRunStallClock(options: RunStallClockOptions): RunStallClock {
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? defaultSchedule;
  const afterMs = options.afterMs ?? WORKFLOW_STALL_NOTIFY_AFTER_MS;
  let lastSuccessAt = now();
  let notified = false;
  let cancelTimer: (() => void) | undefined;
  let cap: number | undefined;
  const reasons = new Map<string, number>();
  let disposed = false;

  const dominantReason = (): string | undefined => {
    let best: string | undefined;
    let bestCount = 0;
    for (const [reason, count] of reasons) {
      if (count > bestCount) {
        best = reason;
        bestCount = count;
      }
    }
    return best;
  };
  const fire = (): void => {
    cancelTimer = undefined;
    if (disposed || notified) return;
    const sinceMs = now() - lastSuccessAt;
    if (sinceMs < afterMs) {
      // The clock moves / The injection clock is not single: wait once again on the remaining amount, rather than missing this section.
      cancelTimer = schedule(fire, afterMs - sinceMs);
      return;
    }
    if (reasons.size === 0) return;
    notified = true;
    const reason = dominantReason();
    options.onStalled({
      sinceMs,
      ...(reason === undefined ? {} : { reason }),
      ...(cap === undefined ? {} : { cap }),
    });
  };

  return {
    noteSuccess: () => {
      if (disposed) return;
      lastSuccessAt = now();
      notified = false;
      reasons.clear();
      cancelTimer?.();
      cancelTimer = undefined;
    },
    noteRetryScheduled: (reason) => {
      if (disposed || notified) return;
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      if (cancelTimer !== undefined) return;
      cancelTimer = schedule(fire, Math.max(0, afterMs - (now() - lastSuccessAt)));
    },
    noteCap: (next) => {
      cap = next;
    },
    dispose: () => {
      disposed = true;
      cancelTimer?.();
      cancelTimer = undefined;
    },
  };
}

const defaultSchedule = (callback: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(callback, delayMs);
  // Do not allow a stagnant timer to stop the process: run It should not have the right to vote when the process is to withdraw.
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  return () => clearTimeout(timer);
};
