/**
 * 120 Hz ProMotion requestAnimationFrame stream delta coalescer and WebKit host capability
 * helpers for OrvletMac WKWebView and Electron renderers (specs/macos-native-swiftui-wkwebview-shell.md MAC-24).
 */

export interface FrameScheduler {
  readonly requestFrame: (callback: () => void) => number;
  readonly cancelFrame: (handle: number) => void;
}

export interface RafStreamBatcherOptions<TDelta> {
  /** Merge a newly arrived delta into the pending frame accumulator. */
  readonly merge: (pending: TDelta, incoming: TDelta) => TDelta;
  /** Commit the coalesced delta once per animation frame (or on explicit flush). */
  readonly onFlush: (batched: TDelta) => void;
  /** Optional frame scheduler override for deterministic pure-CPU unit tests. */
  readonly scheduler?: FrameScheduler;
}

export interface RafStreamBatcherStats {
  readonly enqueuedDeltas: number;
  readonly frameFlushes: number;
  readonly coalescedCount: number;
  readonly reductionRatio: number;
  readonly hasPending: boolean;
}

export interface RafStreamBatcher<TDelta> {
  push(delta: TDelta): void;
  flushNow(): void;
  cancel(): void;
  stats(): RafStreamBatcherStats;
}

const DEFAULT_HEADLESS_FRAME_MS = 8; // ~120 Hz ProMotion budget (8.33 ms)

function resolveDefaultFrameScheduler(): FrameScheduler {
  if (
    typeof globalThis.requestAnimationFrame === "function" &&
    typeof globalThis.cancelAnimationFrame === "function"
  ) {
    return {
      requestFrame: (cb) => globalThis.requestAnimationFrame(() => cb()),
      cancelFrame: (id) => globalThis.cancelAnimationFrame(id),
    };
  }
  return {
    requestFrame: (cb) => Number(globalThis.setTimeout(cb, DEFAULT_HEADLESS_FRAME_MS)),
    cancelFrame: (id) => globalThis.clearTimeout(id),
  };
}

/**
 * Coalesces bursty streaming LLM tokens or tool-output deltas into at most one UI commit per
 * animation frame so ProMotion 120 Hz displays never drop frames under high-TPS local decoding.
 */
export function createRafStreamBatcher<TDelta>(
  options: RafStreamBatcherOptions<TDelta>,
): RafStreamBatcher<TDelta> {
  const scheduler = options.scheduler ?? resolveDefaultFrameScheduler();
  let pending: TDelta | undefined;
  let hasPending = false;
  let frameHandle: number | null = null;
  let enqueuedDeltas = 0;
  let frameFlushes = 0;

  const commitPending = () => {
    if (!hasPending) return;
    const batch = pending as TDelta;
    pending = undefined;
    hasPending = false;
    frameFlushes += 1;
    options.onFlush(batch);
  };

  return {
    push(delta: TDelta): void {
      enqueuedDeltas += 1;
      if (!hasPending) {
        pending = delta;
        hasPending = true;
      } else {
        pending = options.merge(pending as TDelta, delta);
      }
      if (frameHandle === null) {
        frameHandle = scheduler.requestFrame(() => {
          frameHandle = null;
          commitPending();
        });
      }
    },

    flushNow(): void {
      if (frameHandle !== null) {
        scheduler.cancelFrame(frameHandle);
        frameHandle = null;
      }
      commitPending();
    },

    cancel(): void {
      if (frameHandle !== null) {
        scheduler.cancelFrame(frameHandle);
        frameHandle = null;
      }
      pending = undefined;
      hasPending = false;
    },

    stats(): RafStreamBatcherStats {
      const coalescedCount = Math.max(0, enqueuedDeltas - frameFlushes);
      const reductionRatio =
        enqueuedDeltas > 0 ? Number((coalescedCount / enqueuedDeltas).toFixed(4)) : 0;
      return {
        enqueuedDeltas,
        frameFlushes,
        coalescedCount,
        reductionRatio,
        hasPending,
      };
    },
  };
}

export interface IdleSchedulerHost {
  readonly requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  readonly cancelIdleCallback?: (handle: number) => void;
  readonly setTimeout: typeof globalThis.setTimeout;
  readonly clearTimeout: typeof globalThis.clearTimeout;
}

/**
 * WebKit-safe idle task scheduler. Uses requestIdleCallback when available and falls back
 * cleanly to a bounded timer on WebKit builds without requestIdleCallback.
 */
export function scheduleWebKitSafeIdle(
  callback: () => void,
  timeoutMs = 1_500,
  host: IdleSchedulerHost = globalThis as unknown as IdleSchedulerHost,
): () => void {
  const clampedTimeout = Math.max(0, Math.min(30_000, Math.trunc(timeoutMs)));
  if (typeof host.requestIdleCallback === "function") {
    const id = host.requestIdleCallback(() => callback(), { timeout: clampedTimeout });
    return () => {
      if (typeof host.cancelIdleCallback === "function") {
        host.cancelIdleCallback(id);
      }
    };
  }
  const timer = host.setTimeout(callback, Math.min(clampedTimeout, 16));
  return () => host.clearTimeout(timer);
}

export interface WebKitHostCapabilities {
  readonly hasNativeMacBridge: boolean;
  readonly hasCssHighlights: boolean;
  readonly hasBackdropFilter: boolean;
  readonly hasRequestIdleCallback: boolean;
  readonly prefersReducedMotion: boolean;
  readonly targetFrameBudgetMs: number;
}

/**
 * Pure feature-detection probe for WKWebView / WebKit and Chromium hosts without User-Agent
 * sniffing. Safe to call in SSR/Node tests by supplying a mock global object.
 */
export function detectWebKitHostCapabilities(
  env: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): WebKitHostCapabilities {
  const win = env as {
    __orvletMacBridge?: { invoke?: unknown; subscribe?: unknown };
    CSS?: { highlights?: unknown; supports?: (prop: string, value?: string) => boolean };
    requestIdleCallback?: unknown;
    matchMedia?: (query: string) => { matches?: boolean };
  };
  const bridge = win.__orvletMacBridge;
  const hasNativeMacBridge =
    typeof bridge?.invoke === "function" && typeof bridge?.subscribe === "function";
  const hasCssHighlights = Boolean(win.CSS && typeof win.CSS === "object" && "highlights" in win.CSS);
  const supports = typeof win.CSS?.supports === "function" ? win.CSS.supports.bind(win.CSS) : null;
  const hasBackdropFilter = Boolean(
    supports && (supports("backdrop-filter", "blur(2px)") || supports("-webkit-backdrop-filter", "blur(2px)")),
  );
  const hasRequestIdleCallback = typeof win.requestIdleCallback === "function";
  const prefersReducedMotion = Boolean(
    typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)")?.matches,
  );
  // ProMotion Apple Silicon Macs target 120 Hz (8.33 ms/frame); reduced-motion settles to 60 Hz.
  const targetFrameBudgetMs = prefersReducedMotion ? 16.67 : 8.33;

  return {
    hasNativeMacBridge,
    hasCssHighlights,
    hasBackdropFilter,
    hasRequestIdleCallback,
    prefersReducedMotion,
    targetFrameBudgetMs,
  };
}
