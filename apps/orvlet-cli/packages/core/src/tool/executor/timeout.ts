import {
  CoreErrorType,
  SessionEventType,
  createCoreError,
  type SessionEvent,
} from "@orvlet/contracts";
import type { ToolExecutionContext, ToolEntry, ToolExecutionModelContext } from "../types.js";
import { isRecord } from "./utils.js";

/**
 * Deadline for suspendable tools.
 *
 * When the model in the tool requests a suspension, counting pauses at the process-level access gate; the ticket is re-issued while the remaining time is long
 * "provider 'Let's go', not 'the chief of our own team'": otherwise the door caps WebSearch / WebFetch by one when pressure is lower
 * forced 60 s — the more so for deep-research in example 7 (the next such cancel).
 * Multiple requests and access combinations (calculator); avoid sleep, not stopping (it is provider and slow; `timeoutMs` exists only to accumulate
 * long time, uncounted time.
 */
export class ToolDeadline {
  private remainingMs: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private armedAt = 0;
  private pausedAt = 0;
  private pauseDepth = 0;
  private queuedTotalMs = 0;
  private onExpire: (() => void) | undefined;

  constructor(readonly timeoutMs: number | undefined) {
    this.remainingMs = timeoutMs;
  }

  start(onExpire: () => void): void {
    this.onExpire = onExpire;
    this.arm();
  }

  pause(): void {
    this.pauseDepth += 1;
    if (this.pauseDepth !== 1) return;
    this.pausedAt = Date.now();
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remainingMs = Math.max(0, (this.remainingMs ?? 0) - (this.pausedAt - this.armedAt));
  }

  resume(): void {
    if (this.pauseDepth === 0) return;
    this.pauseDepth -= 1;
    if (this.pauseDepth !== 0) return;
    this.queuedTotalMs += Date.now() - this.pausedAt;
    this.arm();
  }

  clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.onExpire = undefined;
  }

  /** The accumulated queue wait time (including this segment, which is still suspended); the timeout error context makes it easy to distinguish "little" from "like". */
  get queuedMs(): number {
    return this.queuedTotalMs + (this.pauseDepth > 0 ? Date.now() - this.pausedAt : 0);
  }

  private arm(): void {
    if (this.onExpire === undefined || this.remainingMs === undefined || this.pauseDepth > 0)
      return;
    this.armedAt = Date.now();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.onExpire?.();
    }, this.remainingMs);
  }
}

/**
 * Reads the two ends of the admission wait from this tool call's own model state events: `queued` for suspend, `admitted` for continue.
 * Only events with this `toolCallId` are taken into account — the same emitEvent also carries the state of other tool calls.
 */
export function observeToolAdmissionClock(
  event: SessionEvent,
  toolCallId: string,
  deadline: ToolDeadline,
): void {
  if (event.type !== SessionEventType.ModelNetworkStatus) return;
  const payload = event.payload as { type?: unknown; toolCallId?: unknown } | undefined;
  if (payload?.toolCallId !== toolCallId) return;
  if (payload.type === "model_request_queued") deadline.pause();
  else if (payload.type === "model_request_admitted") deadline.resume();
}

export async function executeWithTimeout<TInput, TOutput>(
  handler: (input: TInput, context: ToolExecutionContext) => Promise<TOutput>,
  input: TInput,
  context: ToolExecutionContext,
  deadline: ToolDeadline,
  abortController: AbortController,
  entry: ToolEntry,
): Promise<TOutput> {
  return new Promise((resolve, reject) => {
    if (context.abortSignal.aborted) {
      reject(
        createCoreError(
          CoreErrorType.ToolCancelled,
          entry.cancellation?.userVisibleMessage ?? "Tool execution cancelled",
        ),
      );
      return;
    }

    let settled = false;
    let timedOut = false;
    let unsettledHint = "";
    const cleanup = () => {
      deadline.clear();
      context.abortSignal.removeEventListener("abort", abortHandler);
    };
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const resolveOnce = (result: TOutput) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    // Tools without a timeout reuse the parent class's abort instead of this watch; the watch is still created (it is a no-op when `deadline.start` has no `timeoutMs`).
    const timeoutMs = deadline.timeoutMs;
    deadline.start(() => {
      timedOut = true;
      const error = createCoreError(
        CoreErrorType.ToolTimeout,
        `Tool execution timed out after ${timeoutMs}ms${unsettledHint}`,
        {
          context: {
            cancellation: entry.cancellation?.cleanup ?? "none",
            queuedMs: deadline.queuedMs,
            timeoutMs,
            toolName: entry.metadata.name,
          },
          recoverable: true,
        },
      );
      abortController.abort(error);
      rejectOnce(error);
    });

    const abortHandler = () => {
      if (timedOut) return;
      rejectOnce(
        createCoreError(
          CoreErrorType.ToolCancelled,
          (entry.cancellation?.userVisibleMessage ?? "Tool execution cancelled") + unsettledHint,
          {
            context: {
              cancellation: entry.cancellation?.cleanup ?? "none",
              toolName: entry.metadata.name,
            },
            recoverable: true,
          },
        ),
      );
    };

    context.abortSignal.addEventListener("abort", abortHandler);

    handler(input, {
      ...context,
      setUnsettledHint: (hint) => { unsettledHint = `\n${hint}`; },
    })
      .then((result) => {
        resolveOnce(result);
      })
      .catch((error) => {
        rejectOnce(error);
      });
  });
}

export function resolveTimeoutMs(
  entry: ToolEntry,
  input: unknown,
  defaultTimeoutMs: number,
  context?: ToolExecutionModelContext,
): number | undefined {
  const policy = entry.timeout;
  if (policy?.kind === "none") {
    return undefined;
  }

  const defaultMs = policy?.defaultMs ?? entry.metadata.timeoutMs ?? defaultTimeoutMs;
  const entryResolvedMs = entry.resolveTimeoutBudgetMs?.(input, context);
  const requestedMs =
    entryResolvedMs ??
    (policy?.allowCallOverride && isRecord(input) && typeof input.timeout_ms === "number"
      ? input.timeout_ms
      : policy?.allowCallOverride && isRecord(input) && typeof input.timeout === "number"
        ? input.timeout
        : defaultMs);
  const cappedMs = policy?.maxMs === undefined ? requestedMs : Math.min(requestedMs, policy.maxMs);
  const cleanupGraceMs = Math.max(0, Math.trunc(policy?.cleanupGraceMs ?? 0));
  return Math.max(1, Math.trunc(cappedMs)) + cleanupGraceMs;
}

export function linkAbortSignal(
  parentSignal: AbortSignal | undefined,
  childController: AbortController,
): () => void {
  if (!parentSignal) {
    return () => {};
  }

  const abortChild = () => {
    if (!childController.signal.aborted) {
      childController.abort(parentSignal.reason);
    }
  };

  if (parentSignal.aborted) {
    abortChild();
    return () => {};
  }

  parentSignal.addEventListener("abort", abortChild);
  return () => {
    parentSignal.removeEventListener("abort", abortChild);
  };
}
