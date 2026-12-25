// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bounded cache, worker-first dispatch and streamed-tail helper for code highlighting
// (specs/highlight-pipeline.md).

export const HIGHLIGHT_CACHE_MAX_ENTRIES = 256;
export const HIGHLIGHT_CACHE_MAX_CHARS = 4_000_000;

/** Least-recently-used map bounded by entry count and by total weight (characters of highlighted code). */
export class BoundedLru<K, V> {
  private readonly entries = new Map<K, { value: V; weight: number }>();
  private totalWeight = 0;

  constructor(
    private readonly maxEntries = HIGHLIGHT_CACHE_MAX_ENTRIES,
    private readonly maxWeight = HIGHLIGHT_CACHE_MAX_CHARS,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get weight(): number {
    return this.totalWeight;
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, weight: number): void {
    const previous = this.entries.get(key);
    if (previous) {
      this.totalWeight -= previous.weight;
      this.entries.delete(key);
    }
    if (weight > this.maxWeight) return;
    this.entries.set(key, { value, weight });
    this.totalWeight += weight;
    while (this.entries.size > this.maxEntries || this.totalWeight > this.maxWeight) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.totalWeight -= this.entries.get(oldest.value)!.weight;
      this.entries.delete(oldest.value);
    }
  }
}

export interface HighlightRequest {
  code: string;
  language: string;
  theme: string;
}

/**
 * Highlights with `worker` (off the main thread) and falls back to `inThread` when the worker is
 * missing, throws or rejects, e.g. the worker or its WASM failed to start. After one worker failure
 * every later request goes straight to the fallback.
 */
export function createHighlightDispatcher<T>(
  worker: ((request: HighlightRequest) => Promise<T>) | null,
  inThread: (request: HighlightRequest) => Promise<T>,
  onWorkerFailure?: (error: unknown) => void,
): (request: HighlightRequest) => Promise<T> {
  let workerUsable = worker !== null;
  return async (request) => {
    if (workerUsable && worker) {
      try {
        return await worker(request);
      } catch (error) {
        workerUsable = false;
        onWorkerFailure?.(error);
      }
    }
    return inThread(request);
  };
}

/**
 * While a code fence streams, shows the last highlighted lines and the newly streamed tail as plain
 * text: the highlighted part is kept only while the new code still starts with the code it was made for.
 */
export function splitStreamedHighlight(
  highlightedCode: string,
  currentCode: string,
): { highlightedLines: number; plainTail: string } {
  if (!highlightedCode || !currentCode.startsWith(highlightedCode)) return { highlightedLines: 0, plainTail: currentCode };
  const complete = highlightedCode.endsWith("\n") ? highlightedCode : highlightedCode.slice(0, highlightedCode.lastIndexOf("\n") + 1);
  return { highlightedLines: complete === "" ? 0 : complete.split("\n").length - 1, plainTail: currentCode.slice(complete.length) };
}
