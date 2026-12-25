// JSON-RPC 2.0 peer over newline-delimited JSON (the ACP stdio transport, specs/acp.md).
// Incoming requests are dispatched concurrently so a `session/cancel` can reach a running prompt.
// Outgoing requests (permission prompts) are correlated by a fresh numeric id; a late or unknown
// response is ignored.
import { createInterface } from "node:readline";
import { AcpError, AcpErrorCode } from "./protocol.js";

export type JsonRpcId = string | number;

export interface AcpRequestHandler {
  handleRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown>;
  handleNotification(method: string, params: unknown): void;
}

export interface AcpConnectionLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

/** JSON-RPC error code for "the server is busy, try again" (specs/client-protocol-extensions.md, row 1816). */
export const ACP_BUSY_ERROR_CODE = -32001;

export interface AcpConnectionLimits {
  /** Requests being handled at once; one more is answered with a retryable busy error, never dropped. */
  maxInFlight?: number;
  retryAfterMs?: number;
}

interface PendingOutgoing {
  resolve: (value: { result?: unknown; error?: { code: number; message: string } }) => void;
}

export class AcpConnection {
  private handler: AcpRequestHandler | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingOutgoing>();
  private closed = false;
  private closedResolve: (() => void) | undefined;
  private readonly closedPromise = new Promise<void>((resolve) => {
    this.closedResolve = resolve;
  });

  constructor(
    private readonly input: NodeJS.ReadableStream,
    private readonly output: NodeJS.WritableStream,
    private readonly logger?: AcpConnectionLogger,
    private readonly limits: AcpConnectionLimits = {},
  ) {}

  private inFlight = 0;

  start(handler: AcpRequestHandler): void {
    this.handler = handler;
    const lines = createInterface({ input: this.input, crlfDelay: Infinity });
    lines.on("line", (line) => this.receive(line));
    lines.on("close", () => this.close());
    this.input.on("error", () => this.close());
  }

  waitForClose(): Promise<void> {
    return this.closedPromise;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending)
      pending.resolve({ error: { code: AcpErrorCode.InternalError, message: "Connection closed" } });
    this.pending.clear();
    this.closedResolve?.();
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  /**
   * Sends a request to the client. Never rejects: a closed connection, an error response or the
   * abort signal all resolve with an `error` so callers can fail closed.
   */
  request(
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
    if (this.closed)
      return Promise.resolve({
        error: { code: AcpErrorCode.InternalError, message: "Connection closed" },
      });
    const id = this.nextId++;
    return new Promise((resolve) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        this.notify("$/cancel_request", { requestId: id });
        resolve({ error: { code: AcpErrorCode.RequestCancelled, message: "Request cancelled" } });
      };
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
      });
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.output.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.logger?.warn("ACP output write failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.close();
    }
  }

  private sendError(id: JsonRpcId | null, error: AcpError): void {
    this.write({
      jsonrpc: "2.0",
      id,
      error: {
        code: error.code,
        message: error.message,
        ...(error.data === undefined ? {} : { data: error.data }),
      },
    });
  }

  private receive(line: string): void {
    if (line.trim().length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.sendError(null, new AcpError(AcpErrorCode.ParseError, "Parse error"));
      return;
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0") {
      this.sendError(
        isRecord(message) && isId(message.id) ? message.id : null,
        new AcpError(AcpErrorCode.InvalidRequest, "Invalid request: not a JSON-RPC 2.0 message"),
      );
      return;
    }
    const hasId = "id" in message;
    if (typeof message.method === "string") {
      if (!hasId) {
        this.dispatchNotification(message.method, message.params);
        return;
      }
      if (!isId(message.id)) {
        this.sendError(null, new AcpError(AcpErrorCode.InvalidRequest, "Invalid request id"));
        return;
      }
      this.dispatchRequest(message.method, message.params, message.id);
      return;
    }
    if (hasId && ("result" in message || "error" in message)) {
      this.receiveResponse(message);
      return;
    }
    this.sendError(
      hasId && isId(message.id) ? message.id : null,
      new AcpError(AcpErrorCode.InvalidRequest, "Invalid request"),
    );
  }

  private receiveResponse(message: Record<string, unknown>): void {
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const error = isRecord(message.error) ? message.error : undefined;
    pending.resolve(
      error
        ? {
            error: {
              code: typeof error.code === "number" ? error.code : AcpErrorCode.InternalError,
              message: typeof error.message === "string" ? error.message : "Client error",
            },
          }
        : { result: message.result },
    );
  }

  private dispatchNotification(method: string, params: unknown): void {
    try {
      this.handler?.handleNotification(method, params);
    } catch (error) {
      this.logger?.warn("ACP notification failed", {
        method,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private dispatchRequest(method: string, params: unknown, id: JsonRpcId): void {
    const handler = this.handler;
    if (!handler) return;
    if (this.limits.maxInFlight !== undefined && this.inFlight >= this.limits.maxInFlight) {
      this.sendError(
        id,
        new AcpError(ACP_BUSY_ERROR_CODE, "The server is busy; retry the request.", {
          retryable: true,
          retryAfterMs: this.limits.retryAfterMs ?? 1000,
        }),
      );
      return;
    }
    this.inFlight += 1;
    void (async () => {
      try {
        const result = await handler.handleRequest(method, params, id);
        this.write({ jsonrpc: "2.0", id, result: result ?? null });
      } catch (error) {
        this.sendError(
          id,
          error instanceof AcpError
            ? error
            : new AcpError(
                AcpErrorCode.InternalError,
                error instanceof Error && error.message ? error.message : "Internal error",
              ),
        );
      } finally {
        this.inFlight -= 1;
      }
    })();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonRpcId {
  return (typeof value === "string" && value.length <= 256) || Number.isSafeInteger(value);
}
