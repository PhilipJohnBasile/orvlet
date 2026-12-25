import { AsyncLocalStorage } from "node:async_hooks";
import type { LanguageModelMiddleware } from "ai";
import type { ModelStreamCadence } from "@orvlet/contracts";

/** How many gaps between content deltas a request keeps (specs/request-timing.md). */
export const STREAM_CADENCE_MAX_INTERVALS = 512;

const CONTENT_DELTA_TYPES = new Set(["text-delta", "reasoning-delta", "tool-input-delta"]);

export interface StreamCadenceRecorder {
  /** Records one provider stream part that arrived `elapsedMs` after the attempt started. */
  observe(partType: unknown, elapsedMs: number): void;
  /** The cadence of the content deltas so far; undefined with fewer than two deltas. */
  summary(): ModelStreamCadence | undefined;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index]!;
}

/**
 * Measures the gaps between the provider's content deltas as they come off the stream (before any
 * retry buffering). Mean, maximum and standard deviation cover every gap (Welford); the kept gaps
 * (the first 512) give the percentiles and the heatmap.
 */
export function createStreamCadenceRecorder(): StreamCadenceRecorder {
  let deltaCount = 0;
  let lastAt: number | undefined;
  let firstAt: number | undefined;
  const intervals: number[] = [];
  let truncated = false;
  let gapCount = 0;
  let mean = 0;
  let m2 = 0;
  let max = 0;
  return {
    observe(partType, elapsedMs) {
      if (typeof partType !== "string" || !CONTENT_DELTA_TYPES.has(partType)) return;
      if (!Number.isFinite(elapsedMs)) return;
      deltaCount += 1;
      firstAt ??= elapsedMs;
      if (lastAt !== undefined) {
        const gap = Math.max(0, elapsedMs - lastAt);
        gapCount += 1;
        const delta = gap - mean;
        mean += delta / gapCount;
        m2 += delta * (gap - mean);
        max = Math.max(max, gap);
        if (intervals.length < STREAM_CADENCE_MAX_INTERVALS) intervals.push(round(gap));
        else truncated = true;
      }
      lastAt = elapsedMs;
    },
    summary() {
      if (gapCount === 0) return undefined;
      const sorted = [...intervals].sort((left, right) => left - right);
      return {
        deltaCount,
        firstDeltaMs: round(firstAt ?? 0),
        intervalsMs: [...intervals],
        truncated,
        meanMs: round(mean),
        p50Ms: round(percentile(sorted, 0.5)),
        p95Ms: round(percentile(sorted, 0.95)),
        maxMs: round(max),
        stddevMs: round(gapCount > 1 ? Math.sqrt(m2 / gapCount) : 0),
      };
    },
  };
}

interface CadenceScope {
  recorder: StreamCadenceRecorder;
  startedAt: number;
  /** The runner's id of this request (status events use it), for the request inspector. */
  requestId?: string;
  /** Set once the provider's raw stream is observed below the model's middleware. */
  raw: boolean;
}

const cadenceScope = new AsyncLocalStorage<CadenceScope>();

/**
 * One attempt's cadence measurement. `run` wraps the call that starts the provider stream so the
 * raw observer (below local tag parsing) can find this attempt; `observe` records parts the runner
 * reads only when no raw observer saw the stream (remote providers are not wrapped).
 */
export function createAttemptStreamCadence(startedAt: number, requestId?: string) {
  const scope: CadenceScope = {
    recorder: createStreamCadenceRecorder(),
    startedAt,
    raw: false,
    ...(requestId ? { requestId } : {}),
  };
  return {
    run<T>(start: () => T): T {
      return cadenceScope.run(scope, start);
    },
    observe(partType: unknown, elapsedMs: number): void {
      if (!scope.raw) scope.recorder.observe(partType, elapsedMs);
    },
    summary(): ModelStreamCadence | undefined {
      return scope.recorder.summary();
    },
  };
}

/**
 * Runs a model call (for example a non-streamed generation) with the runner's request id in scope,
 * so the request inspector can file the captured request under it (specs/status-bar.md).
 */
export function runWithModelAttemptRequestId<T>(requestId: string, start: () => T): T {
  return cadenceScope.run(
    { recorder: createStreamCadenceRecorder(), startedAt: Date.now(), raw: true, requestId },
    start,
  );
}

/** The runner's request id of the model call in progress, when there is one. */
export function currentModelAttemptRequestId(): string | undefined {
  return cadenceScope.getStore()?.requestId;
}

/**
 * Innermost middleware for models whose stream other middleware buffers (the local think-tag
 * parser holds up to 256 characters): records each raw content delta as the provider sent it.
 */
export function streamCadenceObserverMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    wrapStream: async ({ doStream }) => {
      const scope = cadenceScope.getStore();
      const result = await doStream();
      if (!scope) return result;
      scope.raw = true;
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              scope.recorder.observe((part as { type?: unknown }).type, Date.now() - scope.startedAt);
              controller.enqueue(part);
            },
          }),
        ),
      };
    },
  };
}
