/**
 * WebSocket upgrades for the Hono app on a Node HTTP server (specs/release-provenance-sbom.md,
 * "In-repo replacements"). Replaces the @hono/node-ws adapter.
 *
 * Every upgrade request first runs through the full Hono app (origin/host guard, token check, host
 * capability), exactly like a normal request. Only when the matched route is a `webSocketRoute` does
 * the socket complete the handshake; otherwise the client receives the app's status code and the
 * connection is closed.
 */
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Http2SecureServer, Http2Server } from "node:http2";
import type { Duplex } from "node:stream";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { WebSocketServer, type WebSocket } from "ws";

/** Reverse proxies (nginx, AWS ALB) often close idle sockets at 60 s; ping every 20 s (row 3302). */
export const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 20_000;

export interface NodeWebSocketUpgradeOptions {
  /** Heartbeat ping interval in ms; defaults to 20_000. Set 0 to disable. */
  heartbeatIntervalMs?: number;
}

/** Called once the handshake completes, with the request context the route matched. */
export type WebSocketOpenHandler = (ws: WebSocket, c: Context) => void;

export interface NodeWebSocketUpgrade {
  /** A route handler: on an upgrade request, accepts the socket and hands it to `onOpen`. */
  webSocketRoute(onOpen: WebSocketOpenHandler): MiddlewareHandler;
  /** Listens for HTTP upgrades on the server returned by `serve()`. */
  attach(server: Server | Http2Server | Http2SecureServer): void;
}

function attachSocketHeartbeat(ws: WebSocket, intervalMs: number): void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
  const timer = setInterval(() => {
    if (ws.readyState !== ws.OPEN) {
      clearInterval(timer);
      return;
    }
    try {
      ws.ping();
    } catch {
      clearInterval(timer);
    }
  }, intervalMs);
  timer.unref?.();
  const stop = () => clearInterval(timer);
  ws.once("close", stop);
  ws.once("error", stop);
}

function refuse(socket: Duplex, status: number) {
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

export function createNodeWebSocketUpgrade(
  app: Hono,
  onError: (error: unknown) => void = () => {},
  options: NodeWebSocketUpgradeOptions = {},
): NodeWebSocketUpgrade {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_INTERVAL_MS;
  const wss = new WebSocketServer({ noServer: true });
  // Keyed by the Node request of the upgrade, so an accepted route can only open its own socket.
  const accepted = new WeakMap<IncomingMessage, (ws: WebSocket) => void>();

  return {
    webSocketRoute(onOpen) {
      return async (c, next) => {
        const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
        if (c.req.header("upgrade")?.toLowerCase() !== "websocket" || !incoming) {
          await next();
          return;
        }
        accepted.set(incoming, (ws) => onOpen(ws, c));
        return c.body(null, 200);
      };
    },
    attach(server) {
      (server as Server).on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        void (async () => {
          const url = new URL(request.url ?? "/", "http://localhost");
          const headers = new Headers();
          for (const [key, value] of Object.entries(request.headers)) {
            if (value === undefined) continue;
            headers.append(key, Array.isArray(value) ? (value[0] ?? "") : value);
          }
          const response = await app.request(url, { headers }, { incoming: request, outgoing: undefined });
          const open = accepted.get(request);
          accepted.delete(request);
          if (!open) {
            refuse(socket, response.status);
            return;
          }
          wss.handleUpgrade(request, socket, head, (ws) => {
            // An unhandled 'error' event would end the process; a failed peer only closes its socket.
            ws.on("error", onError);
            attachSocketHeartbeat(ws, heartbeatIntervalMs);
            open(ws);
          });
        })().catch((error: unknown) => {
          onError(error);
          if (!socket.destroyed) refuse(socket, 500);
        });
      });
    },
  };
}
