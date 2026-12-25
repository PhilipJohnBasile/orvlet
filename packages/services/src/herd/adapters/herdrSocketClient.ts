// NDJSON client for one herdr socket connection (specs/herdr-integration.md). Requests are correlated
// by id and time out; every response and pushed line is validated with the shared herdr schemas.
// A malformed or oversized line, or a response to an unknown id, closes the connection.
import { createConnection, type Socket } from "node:net";
import {
  encodeHerdrRequest,
  HERDR_MAX_LINE_BYTES,
  herdrErrorSchema,
  herdrPushedEventSchema,
  herdrResponseSchema,
  herdrResultSchemas,
  type HerdrMethod,
  type HerdrPushedEvent,
} from "@orvlet/shared/herdr-protocol";

export class HerdrRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HerdrRequestError";
  }
}

import type { HerdrConnection } from "../app/ports.js";

export type { HerdrConnection };

interface Pending {
  method: HerdrMethod;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** The error body of a response, or null for a success response. */
function responseError(data: Record<string, unknown>): { code: string; message: string } | null {
  if (!("error" in data)) return null;
  const parsed = herdrErrorSchema.safeParse(data.error);
  return parsed.success
    ? { code: parsed.data.code, message: parsed.data.message }
    : { code: "protocol_error", message: "herdr sent a malformed error." };
}

interface SocketOptions {
  connectTimeoutMs?: number;
  createSocket?: (path: string) => Socket;
}

/**
 * A connection to a herdr server. herdr answers one request per socket connection and then closes it;
 * only an `events.subscribe` connection stays open and pushes events. So every request opens its own
 * short connection, and the first `events.subscribe` opens the one long-lived connection.
 */
export async function connectHerdrSocket(socketPath: string, options: SocketOptions = {}): Promise<HerdrConnection> {
  const eventListeners: Array<(event: HerdrPushedEvent) => void> = [];
  const closeListeners: Array<(reason: { code: string; message: string }) => void> = [];
  let subscription: HerdrConnection | null = null;
  let closed = false;
  return {
    async request(method, params = {}, requestOptions = {}) {
      if (closed) throw new HerdrRequestError("closed", "The herdr connection was closed.");
      if (method === "events.subscribe") {
        if (!subscription) {
          subscription = await openHerdrLineConnection(socketPath, options);
          subscription.onEvent((event) => {
            for (const listener of eventListeners) listener(event);
          });
          subscription.onClose((reason) => {
            for (const listener of closeListeners) listener(reason);
          });
        }
        return subscription.request(method, params, requestOptions);
      }
      const once = await openHerdrLineConnection(socketPath, options);
      try {
        return await once.request(method, params, requestOptions);
      } finally {
        once.close();
      }
    },
    onEvent: (listener) => void eventListeners.push(listener),
    onClose: (listener) => void closeListeners.push(listener),
    close() {
      closed = true;
      subscription?.close();
    },
  };
}

/** One newline-delimited JSON socket connection with id correlation (exported for tests). */
export function openHerdrLineConnection(socketPath: string, options: SocketOptions = {}): Promise<HerdrConnection> {
  return new Promise((resolveConnect, rejectConnect) => {
    const socket = (options.createSocket ?? ((path) => createConnection(path)))(socketPath);
    const pending = new Map<string, Pending>();
    const eventListeners: Array<(event: HerdrPushedEvent) => void> = [];
    const closeListeners: Array<(reason: { code: string; message: string }) => void> = [];
    let buffer = Buffer.alloc(0);
    let nextId = 1;
    let closed = false;
    let connected = false;

    const finish = (reason: { code: string; message: string }) => {
      if (closed) return;
      closed = true;
      socket.destroy();
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new HerdrRequestError(reason.code, reason.message));
      }
      pending.clear();
      if (!connected) rejectConnect(new HerdrRequestError(reason.code, reason.message));
      for (const listener of closeListeners) listener(reason);
    };

    const handleLine = (line: string) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        finish({ code: "protocol_error", message: "herdr sent a line that is not JSON." });
        return;
      }
      if (value && typeof value === "object" && "event" in value && !("id" in value)) {
        const event = herdrPushedEventSchema.safeParse(value);
        if (event.success) for (const listener of eventListeners) listener(event.data);
        return;
      }
      const response = herdrResponseSchema.safeParse(value);
      if (!response.success) {
        finish({ code: "protocol_error", message: "herdr sent a response Orvlet does not understand." });
        return;
      }
      const error = responseError(response.data);
      const entry = pending.get(response.data.id);
      if (!entry) {
        // events_lost arrives with the subscription's id after its request completed.
        if (error) {
          finish(error);
        } else {
          finish({ code: "protocol_error", message: "herdr answered a request Orvlet did not send." });
        }
        return;
      }
      pending.delete(response.data.id);
      clearTimeout(entry.timer);
      if (error) {
        entry.reject(new HerdrRequestError(error.code, error.message));
        return;
      }
      const result = herdrResultSchemas[entry.method].safeParse((response.data as { result?: unknown }).result);
      if (!result.success) {
        entry.reject(new HerdrRequestError("protocol_error", `herdr's ${entry.method} result did not match the expected shape.`));
        return;
      }
      entry.resolve(result.data);
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let newline = buffer.indexOf(0x0a);
      while (newline >= 0) {
        const line = buffer.subarray(0, newline).toString("utf8").trim();
        buffer = buffer.subarray(newline + 1);
        if (line) handleLine(line);
        if (closed) return;
        newline = buffer.indexOf(0x0a);
      }
      if (buffer.length > HERDR_MAX_LINE_BYTES) finish({ code: "protocol_error", message: "herdr sent a line that is too long." });
    });
    socket.on("error", (error: NodeJS.ErrnoException) => finish({ code: error.code ?? "socket_error", message: "The herdr socket could not be used." }));
    socket.on("close", () => finish({ code: "closed", message: "herdr closed the connection." }));
    const connectTimer = setTimeout(
      () => finish({ code: "timeout", message: "herdr did not accept the connection in time." }),
      options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    socket.once("connect", () => {
      clearTimeout(connectTimer);
      connected = true;
      resolveConnect({
        request(method, params = {}, requestOptions = {}) {
          if (closed) return Promise.reject(new HerdrRequestError("closed", "herdr closed the connection."));
          const id = `orvlet_${nextId++}`;
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new HerdrRequestError("timeout", `herdr did not answer ${method} in time.`));
            }, requestOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS);
            pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
            socket.write(encodeHerdrRequest(id, method, params));
          });
        },
        onEvent: (listener) => void eventListeners.push(listener),
        onClose: (listener) => void closeListeners.push(listener),
        close: () => finish({ code: "closed", message: "Closed by Orvlet." }),
      });
    });
  });
}
