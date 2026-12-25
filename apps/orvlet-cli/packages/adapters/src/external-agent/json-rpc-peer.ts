// Newline-delimited JSON-RPC 2.0 peer for the ACP client side (specs/external-agents.md).
// Outgoing requests are correlated by a fresh numeric id; a late or unknown response is ignored.
// Incoming requests are dispatched concurrently so a permission prompt never blocks updates.

export type JsonRpcId = string | number;

export class JsonRpcResponseError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "JsonRpcResponseError";
  }
}

export class JsonRpcClosedError extends Error {
  constructor(message = "The connection is closed.") {
    super(message);
    this.name = "JsonRpcClosedError";
  }
}

export class JsonRpcTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`No answer to ${method}.`);
    this.name = "JsonRpcTimeoutError";
  }
}

export interface JsonRpcPeerHandlers {
  onRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
  /** Called for lines that are not valid JSON-RPC (length only; content is never logged). */
  onInvalidLine?(length: number): void;
  /** Accept lines without `"jsonrpc":"2.0"` (Codex app-server and Pi RPC omit it). */
  acceptMissingVersion?: boolean;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  remainingMs?: number;
  timerStartedAt?: number;
  timeoutPauses?: number;
}

const MAX_LINE_BYTES = 64 * 1024 * 1024;

export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private closed = false;
  private closeError: Error = new JsonRpcClosedError();

  constructor(
    private readonly write: (line: string) => void,
    private readonly handlers: JsonRpcPeerHandlers,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  /** Feeds raw stdout data (UTF-8 text). */
  receive(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES && !this.buffer.includes("\n")) {
      this.handlers.onInvalidLine?.(this.buffer.length);
      this.buffer = "";
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim()) this.receiveLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  /** Rejects every pending request with `error` and ignores later input. */
  close(error: Error = new JsonRpcClosedError()): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: unknown, options: { timeoutMs?: number } = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(this.closeError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const pending: Pending = { method, resolve, reject };
      if (options.timeoutMs && options.timeoutMs > 0) {
        pending.remainingMs = options.timeoutMs;
        this.armTimeout(id, pending);
      }
      this.pending.set(id, pending);
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Human input nested in a setup request suspends its deadline, not the setup operation itself. */
  pauseRequestTimeout(method: string): () => void {
    const paused = [...this.pending].filter(([, entry]) => entry.method === method && entry.remainingMs !== undefined);
    for (const [, entry] of paused) {
      if (!entry.timeoutPauses && entry.timer) {
        clearTimeout(entry.timer);
        entry.remainingMs = Math.max(1, entry.remainingMs! - (Date.now() - entry.timerStartedAt!));
        entry.timer = undefined;
      }
      entry.timeoutPauses = (entry.timeoutPauses ?? 0) + 1;
    }
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      for (const [id, entry] of paused) {
        entry.timeoutPauses = Math.max(0, (entry.timeoutPauses ?? 1) - 1);
        if (!entry.timeoutPauses && this.pending.get(id) === entry) this.armTimeout(id, entry);
      }
    };
  }

  private armTimeout(id: number, pending: Pending): void {
    pending.timerStartedAt = Date.now();
    pending.timer = setTimeout(() => {
      if (!this.pending.delete(id)) return;
      pending.reject(new JsonRpcTimeoutError(pending.method));
    }, pending.remainingMs);
    pending.timer.unref?.();
  }

  private send(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.close(error instanceof Error ? error : new JsonRpcClosedError());
    }
  }

  private receiveLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.handlers.onInvalidLine?.(line.length);
      return;
    }
    if (!isRecord(message) || (message.jsonrpc !== "2.0" && !(this.handlers.acceptMissingVersion && message.jsonrpc === undefined))) {
      this.handlers.onInvalidLine?.(line.length);
      return;
    }
    if (typeof message.method === "string") {
      if ("id" in message && isId(message.id)) this.dispatchRequest(message.method, message.params, message.id);
      else if (!("id" in message)) this.dispatchNotification(message.method, message.params);
      else this.handlers.onInvalidLine?.(line.length);
      return;
    }
    if ("id" in message && ("result" in message || "error" in message)) this.receiveResponse(message);
    else this.handlers.onInvalidLine?.(line.length);
  }

  private receiveResponse(message: Record<string, unknown>): void {
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (isRecord(message.error)) {
      const error = message.error;
      pending.reject(
        new JsonRpcResponseError(
          typeof error.code === "number" ? error.code : -32603,
          typeof error.message === "string" && error.message ? error.message : "The agent returned an error.",
          error.data,
        ),
      );
      return;
    }
    pending.resolve(message.result);
  }

  private dispatchNotification(method: string, params: unknown): void {
    try {
      this.handlers.onNotification(method, params);
    } catch {
      // A notification handler failure must not break the connection.
    }
  }

  private dispatchRequest(method: string, params: unknown, id: JsonRpcId): void {
    void this.handlers.onRequest(method, params, id).then(
      (result) => this.send({ jsonrpc: "2.0", id, result: result ?? null }),
      (error: unknown) =>
        this.send({
          jsonrpc: "2.0",
          id,
          error:
            error instanceof JsonRpcResponseError
              ? { code: error.code, message: error.message }
              : { code: -32603, message: "Internal error" },
        }),
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonRpcId {
  return (typeof value === "string" && value.length <= 256) || Number.isSafeInteger(value);
}
