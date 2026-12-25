import { WebSocket, type RawData } from "ws";

/**
 * Minimal Chrome DevTools Protocol client for the user's Chrome (specs/browser-use.md, "Your
 * Chrome"). One browser-level WebSocket with flattened target sessions; loopback only.
 */

export interface CdpEvent {
  method: string;
  params: unknown;
  sessionId?: string;
}

export interface CdpConnection {
  send(method: string, params?: unknown, sessionId?: string): Promise<unknown>;
  onEvent(listener: (event: CdpEvent) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): void;
  readonly closed: boolean;
}

const COMMAND_TIMEOUT_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 3_000;

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function validateDebuggingPort(port: unknown): number {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error("The remote debugging port must be a whole number from 1024 to 65535.");
  }
  return port;
}

/**
 * Reads `/json/version` of a Chrome listening on loopback and returns its browser WebSocket URL.
 * The URL must point back to the same loopback host and port.
 */
export async function discoverBrowserWebSocketUrl(
  port: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ webSocketDebuggerUrl: string; browser: string }> {
  validateDebuggingPort(port);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  let body: { webSocketDebuggerUrl?: unknown; Browser?: unknown };
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = (await response.json()) as typeof body;
  } catch {
    throw new Error(
      `No Chrome is accepting remote debugging on 127.0.0.1:${port}. Start Chrome with --remote-debugging-port=${port} first.`,
    );
  } finally {
    clearTimeout(timer);
  }
  const raw = typeof body.webSocketDebuggerUrl === "string" ? body.webSocketDebuggerUrl : "";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Chrome did not report a DevTools WebSocket address.");
  }
  if (
    parsed.protocol !== "ws:" ||
    !isLoopbackHost(parsed.hostname) ||
    Number(parsed.port) !== port ||
    !parsed.pathname.startsWith("/devtools/browser/")
  ) {
    throw new Error("Chrome reported a DevTools address that is not on this computer.");
  }
  return {
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}${parsed.pathname}`,
    browser: typeof body.Browser === "string" ? body.Browser : "Chrome",
  };
}

export function connectCdp(url: string): Promise<CdpConnection> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    let nextId = 1;
    let closed = false;
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
    >();
    const eventListeners = new Set<(event: CdpEvent) => void>();
    const closeListeners = new Set<() => void>();
    const finish = () => {
      if (closed) return;
      closed = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("The connection to Chrome closed."));
      }
      pending.clear();
      for (const listener of closeListeners) listener();
    };
    const connection: CdpConnection = {
      get closed() {
        return closed;
      },
      send(method, params, sessionId) {
        if (closed) return Promise.reject(new Error("The connection to Chrome is closed."));
        const id = nextId++;
        return new Promise((resolveCommand, rejectCommand) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rejectCommand(new Error(`Chrome did not answer ${method} in time.`));
          }, COMMAND_TIMEOUT_MS);
          pending.set(id, { resolve: resolveCommand, reject: rejectCommand, timer });
          socket.send(
            JSON.stringify({
              id,
              method,
              params: params ?? {},
              ...(sessionId ? { sessionId } : {}),
            }),
          );
        });
      },
      onEvent(listener) {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      close() {
        try {
          socket.close();
        } finally {
          finish();
        }
      },
    };
    socket.on("message", (data: RawData) => {
      let message: {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: unknown;
        sessionId?: string;
      };
      try {
        message = JSON.parse(data.toString()) as typeof message;
      } catch {
        return;
      }
      if (typeof message.id === "number") {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error)
          entry.reject(new Error(message.error.message ?? "Chrome refused the command."));
        else entry.resolve(message.result ?? {});
        return;
      }
      if (typeof message.method === "string") {
        const event: CdpEvent = {
          method: message.method,
          params: message.params,
          ...(message.sessionId ? { sessionId: message.sessionId } : {}),
        };
        for (const listener of eventListeners) listener(event);
      }
    });
    socket.once("open", () => resolve(connection));
    socket.once("error", (error) => {
      if (!closed && socket.readyState !== WebSocket.OPEN) reject(error);
      finish();
    });
    socket.once("close", finish);
  });
}
