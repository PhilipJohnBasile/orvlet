// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Request/response client for the highlight worker (specs/highlight-pipeline.md). A worker that
// cannot start, errors, or answers with an error rejects, and the dispatcher falls back in-thread.
import type { HighlightRequest } from "@/lib/highlightCache.js";

export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export const HIGHLIGHT_WORKER_TIMEOUT_MS = 8_000;

/** `createWorker` is called once, on the first request. Returns null when workers are unavailable. */
export function createHighlightWorkerRequest<T>(
  createWorker: () => WorkerLike | null,
  timeoutMs = HIGHLIGHT_WORKER_TIMEOUT_MS,
): ((request: HighlightRequest) => Promise<T>) | null {
  let worker: WorkerLike | null | undefined;
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: T) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const failAll = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    worker?.terminate();
  };
  return (request) => {
    if (worker === undefined) {
      try {
        worker = createWorker();
      } catch {
        worker = null;
      }
      if (worker) {
        worker.onmessage = (event) => {
          const data = event.data as { id: number; error?: string } & Record<string, unknown>;
          const entry = pending.get(data.id);
          if (!entry) return;
          pending.delete(data.id);
          clearTimeout(entry.timer);
          if (data.error) entry.reject(new Error(data.error));
          else entry.resolve(data as unknown as T);
        };
        worker.onerror = () => failAll(new Error("The highlight worker failed."));
      }
    }
    if (!worker) return Promise.reject(new Error("Workers are not available."));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("The highlight worker timed out."));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      worker!.postMessage({ id, code: request.code, language: request.language, theme: request.theme });
    });
  };
}
