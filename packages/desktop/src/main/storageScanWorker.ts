/**
 * Storage scanning Worker entry point (worker_threads within the main process).
 * Only responsible for running the services' runStorageScan in a separate thread and periodically sending the current snapshots back to the main thread;
 * All history, classification, and logic come from @orvlet/services (the single scan entry point).
 */
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type { StorageRootSpec } from "@orvlet/shared";
import { runStorageScan } from "@orvlet/services/node";
import {
  isStorageScanWorkerCommand,
  type StorageScanWorkerData,
  type StorageScanWorkerMessage,
} from "./storageScanWorkerProtocol.js";

const port = parentPort;
if (!isMainThread && port) {
  const data = workerData as StorageScanWorkerData;
  const controller = new AbortController();
  const post = (message: StorageScanWorkerMessage) => port.postMessage(message);
  port.on("message", (message: unknown) => {
    if (isStorageScanWorkerCommand(message) && message.type === "abort") {
      controller.abort();
    }
  });
  void runStorageScan({
    roots: data.roots as StorageRootSpec[],
    signal: controller.signal,
    progressIntervalMs: data.progressIntervalMs,
    onProgress: (progress) => post({ type: "progress", progress }),
  })
    .then((progress) => post({ type: "done", progress }))
    .catch((error: unknown) => {
      const isAbort = error instanceof Error && error.name === "AbortError";
      post({
        type: isAbort ? "aborted" : "error",
        message: error instanceof Error ? error.message : String(error),
        code:
          error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : undefined,
      });
    });
}
