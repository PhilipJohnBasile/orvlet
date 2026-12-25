// Client of the Host's extraction worker (hostExtractionWorker.ts): one worker thread, one task at a
// time, a time budget per task. A task over budget terminates the worker (the next task starts a new
// one) and fails with ExtractionTimeoutError; an idle worker exits after 30 seconds. The budget
// counts from when the worker has loaded (it says `ready`), so starting a worker never eats a task's
// time.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { ExtractionTask } from "./extractionTask.js";

const IDLE_MS = 30_000;
const STARTUP_MS = 60_000;

export class ExtractionTimeoutError extends Error {}

export interface ExtractionWorkerClient {
  run<T>(task: ExtractionTask, timeoutMs: number, signal?: AbortSignal): Promise<T>;
  dispose(): void;
}

/** The worker next to this module: `.ts` when running from source (tests), `.js` in the Host bundle. */
function defaultWorkerUrl(): URL {
  const source = import.meta.url.endsWith(".ts");
  return new URL(source ? "./hostExtractionWorker.ts" : "./hostExtractionWorker.js", import.meta.url);
}

/**
 * The bundled Host starts the `.js` worker directly. From source (tests run with tsx), the worker
 * first registers tsx's loader so the TypeScript sources and their `.js` specifiers resolve.
 */
function startWorker(workerUrl: URL): Worker {
  if (!workerUrl.pathname.endsWith(".ts")) return new Worker(workerUrl);
  const tsxApi = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
  const bootstrap = `import(${JSON.stringify(tsxApi)}).then((api) => { api.register(); return import(${JSON.stringify(workerUrl.href)}); });`;
  return new Worker(bootstrap, { eval: true });
}

/** Waits for `promise`, or rejects when `signal` aborts first (the listener is always removed). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Cancelled."));
    if (signal.aborted) return fail();
    signal.addEventListener("abort", fail, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", fail);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", fail);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function createExtractionWorkerClient(options: { workerUrl?: URL } = {}): ExtractionWorkerClient {
  const workerUrl = options.workerUrl ?? defaultWorkerUrl();
  let worker: Worker | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  let tail: Promise<unknown> = Promise.resolve();
  let disposed = false;

  const stop = (): void => {
    if (idle) clearTimeout(idle);
    idle = undefined;
    const current = worker;
    worker = undefined;
    void current?.terminate();
  };

  /** Resolves when the worker has loaded its module (its first message is `{ ready: true }`). */
  const whenReady = (started: Worker): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const done = (error?: Error): void => {
        clearTimeout(timer);
        started.off("message", onMessage);
        started.off("error", onFail);
        started.off("exit", onExit);
        if (error) reject(error);
        else resolve();
      };
      const onMessage = (message: { ready?: boolean }): void => {
        if (message?.ready === true) done();
      };
      const onFail = (error: Error): void => done(error);
      const onExit = (): void => done(new Error("The extraction worker stopped."));
      const timer = setTimeout(() => done(new Error("The extraction worker did not start.")), STARTUP_MS);
      started.on("message", onMessage);
      started.on("error", onFail);
      started.on("exit", onExit);
    });

  let ready: Promise<void> | undefined;

  const runOne = async <T>(task: ExtractionTask, timeoutMs: number, signal?: AbortSignal): Promise<T> => {
    if (disposed) throw new Error("Orvlet is shutting down.");
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Cancelled.");
    if (idle) clearTimeout(idle);
    if (!worker) {
      // From source (tests), the worker needs the TypeScript loader the tests run with.
      worker = startWorker(workerUrl);
      worker.unref();
      ready = whenReady(worker);
    }
    const started = worker;
    try {
      await untilAborted(ready!, signal);
    } catch (error) {
      if (worker === started) stop();
      throw error;
    }
    if (disposed) throw new Error("Orvlet is shutting down.");
    if (worker !== started) throw new Error("The extraction worker stopped.");
    return runStarted<T>(started, task, timeoutMs, signal);
  };

  const runStarted = <T>(active: Worker, task: ExtractionTask, timeoutMs: number, signal?: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error("Cancelled."));
      const id = ++nextId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (timer) clearTimeout(timer);
        active.off("message", onMessage);
        active.off("error", onError);
        active.off("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
        if (worker === active && !disposed) idle = setTimeout(stop, IDLE_MS);
        idle?.unref?.();
      };
      const onMessage = (message: { id: number; ok: boolean; result?: unknown; error?: string }): void => {
        if (message.id !== id) return;
        finish();
        if (message.ok) resolve(message.result as T);
        else reject(new Error(message.error ?? "Extraction failed."));
      };
      const onError = (error: Error): void => {
        finish();
        if (worker === active) worker = undefined;
        reject(error);
      };
      const onExit = (): void => {
        finish();
        if (worker === active) worker = undefined;
        reject(new Error("The extraction worker stopped."));
      };
      const onAbort = (): void => {
        finish();
        stop();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Cancelled."));
      };
      timer = setTimeout(() => {
        finish();
        // The only way to stop synchronous work in a worker is to end it.
        stop();
        reject(new ExtractionTimeoutError(`took longer than ${Math.round(timeoutMs / 1000)} seconds`));
      }, timeoutMs);
      active.on("message", onMessage);
      active.on("error", onError);
      active.on("exit", onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
      active.postMessage({ id, task });
    });

  return {
    run<T>(task: ExtractionTask, timeoutMs: number, signal?: AbortSignal): Promise<T> {
      const result = tail.then(() => runOne<T>(task, timeoutMs, signal));
      tail = result.catch(() => undefined);
      return result;
    },
    dispose() {
      disposed = true;
      stop();
    },
  };
}

let shared: ExtractionWorkerClient | undefined;

/** The Host's shared extraction worker client (created on first use). */
export function sharedExtractionWorker(): ExtractionWorkerClient {
  shared ??= createExtractionWorkerClient();
  return shared;
}
