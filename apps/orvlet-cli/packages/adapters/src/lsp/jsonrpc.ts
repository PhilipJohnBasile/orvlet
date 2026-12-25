// JSON-RPC 2.0 over LSP base-protocol framing (Content-Length headers), with bounded buffers.
// The framing is shared with the Local Host's editor pool (`@orvlet/shared/language-servers-node`).

import type { Writable } from "node:stream";
import { encodeLspMessage } from "@orvlet/shared/language-servers-node";

export {
  encodeLspMessage,
  LSP_MAX_MESSAGE_BYTES,
  LspMessageReader,
  LspProtocolError,
} from "@orvlet/shared/language-servers-node";

export class LspResponseError extends Error {
  override name = "LspResponseError";
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class LspRequestTimeoutError extends Error {
  override name = "LspRequestTimeoutError";
}

export class LspBusyError extends Error {
  override name = "LspBusyError";
}

export const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INTERNAL_ERROR = -32603;

export interface JsonRpcRequestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface JsonRpcConnectionHandlers {
  onNotification(method: string, params: unknown): void;
  /** Throw {@link LspResponseError} to answer with an error. */
  onRequest(method: string, params: unknown): unknown;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
}

export class JsonRpcConnection {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closedError: Error | undefined;

  constructor(
    private readonly output: Writable,
    private readonly handlers: JsonRpcConnectionHandlers,
    private readonly maxPending: number,
  ) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  request(method: string, params: unknown, options: JsonRpcRequestOptions): Promise<unknown> {
    if (this.closedError) return Promise.reject(this.closedError);
    if (this.pending.size >= this.maxPending) {
      return Promise.reject(
        new LspBusyError(`Language server is busy (${this.maxPending} requests pending)`),
      );
    }
    if (options.signal?.aborted) return Promise.reject(abortError());
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cancel(id);
        reject(new LspRequestTimeoutError(`${method} timed out after ${options.timeoutMs} ms`));
      }, options.timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        this.cancel(id);
        reject(abortError());
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closedError) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  handleMessage(message: unknown): void {
    if (!isRecord(message)) return;
    const method = typeof message.method === "string" ? message.method : undefined;
    const hasId = typeof message.id === "number" || typeof message.id === "string";
    if (method !== undefined && hasId) {
      this.answer(message.id as number | string, method, message.params);
      return;
    }
    if (method !== undefined) {
      this.handlers.onNotification(method, message.params);
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.cleanup();
    if (isRecord(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : 0;
      const text =
        typeof message.error.message === "string" ? message.error.message : "Unknown error";
      pending.reject(new LspResponseError(code, text));
      return;
    }
    pending.resolve(message.result ?? null);
  }

  /** Rejects every pending request; later requests fail with the same error. */
  close(error: Error): void {
    if (this.closedError) return;
    this.closedError = error;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.cleanup();
      pending.reject(error);
    }
  }

  private answer(id: number | string, method: string, params: unknown): void {
    try {
      const result = this.handlers.onRequest(method, params);
      this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      const code = error instanceof LspResponseError ? error.code : JSON_RPC_INTERNAL_ERROR;
      const message = error instanceof Error ? error.message : String(error);
      this.write({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }

  private cancel(id: number): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.cleanup();
    this.notify("$/cancelRequest", { id });
  }

  private write(message: unknown): void {
    if (this.output.destroyed || this.output.writableEnded) return;
    this.output.write(encodeLspMessage(message));
  }
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
