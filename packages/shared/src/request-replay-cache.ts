// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * Exactly-once replay of client commands across reconnects. The first execution of a request id is stored;
 * a re-sent request with the same id returns that stored result (or awaits the in-flight one) instead of
 * running twice. Stored results are freed only when the client acknowledges ids, or restates the set of
 * ids it still considers unresolved (everything else is then known to be received and is freed).
 */
export class RequestReplayCache<T> {
  private readonly entries = new Map<string, Promise<T>>();

  /** `cacheRejections: false` forgets a failed first execution so a retry runs again (transport errors). */
  constructor(private readonly options: { cacheRejections?: boolean } = {}) {}

  /** Run `execute` once per `requestId`; later calls with the same id share the first result. */
  run(requestId: string, execute: () => Promise<T>): Promise<T> {
    const existing = this.entries.get(requestId);
    if (existing) return existing;
    const started = Promise.resolve().then(execute);
    this.entries.set(requestId, started);
    if (this.options.cacheRejections === false) {
      started.catch(() => {
        if (this.entries.get(requestId) === started) this.entries.delete(requestId);
      });
    }
    return started;
  }

  has(requestId: string): boolean {
    return this.entries.has(requestId);
  }

  get size(): number {
    return this.entries.size;
  }

  /** The client has the result for these ids: free them. Returns how many were freed. */
  acknowledge(requestIds: readonly string[]): number {
    let freed = 0;
    for (const id of requestIds) if (this.entries.delete(id)) freed += 1;
    return freed;
  }

  /** The client restates the ids it has not resolved; every other stored result is freed. */
  restateUnresolved(unresolvedIds: readonly string[]): number {
    const keep = new Set(unresolvedIds);
    let freed = 0;
    for (const id of [...this.entries.keys()]) {
      if (!keep.has(id)) {
        this.entries.delete(id);
        freed += 1;
      }
    }
    return freed;
  }
}
