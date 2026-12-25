// DAP messages over Content-Length framing (specs/debugging.md "Client protocol").
// The framing is the same as LSP's, so the bounded reader and encoder are shared.

import type { Readable, Writable } from "node:stream";
import { LspMessageReader, encodeLspMessage, isRecord } from "../lsp/jsonrpc.js";

export const DAP_MAX_PENDING_REQUESTS = 32;

export class DapRequestError extends Error {
  override name = "DapRequestError";
  constructor(
    readonly command: string,
    message: string,
  ) {
    super(message);
  }
}

export class DapTimeoutError extends Error {
  override name = "DapTimeoutError";
}

export class DapCancelledError extends Error {
  override name = "DapCancelledError";
}

export class DapClosedError extends Error {
  override name = "DapClosedError";
}

export interface DapRequestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export type DapEventListener = (body: Record<string, unknown>) => void;
/** Answers a reverse request; throw to answer with `success: false`. */
export type DapReverseHandler = (args: Record<string, unknown>) => Promise<unknown>;

interface PendingRequest {
  command: string;
  resolve(body: Record<string, unknown>): void;
  reject(error: Error): void;
  cleanup(): void;
}

/** One DAP conversation. It never owns a process; the transport does. */
export class DapConnection {
  private seq = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Map<string, Set<DapEventListener>>();
  private readonly reverseHandlers = new Map<string, DapReverseHandler>();
  private readonly closeListeners = new Set<(error: Error) => void>();
  private closedError: Error | undefined;
  /** Set by the owner when the adapter supports the `cancel` request. */
  supportsCancel = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
  ) {
    const reader = new LspMessageReader(
      (message) => this.handleMessage(message),
      (error) => this.close(new DapClosedError(`Debug adapter protocol error: ${error.message}`)),
    );
    input.on("data", (chunk: Buffer) => reader.push(chunk));
    input.on("end", () => this.close(new DapClosedError("The debug adapter closed the connection")));
    input.on("error", (error: Error) => this.close(new DapClosedError(`Debug adapter connection failed: ${error.message}`)));
    output.on("error", () => undefined);
  }

  get closed(): boolean {
    return this.closedError !== undefined;
  }

  get closeReason(): Error | undefined {
    return this.closedError;
  }

  onEvent(event: string, listener: DapEventListener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  onReverseRequest(command: string, handler: DapReverseHandler): void {
    this.reverseHandlers.set(command, handler);
  }

  onClose(listener: (error: Error) => void): void {
    if (this.closedError) listener(this.closedError);
    else this.closeListeners.add(listener);
  }

  request(command: string, args: unknown, options: DapRequestOptions): Promise<Record<string, unknown>> {
    if (this.closedError) return Promise.reject(this.closedError);
    if (this.pending.size >= DAP_MAX_PENDING_REQUESTS) {
      return Promise.reject(new DapRequestError(command, `The debug adapter is busy (${DAP_MAX_PENDING_REQUESTS} requests pending)`));
    }
    if (options.signal?.aborted) return Promise.reject(new DapCancelledError(`${command} was cancelled`));
    if (options.timeoutMs <= 0) return Promise.reject(new DapTimeoutError(`${command} timed out`));
    const seq = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.abandon(seq);
        reject(new DapTimeoutError(`${command} timed out after ${Math.round(options.timeoutMs / 1000)} s`));
      }, options.timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        this.abandon(seq);
        reject(new DapCancelledError(`${command} was cancelled`));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(seq, {
        command,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      });
      this.write({ seq, type: "request", command, ...(args === undefined ? {} : { arguments: args }) });
    });
  }

  /** Resolves with the next event of that name (or undefined when the deadline passes first). */
  waitForEvent(event: string, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
    return new Promise((resolve) => {
      if (this.closedError || signal?.aborted || timeoutMs <= 0) {
        resolve(undefined);
        return;
      }
      const finish = (body: Record<string, unknown> | undefined) => {
        clearTimeout(timer);
        off();
        signal?.removeEventListener("abort", onAbort);
        this.closeListeners.delete(onClosed);
        resolve(body);
      };
      const off = this.onEvent(event, (body) => finish(body));
      const onAbort = () => finish(undefined);
      const onClosed = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.closeListeners.add(onClosed);
    });
  }

  /** Rejects every pending request; later requests fail with the same error. */
  close(error: Error): void {
    if (this.closedError) return;
    this.closedError = error;
    for (const [seq, pending] of this.pending) {
      this.pending.delete(seq);
      pending.cleanup();
      pending.reject(error);
    }
    for (const listener of this.closeListeners) listener(error);
    this.closeListeners.clear();
  }

  private handleMessage(message: unknown): void {
    if (!isRecord(message)) return;
    if (message.type === "response" && typeof message.request_seq === "number") {
      const pending = this.pending.get(message.request_seq);
      if (!pending) return;
      this.pending.delete(message.request_seq);
      pending.cleanup();
      if (message.success === true) {
        pending.resolve(isRecord(message.body) ? message.body : {});
      } else {
        const detail = readErrorMessage(message);
        pending.reject(new DapRequestError(pending.command, detail));
      }
      return;
    }
    if (message.type === "event" && typeof message.event === "string") {
      const body = isRecord(message.body) ? message.body : {};
      for (const listener of this.listeners.get(message.event) ?? []) listener(body);
      return;
    }
    if (message.type === "request" && typeof message.command === "string" && typeof message.seq === "number") {
      void this.answer(message.seq, message.command, isRecord(message.arguments) ? message.arguments : {});
    }
  }

  private async answer(requestSeq: number, command: string, args: Record<string, unknown>): Promise<void> {
    const handler = this.reverseHandlers.get(command);
    try {
      if (!handler) throw new Error(`Orvlet does not support the ${command} request`);
      const body = await handler(args);
      this.write({ seq: this.seq++, type: "response", request_seq: requestSeq, command, success: true, body: body ?? {} });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.write({ seq: this.seq++, type: "response", request_seq: requestSeq, command, success: false, message: text });
    }
  }

  private abandon(seq: number): void {
    const pending = this.pending.get(seq);
    if (!pending) return;
    this.pending.delete(seq);
    pending.cleanup();
    if (this.supportsCancel && !this.closedError) {
      this.write({ seq: this.seq++, type: "request", command: "cancel", arguments: { requestId: seq } });
    }
  }

  private write(message: Record<string, unknown>): void {
    if (this.closedError || this.output.destroyed || this.output.writableEnded) return;
    this.output.write(encodeLspMessage(message));
  }
}

function readErrorMessage(message: Record<string, unknown>): string {
  const body = isRecord(message.body) ? message.body : undefined;
  const error = body && isRecord(body.error) ? body.error : undefined;
  if (error && typeof error.format === "string") {
    const variables = isRecord(error.variables) ? error.variables : {};
    return error.format.replace(/\{(\w+)\}/gu, (_, key: string) => String(variables[key] ?? `{${key}}`));
  }
  return typeof message.message === "string" && message.message.length > 0 ? message.message : "request failed";
}
