// Memory admission for subagents and workflow actors on models served from this Mac
// (specs/local-model-agent-aids.md "Memory admission for local subagents").
//
// One process-level owner: the gate holds the admitted starts and the FIFO of waiting starts.
// A start is admitted when free memory, less what recently admitted starts may still be loading,
// covers its estimate plus a safety reserve, or when no other admitted local start is running.
// Waiters are re-checked on a timer and whenever an admitted start finishes. Aborting a wait
// rejects it with the signal's reason; a ticket's release is idempotent.

import { execFile } from "node:child_process";
import { freemem, totalmem } from "node:os";
import type { Model } from "@orvlet/contracts";

const GIB = 1024 * 1024 * 1024;
/** Estimate for a model whose memory the discovery metadata does not report. */
export const DEFAULT_LOCAL_MODEL_MEMORY_BYTES = 8 * GIB;
/** Extra memory for another parallel request to a model that an admitted start already uses. */
export const SAME_MODEL_EXTRA_MEMORY_BYTES = 1 * GIB;
export const MEMORY_RESERVE_MIN_BYTES = 2 * GIB;
export const MEMORY_RESERVE_FRACTION = 0.1;
/** An admitted start's model may still be loading this long, so free memory does not show it yet. */
export const RECENT_ADMISSION_WINDOW_MS = 60_000;
export const MEMORY_RECHECK_INTERVAL_MS = 2_000;

export interface MemoryProbe {
  freeBytes(): number;
  totalBytes(): number;
  now(): number;
}

/** How long a macOS memory sample is used before a new one is taken. */
export const AVAILABLE_MEMORY_SAMPLE_MS = 2_000;

/**
 * Memory available for loading a model on macOS, from `vm_stat` output: free, inactive,
 * speculative and purgeable pages (the system reclaims these before it swaps), never more than
 * what is not wired or held by the compressor. `os.freemem()` counts only free pages, which on
 * macOS are a small part of what is actually available, so it would hold starts back that fit.
 * Returns undefined when the output cannot be read.
 */
export function parseVmStatAvailableBytes(output: string, totalBytes: number): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return undefined;
  const pages = (label: string): number | undefined => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, "m").exec(output);
    return match ? Number(match[1]) : undefined;
  };
  const free = pages("Pages free");
  if (free === undefined) return undefined;
  const reclaimable =
    free + (pages("Pages inactive") ?? 0) + (pages("Pages speculative") ?? 0) + (pages("Pages purgeable") ?? 0);
  const unavailable = (pages("Pages wired down") ?? 0) + (pages("Pages occupied by compressor") ?? 0);
  const ceiling = Math.max(0, totalBytes - unavailable * pageSize);
  return Math.min(reclaimable * pageSize, ceiling);
}

/**
 * Available memory without synchronous I/O: on macOS a cached `vm_stat` sample, refreshed in the
 * background when older than two seconds (the gate re-checks on that interval), and `os.freemem()`
 * until the first sample arrives or when `vm_stat` fails. Elsewhere `os.freemem()` (on Linux it
 * already reports available memory).
 */
export function createAvailableMemoryReader(
  options: {
    platform?: NodeJS.Platform;
    readVmStat?: () => Promise<string>;
    fallbackFreeBytes?: () => number;
    totalBytes?: () => number;
    now?: () => number;
  } = {},
): () => number {
  const platform = options.platform ?? process.platform;
  const fallback = options.fallbackFreeBytes ?? freemem;
  if (platform !== "darwin") return () => fallback();
  const total = options.totalBytes ?? totalmem;
  const now = options.now ?? Date.now;
  const readVmStat =
    options.readVmStat ??
    (() =>
      new Promise<string>((resolve, reject) => {
        execFile("/usr/bin/vm_stat", { timeout: 2_000, windowsHide: true }, (error, stdout) =>
          error ? reject(error) : resolve(stdout),
        );
      }));
  let sample: number | undefined;
  let sampledAt = Number.NEGATIVE_INFINITY;
  let refreshing = false;
  const refresh = () => {
    if (refreshing || now() - sampledAt < AVAILABLE_MEMORY_SAMPLE_MS) return;
    refreshing = true;
    readVmStat()
      .then((output) => {
        sample = parseVmStatAvailableBytes(output, total());
      })
      .catch(() => {
        sample = undefined;
      })
      .finally(() => {
        sampledAt = now();
        refreshing = false;
      });
  };
  return () => {
    refresh();
    return sample ?? fallback();
  };
}

export const nodeMemoryProbe: MemoryProbe = {
  freeBytes: createAvailableMemoryReader(),
  totalBytes: () => totalmem(),
  now: () => Date.now(),
};

export interface LocalModelMemoryRequest {
  /** Identity of the model (provider/model); starts on the same model share its loaded weights. */
  readonly modelKey: string;
  /** Memory the model needs when loaded, when known. */
  readonly modelMemoryBytes?: number;
  readonly signal?: AbortSignal;
  /** Called once when the start has to wait. */
  readonly onWaiting?: (status: LocalModelMemoryWaitStatus) => void;
  /** Called on every re-check while waiting (keeps inactivity watchdogs alive). */
  readonly onWaitTick?: (status: LocalModelMemoryWaitStatus) => void;
}

export interface LocalModelMemoryWaitStatus {
  readonly modelKey: string;
  readonly estimateBytes: number;
  readonly freeBytes: number;
  readonly reserveBytes: number;
  readonly waitedMs: number;
}

export interface LocalModelMemoryTicket {
  /** True when the start had to wait for memory. */
  readonly waited: boolean;
  readonly waitedMs: number;
  release(): void;
}

interface Admitted {
  readonly modelKey: string;
  readonly estimateBytes: number;
  readonly admittedAt: number;
}

interface Waiter {
  readonly request: LocalModelMemoryRequest;
  readonly queuedAt: number;
  notifiedWaiting: boolean;
  resolve(ticket: LocalModelMemoryTicket): void;
  reject(reason: unknown): void;
  cleanup(): void;
}

export class LocalModelMemoryGate {
  private readonly admitted = new Set<Admitted>();
  private readonly waiters: Waiter[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly probe: MemoryProbe = nodeMemoryProbe,
    private readonly recheckIntervalMs = MEMORY_RECHECK_INTERVAL_MS,
  ) {}

  /** Number of admitted starts that have not released. */
  get runningCount(): number {
    return this.admitted.size;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  admit(request: LocalModelMemoryRequest): Promise<LocalModelMemoryTicket> {
    if (request.signal?.aborted) return Promise.reject(abortReason(request.signal));
    if (this.waiters.length === 0 && this.fits(request)) {
      return Promise.resolve(this.grant(request, 0));
    }
    return new Promise<LocalModelMemoryTicket>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.cleanup();
        this.syncTimer();
        reject(abortReason(request.signal!));
        // The head of the queue may have been blocking others.
        this.drain();
      };
      const waiter: Waiter = {
        request,
        queuedAt: this.probe.now(),
        notifiedWaiting: false,
        resolve,
        reject,
        cleanup: () => request.signal?.removeEventListener("abort", onAbort),
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      this.notifyWaiting(waiter);
      this.syncTimer();
    });
  }

  /** Re-checks the queue; runs on the timer and after each release. */
  drain(): void {
    while (this.waiters.length > 0) {
      const head = this.waiters[0]!;
      if (!this.fits(head.request)) {
        this.notifyWaiting(head);
        for (const waiter of this.waiters) waiter.request.onWaitTick?.(this.status(waiter));
        break;
      }
      this.waiters.shift();
      head.cleanup();
      head.resolve(this.grant(head.request, this.probe.now() - head.queuedAt));
    }
    this.syncTimer();
  }

  /** The estimate for a start: the model's own size, or less when an admitted start already uses it. */
  estimateBytes(request: Pick<LocalModelMemoryRequest, "modelKey" | "modelMemoryBytes">): number {
    for (const entry of this.admitted) {
      if (entry.modelKey === request.modelKey) return SAME_MODEL_EXTRA_MEMORY_BYTES;
    }
    return request.modelMemoryBytes !== undefined && request.modelMemoryBytes > 0
      ? request.modelMemoryBytes
      : DEFAULT_LOCAL_MODEL_MEMORY_BYTES;
  }

  reserveBytes(): number {
    return Math.max(MEMORY_RESERVE_MIN_BYTES, Math.floor(this.probe.totalBytes() * MEMORY_RESERVE_FRACTION));
  }

  private fits(request: LocalModelMemoryRequest): boolean {
    // Never deadlock: with nothing else admitted, a start always runs.
    if (this.admitted.size === 0) return true;
    const now = this.probe.now();
    let loading = 0;
    for (const entry of this.admitted) {
      if (now - entry.admittedAt < RECENT_ADMISSION_WINDOW_MS) loading += entry.estimateBytes;
    }
    const available = this.probe.freeBytes() - loading;
    return available >= this.estimateBytes(request) + this.reserveBytes();
  }

  private grant(request: LocalModelMemoryRequest, waitedMs: number): LocalModelMemoryTicket {
    const entry: Admitted = {
      modelKey: request.modelKey,
      estimateBytes: this.estimateBytes(request),
      admittedAt: this.probe.now(),
    };
    this.admitted.add(entry);
    let released = false;
    return {
      waited: waitedMs > 0,
      waitedMs,
      release: () => {
        if (released) return;
        released = true;
        this.admitted.delete(entry);
        this.drain();
      },
    };
  }

  private notifyWaiting(waiter: Waiter): void {
    if (waiter.notifiedWaiting) return;
    waiter.notifiedWaiting = true;
    waiter.request.onWaiting?.(this.status(waiter));
  }

  private status(waiter: Waiter): LocalModelMemoryWaitStatus {
    return {
      modelKey: waiter.request.modelKey,
      estimateBytes: this.estimateBytes(waiter.request),
      freeBytes: this.probe.freeBytes(),
      reserveBytes: this.reserveBytes(),
      waitedMs: this.probe.now() - waiter.queuedAt,
    };
  }

  private syncTimer(): void {
    if (this.waiters.length === 0) {
      if (this.timer !== undefined) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.drain(), this.recheckIntervalMs);
    this.timer.unref?.();
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Waiting for memory was cancelled");
}

let processGate: LocalModelMemoryGate | undefined;

/** The process-level gate shared by every runtime in this process. */
export function getLocalModelMemoryGate(): LocalModelMemoryGate {
  processGate ??= new LocalModelMemoryGate();
  return processGate;
}

/** Whether starting work on this model is gated: only models served from this Mac use its memory. */
export function needsLocalModelMemoryAdmission(
  model: Pick<Model, "loopbackEndpoint"> | undefined,
): boolean {
  return model?.loopbackEndpoint === true;
}

export function localModelMemoryRequestFor(
  model: Pick<Model, "providerId" | "modelId" | "properties">,
): Pick<LocalModelMemoryRequest, "modelKey" | "modelMemoryBytes"> {
  return {
    modelKey: `${model.providerId}/${model.modelId}`,
    ...(model.properties.memoryBytes === undefined
      ? {}
      : { modelMemoryBytes: model.properties.memoryBytes }),
  };
}

export function formatMemoryBytes(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`;
}
