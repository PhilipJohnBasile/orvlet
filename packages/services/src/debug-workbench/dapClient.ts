// A DAP client over any message endpoint (specs/debug-workbench.md, "Session lifecycle"). The
// endpoint is either a stdio adapter process or the built-in Node adapter in this process; the
// client never owns a process.

export type DapMessage = Record<string, unknown>;

/** Both directions of one DAP conversation. */
export interface DapEndpoint {
  send(message: DapMessage): void;
  onMessage(listener: (message: DapMessage) => void): void;
  /** Called once when the endpoint can no longer carry messages. */
  onClose(listener: (reason: string) => void): void;
  /** Ends the adapter (and the program it launched) for good. */
  dispose(): Promise<void>;
}

export const DAP_MAX_PENDING = 32;

export class DapRequestError extends Error {
  override name = "DapRequestError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Pending {
  command: string;
  resolve(body: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class DapClient {
  private seq = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly eventListeners = new Set<(event: string, body: Record<string, unknown>) => void>();
  private closedReason: string | null = null;
  private readonly closeListeners = new Set<(reason: string) => void>();

  constructor(private readonly endpoint: DapEndpoint) {
    endpoint.onMessage((message) => this.handle(message));
    endpoint.onClose((reason) => this.close(reason));
  }

  get closed(): boolean {
    return this.closedReason !== null;
  }

  onEvent(listener: (event: string, body: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): void {
    if (this.closedReason !== null) listener(this.closedReason);
    else this.closeListeners.add(listener);
  }

  request(command: string, args: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.closedReason !== null) return Promise.reject(new DapRequestError(this.closedReason));
    if (this.pending.size >= DAP_MAX_PENDING) return Promise.reject(new DapRequestError("The debugger is busy. Try again in a moment."));
    const seq = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new DapRequestError(`The debugger did not answer ${command} within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(seq, { command, resolve, reject, timer });
      this.endpoint.send({ seq, type: "request", command, ...(args === undefined ? {} : { arguments: args }) });
    });
  }

  /** The next event of that name, or null at the deadline or when the connection closes. */
  waitForEvent(event: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      if (this.closedReason !== null) {
        resolve(null);
        return;
      }
      const finish = (body: Record<string, unknown> | null) => {
        clearTimeout(timer);
        off();
        this.closeListeners.delete(onClosed);
        resolve(body);
      };
      const off = this.onEvent((name, body) => {
        if (name === event) finish(body);
      });
      const onClosed = () => finish(null);
      this.closeListeners.add(onClosed);
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
    });
  }

  close(reason: string): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    for (const [seq, pending] of this.pending) {
      this.pending.delete(seq);
      clearTimeout(pending.timer);
      pending.reject(new DapRequestError(reason));
    }
    for (const listener of this.closeListeners) listener(reason);
    this.closeListeners.clear();
  }

  private handle(message: DapMessage): void {
    if (message.type === "response" && typeof message.request_seq === "number") {
      const pending = this.pending.get(message.request_seq);
      if (!pending) return;
      this.pending.delete(message.request_seq);
      clearTimeout(pending.timer);
      if (message.success === true) pending.resolve(isRecord(message.body) ? message.body : {});
      else pending.reject(new DapRequestError(readErrorMessage(message, pending.command)));
      return;
    }
    if (message.type === "event" && typeof message.event === "string") {
      const body = isRecord(message.body) ? message.body : {};
      for (const listener of this.eventListeners) listener(message.event, body);
      return;
    }
    if (message.type === "request" && typeof message.seq === "number" && typeof message.command === "string") {
      // runInTerminal, startDebugging and anything else: not offered by the workbench.
      this.endpoint.send({
        seq: this.seq++,
        type: "response",
        request_seq: message.seq,
        command: message.command,
        success: false,
        message: `Orvlet does not support the ${message.command} request.`,
      });
    }
  }
}

function readErrorMessage(message: DapMessage, command: string): string {
  const body = isRecord(message.body) ? message.body : undefined;
  const error = body && isRecord(body.error) ? body.error : undefined;
  if (error && typeof error.format === "string") {
    const variables = isRecord(error.variables) ? error.variables : {};
    return error.format.replace(/\{(\w+)\}/gu, (_match, key: string) => String(variables[key] ?? `{${key}}`));
  }
  return typeof message.message === "string" && message.message.length > 0 ? message.message : `${command} failed`;
}
