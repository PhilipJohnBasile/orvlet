// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ExtendedFilePreviewKind } from "@orvlet/shared/extended-file-preview";
import { decodeExtendedPreview, type ExtendedPreviewWorkerRequest } from "./extendedPreview.worker.js";

let nextRequestId = 0;
type WorkerReply = { id: number; result?: unknown; error?: string };
type WorkerLike = Pick<Worker, "postMessage" | "addEventListener" | "removeEventListener" | "terminate">;

function createWorker(): WorkerLike | null {
  if (typeof Worker === "undefined") return null;
  try {
    return new Worker(new URL("./extendedPreview.worker.ts", import.meta.url), { type: "module", name: "orvlet-extended-preview" });
  } catch {
    throw new Error("The preview worker could not start.");
  }
}

export async function decodeExtendedPreviewInWorker(
  kind: ExtendedFilePreviewKind,
  bytes: Uint8Array,
  fileName: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const result = await runInWorker(kind, bytes, fileName, signal);
  if (kind !== "archive") return result;
  // The listing is plain data; entries are read on demand by another worker request over the same bytes.
  const listing = result as { format: "zip" | "tar" | "gzip"; entries: readonly unknown[] };
  return {
    ...listing,
    readEntry: async (entryPath: string, selection?: AbortSignal) => {
      const active = signal && selection ? AbortSignal.any([signal, selection]) : signal ?? selection;
      return (await runInWorker("archive-entry", bytes, fileName, active, entryPath)) as Uint8Array;
    },
  };
}

async function runInWorker(
  kind: ExtendedPreviewWorkerRequest["kind"],
  bytes: Uint8Array,
  fileName: string,
  signal?: AbortSignal,
  entryPath?: string,
): Promise<unknown> {
  if (signal?.aborted) throw new DOMException("Preview cancelled.", "AbortError");
  const request: ExtendedPreviewWorkerRequest = { id: ++nextRequestId, kind, bytes, fileName, ...(entryPath ? { entryPath } : {}) };
  const worker = createWorker();
  if (!worker) {
    const direct = await decodeExtendedPreview(request);
    signal?.throwIfAborted();
    return direct;
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onFailure);
      worker.removeEventListener("messageerror", onFailure);
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onFailure = (event: Event) => {
      event.preventDefault();
      cleanup();
      reject(new Error("The preview worker could not read this file."));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Preview cancelled.", "AbortError"));
    };
    const onMessage = (event: MessageEvent<WorkerReply>) => {
      if (event.data.id !== request.id) return;
      cleanup();
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.result);
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onFailure);
    worker.addEventListener("messageerror", onFailure);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const workerBytes = bytes.slice();
      worker.postMessage({ ...request, bytes: workerBytes }, [workerBytes.buffer]);
    } catch {
      cleanup();
      reject(new Error("The file could not be sent to the preview worker."));
    }
  });
}
