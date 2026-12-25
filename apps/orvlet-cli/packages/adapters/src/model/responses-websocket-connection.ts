// One outbound Responses WebSocket (specs/openai-responses-websocket.md, "Connection"). It opens
// with the request's own credential headers, sends `response.create` messages one at a time and
// yields each server event of the running response in order. Events of named lanes (`stream_id`)
// are never requested and are ignored; a repeated `sequence_number` is dropped. The connection never
// reconnects by itself: a close ends the running response with an error and the caller decides.
import { WebSocket } from "undici";

/** The socket surface this module uses; tests may pass another implementation. */
export interface ResponsesSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: unknown) => void): void;
}

export type ResponsesSocketFactory = (url: string, headers: Record<string, string>) => ResponsesSocket;

export const defaultResponsesSocketFactory: ResponsesSocketFactory = (url, headers) =>
  new WebSocket(url, { headers }) as unknown as ResponsesSocket;

const OPEN = 1;
const CLOSED = 3;

export type ResponsesSocketEvent = Record<string, unknown> & { readonly type: string };

export class ResponsesWebSocketClosedError extends Error {
  constructor(
    readonly code: number | undefined,
    readonly reason: string,
  ) {
    super(
      `The Responses WebSocket closed${code === undefined ? "" : ` (${code}${reason ? ` ${reason}` : ""})`} before the response finished.`,
    );
    this.name = "ResponsesWebSocketClosedError";
  }
}

const TERMINAL_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete", "error"]);

export class ResponsesWebSocketConnection {
  readonly openedAt: number;
  private readonly socket: ResponsesSocket;
  private readonly opened: Promise<void>;
  private queue: ResponsesSocketEvent[] = [];
  private waiter: (() => void) | undefined;
  private closedWith: ResponsesWebSocketClosedError | undefined;
  private running = false;
  private lastSequence: number | undefined;
  /** Duplicate events dropped on this connection (for diagnostics and tests). */
  duplicatesDropped = 0;

  constructor(url: string, headers: Record<string, string>, factory: ResponsesSocketFactory, now: () => number) {
    this.openedAt = now();
    this.socket = factory(url, headers);
    this.opened = new Promise<void>((resolve, reject) => {
      this.socket.addEventListener("open", () => resolve());
      this.socket.addEventListener("error", (event) => {
        const message = (event as { message?: unknown; error?: { message?: unknown } } | undefined)?.error?.message ??
          (event as { message?: unknown } | undefined)?.message;
        if (this.socket.readyState !== OPEN) reject(new Error(`The Responses WebSocket could not be opened${typeof message === "string" && message ? `: ${message}` : "."}`));
      });
      this.socket.addEventListener("close", (event) => {
        const { code, reason } = (event ?? {}) as { code?: number; reason?: string };
        this.closedWith = new ResponsesWebSocketClosedError(code, typeof reason === "string" ? reason : "");
        reject(this.closedWith);
        this.wake();
      });
    });
    // A rejection nobody awaited yet (a close before the first send) is not an unhandled error.
    this.opened.catch(() => undefined);
    this.socket.addEventListener("message", (event) => this.receive((event as { data?: unknown }).data));
  }

  get busy(): boolean {
    return this.running;
  }

  get closed(): boolean {
    return this.closedWith !== undefined || this.socket.readyState === CLOSED;
  }

  /** Sends one `response.create` and yields its events up to and including the terminal one. */
  async *create(body: Record<string, unknown>, signal?: AbortSignal): AsyncGenerator<ResponsesSocketEvent> {
    if (this.running) throw new Error("A response is already running on this Responses WebSocket.");
    this.running = true;
    this.lastSequence = undefined;
    const onAbort = () => this.close(1000, "cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.opened;
      if (signal?.aborted) throw abortError(signal);
      this.socket.send(JSON.stringify({ type: "response.create", ...body }));
      while (true) {
        const event = await this.next(signal);
        yield event;
        if (TERMINAL_EVENTS.has(event.type)) return;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.running = false;
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.socket.readyState === CLOSED) return;
    try {
      this.socket.close(code, reason);
    } catch {
      // Already closing.
    }
  }

  private async next(signal?: AbortSignal): Promise<ResponsesSocketEvent> {
    while (true) {
      if (signal?.aborted) throw abortError(signal);
      const event = this.queue.shift();
      if (event) return event;
      if (this.closedWith) throw this.closedWith;
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }

  private receive(data: unknown): void {
    if (typeof data !== "string") return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (!event || typeof event !== "object" || typeof (event as { type?: unknown }).type !== "string") return;
    const record = event as ResponsesSocketEvent;
    // Orvlet uses only the default lane; a named lane's event is not part of this response.
    if (record.stream_id !== undefined) return;
    const sequence = record.sequence_number;
    if (typeof sequence === "number") {
      if (this.lastSequence !== undefined && sequence <= this.lastSequence) {
        this.duplicatesDropped += 1;
        return;
      }
      this.lastSequence = sequence;
    }
    this.queue.push(record);
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("The request was cancelled.");
  error.name = "AbortError";
  return error;
}
