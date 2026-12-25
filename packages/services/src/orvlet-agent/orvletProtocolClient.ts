import { OrvletStorageStartupGate } from "#src/orvlet-agent/orvletStorageStartupGate.js";
import { Emitter } from "@orvlet/rpc";
import type { IDisposable } from "@orvlet/rpc";
import type {
  OrvletProtocolMethod,
  OrvletProtocolNotification,
  OrvletProtocolRequest,
  OrvletProtocolRequestId,
  OrvletProtocolTrace,
} from "@orvlet/shared";
import type { V4Method } from "@orvlet/shared/orvlet-protocol-v4";
import type { z } from "zod";
import type { OrvletProtocolTransport } from "./orvletProtocolTransport.js";

/** Client-available method names: old orvletProtocolMethods + v4/* (to be determined, v4). */
type OrvletProtocolClientMethod = OrvletProtocolMethod | V4Method;

interface OrvletProtocolClientOptions {
  requireStorageStartup?: boolean;
  requestTimeoutMs?: number;
}

interface OrvletProtocolRequestTimeoutEvent {
  method: OrvletProtocolClientMethod;
  requestId: OrvletProtocolRequestId;
  timeoutMs: number;
}

interface PendingRequest<T> {
  method: string;
  observation: boolean;
  timeout: ReturnType<typeof setTimeout>;
  resumeTimeout: () => void;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  resultSchema?: z.ZodType<T>;
  cleanupAbort?: () => void;
}

interface OrvletProtocolClientRequestOptions {
  /** Observation must not take part in runtime health determination or business idle duration; by default the business request is kept literal. */
  lifecycle?: "operation" | "observation";
  signal?: AbortSignal;
  trace?: OrvletProtocolTrace;
  timeoutMs?: number;
}

const DEFAULT_ORVLET_PROTOCOL_REQUEST_TIMEOUT_MS = 3 * 60_000;

class OrvletProtocolClientError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "OrvletProtocolClientError";
  }
}

export class OrvletProtocolRequestTimeoutError extends Error {
  constructor(
    readonly method: OrvletProtocolClientMethod,
    readonly requestId: OrvletProtocolRequestId,
    readonly timeoutMs: number,
  ) {
    super(`Orvlet Protocol request timed out: ${method}`);
    this.name = "OrvletProtocolRequestTimeoutError";
  }
}

export class OrvletProtocolClient implements IDisposable {
  readonly storageStartup: OrvletStorageStartupGate;
  private readonly pending = new Map<string, PendingRequest<unknown>>();
  private readonly notificationEmitter = new Emitter<OrvletProtocolNotification>();
  private readonly requestEmitter = new Emitter<OrvletProtocolRequest>();
  private readonly requestTimeoutEmitter = new Emitter<OrvletProtocolRequestTimeoutEvent>();
  // Business requests are triggered at zero time; the observation completion cannot be given the observed process continuation.
  private readonly pendingDrainedEmitter = new Emitter<void>();
  private readonly closeEmitter = new Emitter<void>();
  private readonly disposables: IDisposable[] = [];
  private nextRequestId = 1;
  private disposed = false;
  private readonly requestTimeoutMs: number;

  /**
   * client Is it already dispose (The process is recycled/transport After closing true).
   * The calling party (as getClient Recycled active entry)This sign must be checked before re-use
   * Avoid one that has been processManager Recycled but not triggered onClose of client send a request,
   * Otherwise, they will be thrown immediately "Orvlet Protocol client is disposed".
   */
  get isDisposed(): boolean {
    return this.disposed;
  }

  readonly onNotification = this.notificationEmitter.event;
  readonly onRequest = this.requestEmitter.event;
  readonly onRequestTimeout = this.requestTimeoutEmitter.event;
  readonly onPendingRequestsDrained = this.pendingDrainedEmitter.event;
  readonly onClose = this.closeEmitter.event;

  /** The number of requests that have not yet been responded. */
  get pendingRequestCount(): number {
    return this.pending.size;
  }

  get pendingOperationRequestCount(): number {
    let count = 0;
    for (const pending of this.pending.values()) if (!pending.observation) count += 1;
    return count;
  }

  constructor(
    private readonly transport: OrvletProtocolTransport,
    options?: OrvletProtocolClientOptions,
  ) {
    this.storageStartup = new OrvletStorageStartupGate(options?.requireStorageStartup ?? false);
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_ORVLET_PROTOCOL_REQUEST_TIMEOUT_MS;
    this.disposables.push(
      transport.onMessage((message) => this.handleMessage(message)),
      transport.onClose((event) => {
        this.storageStartup.dispose();
        const suffix = event.reason ? `: ${event.reason}` : "";
        this.rejectAll(new Error(`Orvlet agent transport closed${suffix}`));
        this.closeEmitter.fire();
      }),
    );
  }

  get transportKind() {
    return this.transport.kind;
  }

  async request<T = unknown>(
    method: OrvletProtocolClientMethod,
    params?: unknown,
    resultSchema?: z.ZodType<T>,
    options?: OrvletProtocolClientRequestOptions,
  ): Promise<T> {
    this.assertNotDisposed();
    // Do not create a request/start watchdog; Only in real COMMIT After entering the original contract request life cycle.
    if (this.storageStartup.isWaiting) await this.storageStartup.wait(options?.signal);
    this.assertNotDisposed();
    options?.signal?.throwIfAborted();
    const id = this.nextRequestId++;
    const requestKey = String(id);
    const requestTimeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    const observation = options?.lifecycle === "observation";

    const resultPromise = new Promise<T>((resolve, reject) => {
      const expire = () => {
        const pending = this.pending.get(requestKey);
        pending?.cleanupAbort?.();
        this.deletePending(requestKey);
        const error = new OrvletProtocolRequestTimeoutError(method, id, requestTimeoutMs);
        // The process remains, but the agreement event loop No response, only once request Overtime is not enough:
        // process manager Repeat this stale client, resulting in the follow-up plugins/list Ask for a continuous card in the overtime window.
        // The time-over incident threw the fact that the connection was no longer credible owner, by owner responsible for the elimination process.
        // The short overtime of the resource query only indicates that the round is without data and cannot be upgraded to the whole Agent The failure recovery.
        if (!observation) {
          this.requestTimeoutEmitter.fire({ method, requestId: id, timeoutMs: requestTimeoutMs });
        }
        reject(error);
      };
      const timeout = setTimeout(expire, requestTimeoutMs);

      const abortHandler = () => {
        const pending = this.pending.get(requestKey);
        if (!pending) return;
        clearTimeout(pending.timeout);
        pending.cleanupAbort?.();
        this.deletePending(requestKey);
        const reason = options?.signal?.reason;
        reject(
          reason instanceof Error ? reason : new DOMException("Request aborted", "AbortError"),
        );
      };
      const pending: PendingRequest<T> = {
        method,
        observation,
        timeout,
        resumeTimeout: () => {
          pending.timeout = setTimeout(expire, requestTimeoutMs);
        },
        resolve: resolve as (value: unknown) => void,
        reject,
        resultSchema,
        cleanupAbort: () => options?.signal?.removeEventListener("abort", abortHandler),
      };
      this.pending.set(requestKey, pending as PendingRequest<unknown>);
      if (options?.signal?.aborted) {
        abortHandler();
      } else {
        options?.signal?.addEventListener("abort", abortHandler, { once: true });
      }
    });

    // Requests that have been cancelled before sending can not continue to be written transport; Otherwise the server will run a client already
    // Modeling tasks that are abandoned and cannot receive a response.
    if (!this.pending.has(requestKey)) {
      return resultPromise;
    }

    try {
      await this.transport.send({
        id,
        method,
        params,
        ...(options?.trace ? { trace: options.trace } : {}),
      });
    } catch (error) {
      const pending = this.pending.get(requestKey);
      if (pending) {
        clearTimeout(pending.timeout);
        pending.cleanupAbort?.();
        this.deletePending(requestKey);
      }
      throw error;
    }

    return resultPromise;
  }

  async notify(method: OrvletProtocolClientMethod, params?: unknown): Promise<void> {
    this.assertNotDisposed();
    await this.transport.send({ method, params });
  }

  async respond(id: OrvletProtocolRequestId, result: unknown): Promise<void> {
    this.assertNotDisposed();
    await this.transport.send({ id, result });
  }

  async respondError(
    id: OrvletProtocolRequestId,
    error: { code: number; message: string; data?: unknown },
  ): Promise<void> {
    this.assertNotDisposed();
    await this.transport.send({ id, error });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposeLocalResources();
    this.transport.dispose();
  }

  async disposeAndWait(): Promise<void> {
    const wasDisposed = this.disposed;
    if (!wasDisposed) {
      this.disposed = true;
      this.disposeLocalResources();
    }
    if (this.transport.disposeAndWait) {
      await this.transport.disposeAndWait();
      return;
    }
    if (!wasDisposed) {
      this.transport.dispose();
    }
  }

  private handleMessage(message: unknown): void {
    if (!message || typeof message !== "object") {
      return;
    }

    if ("result" in message && "id" in message) {
      this.resolveResponse(
        (message as { id: OrvletProtocolRequestId; result: unknown }).id,
        (message as { result: unknown }).result,
      );
      return;
    }

    if ("error" in message && "id" in message) {
      const errorMessage = message as {
        id: OrvletProtocolRequestId;
        error: { code: number; message: string; data?: unknown };
      };
      this.rejectResponse(
        errorMessage.id,
        new OrvletProtocolClientError(
          errorMessage.error.message,
          errorMessage.error.code,
          errorMessage.error.data,
        ),
      );
      return;
    }

    if ("method" in message && "id" in message) {
      this.requestEmitter.fire(message as OrvletProtocolRequest);
      return;
    }

    if ("method" in message) {
      if (
        message.method === "startup/storageState" &&
        this.storageStartup.accept((message as OrvletProtocolNotification).params)
      ) {
        // customized/The old implementation command cannot be declared in advance; the first request may have been sent
        // can suspend these timetables ready After recovery; the end of the process cannot be later notified for renewal.
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timeout);
          if (this.storageStartup.snapshot?.phase === "ready") pending.resumeTimeout();
        }
        if (this.storageStartup.snapshot?.phase === "failed") {
          this.rejectAll(
            new Error(`SQLite startup failed: ${this.storageStartup.snapshot.errorCode}`),
          );
        }
      }
      this.notificationEmitter.fire(message as OrvletProtocolNotification);
    }
  }

  private resolveResponse(id: OrvletProtocolRequestId, result: unknown): void {
    const requestKey = String(id);
    const pending = this.pending.get(requestKey);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    pending.cleanupAbort?.();
    this.deletePending(requestKey);

    try {
      const parsed = pending.resultSchema ? pending.resultSchema.parse(result) : result;
      pending.resolve(parsed);
    } catch (error) {
      pending.reject(
        error instanceof Error
          ? error
          : new Error(`Orvlet Protocol response parse failed: ${pending.method}`),
      );
    }
  }

  private rejectResponse(id: OrvletProtocolRequestId, error: Error): void {
    const requestKey = String(id);
    const pending = this.pending.get(requestKey);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    pending.cleanupAbort?.();
    this.deletePending(requestKey);
    pending.reject(error);
  }

  private rejectAll(error: Error): void {
    const hadPending = this.pendingOperationRequestCount > 0;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.cleanupAbort?.();
      pending.reject(error);
    }
    this.pending.clear();
    if (hadPending && !this.disposed) {
      this.pendingDrainedEmitter.fire();
    }
  }

  private deletePending(requestKey: string): void {
    const pending = this.pending.get(requestKey);
    if (!this.pending.delete(requestKey)) {
      return;
    }
    if (!pending?.observation && this.pendingOperationRequestCount === 0 && !this.disposed) {
      this.pendingDrainedEmitter.fire();
    }
  }

  private disposeLocalResources(): void {
    this.rejectAll(new Error("Orvlet Protocol client disposed"));
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.storageStartup.dispose();
    this.notificationEmitter.dispose();
    this.requestEmitter.dispose();
    this.requestTimeoutEmitter.dispose();
    this.pendingDrainedEmitter.dispose();
    this.closeEmitter.dispose();
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error("Orvlet Protocol client is disposed");
    }
  }
}
