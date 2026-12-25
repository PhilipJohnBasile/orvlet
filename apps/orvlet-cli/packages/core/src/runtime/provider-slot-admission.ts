// Parallel request slots per provider (specs/local-model-agent-aids.md "Parallel request slots").
//
// One process-level owner: for each provider id, the starts holding a slot and a FIFO of waiting
// starts. A start is admitted while fewer than the provider's limit hold a slot. Releasing a slot
// admits the next waiter. Aborting a wait rejects it with the signal's reason; a ticket's release
// is idempotent. Models without a limit are never gated.

import type { Model } from "@orvlet/contracts";

/** How often a waiting start reports activity (keeps inactivity watchdogs alive). */
export const SLOT_WAIT_TICK_MS = 2_000;

export interface ProviderSlotRequest {
  readonly providerKey: string;
  readonly limit: number;
  readonly signal?: AbortSignal;
  /** Called once when the start has to wait. */
  readonly onWaiting?: (status: ProviderSlotWaitStatus) => void;
  /** Called periodically while waiting. */
  readonly onWaitTick?: (status: ProviderSlotWaitStatus) => void;
}

export interface ProviderSlotWaitStatus {
  readonly providerKey: string;
  readonly limit: number;
  readonly running: number;
  /** 1-based position in this provider's queue. */
  readonly position: number;
  readonly waitedMs: number;
}

export interface ProviderSlotTicket {
  readonly waited: boolean;
  readonly waitedMs: number;
  release(): void;
}

interface Waiter {
  readonly request: ProviderSlotRequest;
  readonly queuedAt: number;
  resolve(ticket: ProviderSlotTicket): void;
  cleanup(): void;
}

interface Bucket {
  running: number;
  readonly waiters: Waiter[];
}

export class ProviderSlotGate {
  private readonly buckets = new Map<string, Bucket>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly tickMs = SLOT_WAIT_TICK_MS,
  ) {}

  running(providerKey: string): number {
    return this.buckets.get(providerKey)?.running ?? 0;
  }

  waiting(providerKey: string): number {
    return this.buckets.get(providerKey)?.waiters.length ?? 0;
  }

  admit(request: ProviderSlotRequest): Promise<ProviderSlotTicket> {
    if (request.signal?.aborted) return Promise.reject(abortReason(request.signal));
    const bucket = this.bucket(request.providerKey);
    const limit = Math.max(1, Math.floor(request.limit));
    if (bucket.waiters.length === 0 && bucket.running < limit) {
      return Promise.resolve(this.grant(request.providerKey, 0));
    }
    return new Promise<ProviderSlotTicket>((resolve, reject) => {
      const onAbort = () => {
        const index = bucket.waiters.indexOf(waiter);
        if (index >= 0) bucket.waiters.splice(index, 1);
        waiter.cleanup();
        this.syncTimer();
        reject(abortReason(request.signal!));
        this.drain(request.providerKey);
      };
      const waiter: Waiter = {
        request: { ...request, limit },
        queuedAt: this.now(),
        resolve,
        cleanup: () => request.signal?.removeEventListener("abort", onAbort),
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      bucket.waiters.push(waiter);
      request.onWaiting?.(this.status(request.providerKey, waiter));
      this.syncTimer();
    });
  }

  private bucket(providerKey: string): Bucket {
    let bucket = this.buckets.get(providerKey);
    if (!bucket) {
      bucket = { running: 0, waiters: [] };
      this.buckets.set(providerKey, bucket);
    }
    return bucket;
  }

  private drain(providerKey: string): void {
    const bucket = this.buckets.get(providerKey);
    if (!bucket) return;
    while (bucket.waiters.length > 0 && bucket.running < bucket.waiters[0]!.request.limit) {
      const head = bucket.waiters.shift()!;
      head.cleanup();
      head.resolve(this.grant(providerKey, this.now() - head.queuedAt));
    }
    if (bucket.running === 0 && bucket.waiters.length === 0) this.buckets.delete(providerKey);
    this.syncTimer();
  }

  private grant(providerKey: string, waitedMs: number): ProviderSlotTicket {
    const bucket = this.bucket(providerKey);
    bucket.running += 1;
    let released = false;
    return {
      waited: waitedMs > 0,
      waitedMs,
      release: () => {
        if (released) return;
        released = true;
        bucket.running = Math.max(0, bucket.running - 1);
        this.drain(providerKey);
      },
    };
  }

  private status(providerKey: string, waiter: Waiter): ProviderSlotWaitStatus {
    const bucket = this.bucket(providerKey);
    return {
      providerKey,
      limit: waiter.request.limit,
      running: bucket.running,
      position: bucket.waiters.indexOf(waiter) + 1,
      waitedMs: this.now() - waiter.queuedAt,
    };
  }

  private syncTimer(): void {
    let waiting = false;
    for (const bucket of this.buckets.values()) if (bucket.waiters.length > 0) waiting = true;
    if (!waiting) {
      if (this.timer !== undefined) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      for (const [providerKey, bucket] of this.buckets) {
        for (const waiter of bucket.waiters) waiter.request.onWaitTick?.(this.status(providerKey, waiter));
      }
    }, this.tickMs);
    this.timer.unref?.();
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Waiting for a free slot was cancelled");
}

let processGate: ProviderSlotGate | undefined;

/** The process-level gate shared by every runtime in this process. */
export function getProviderSlotGate(): ProviderSlotGate {
  processGate ??= new ProviderSlotGate();
  return processGate;
}

/** The slot request for a model, or undefined when its provider has no Parallel requests limit. */
export function providerSlotRequestFor(
  model: Pick<Model, "providerId" | "parallelRequestLimit"> | undefined,
): Pick<ProviderSlotRequest, "providerKey" | "limit"> | undefined {
  const limit = model?.parallelRequestLimit;
  if (limit === undefined || !Number.isFinite(limit) || limit < 1) return undefined;
  return { providerKey: String(model!.providerId), limit: Math.floor(limit) };
}
