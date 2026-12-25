// The local socket transport of `orvlet acp --listen` (specs/client-protocol-extensions.md, row 1816):
// a private Unix socket or a loopback WebSocket that serves the same protocol as stdio. It is off
// unless the user passes `--listen`. The transport only moves bytes and applies the network-level
// rules (loopback host, no browser origin, connection limit, probes); authentication and the protocol
// belong to the bootstrap host it hands each connection to.
import { rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { isAbsolute, resolve } from "node:path";
import type { AcpListenerFactory, AcpListenerHandle, AcpListenerHost } from "@orvlet/bootstrap";
import { claimSocketPath, listenPrivateSocket } from "../serve/socket-path.js";
import { acceptWebSocket, upgradeRefusal, writeHttpError } from "./websocket.js";

export type AcpListenAddress =
  | { kind: "unix"; path: string }
  | { kind: "ws"; host: "127.0.0.1"; port: number };

const BUSY_ERROR = {
  jsonrpc: "2.0",
  id: null,
  error: { code: -32001, message: "The server is busy; retry later.", data: { retryable: true, retryAfterMs: 1000 } },
} as const;

/** `unix:/absolute/path` or `ws://127.0.0.1:<port>` (port 0 picks a free one). Anything else is refused. */
export function parseListenAddress(value: string): AcpListenAddress {
  if (value.startsWith("unix:")) {
    const path = value.slice("unix:".length);
    if (!isAbsolute(path)) throw new Error("--listen unix:<path> needs an absolute socket path.");
    return { kind: "unix", path: resolve(path) };
  }
  const match = /^ws:\/\/(127\.0\.0\.1|localhost):(\d{1,5})$/u.exec(value);
  if (match) {
    const port = Number(match[2]);
    if (port > 65_535) throw new Error("--listen ws://127.0.0.1:<port>: the port must be 0 to 65535.");
    return { kind: "ws", host: "127.0.0.1", port };
  }
  throw new Error("--listen takes unix:<absolute path> or ws://127.0.0.1:<port>. Only a Unix socket and the loopback interface are supported.");
}

export interface ListeningInfo {
  address: string;
  port?: number;
}

/** True for a Host header that names this machine's loopback interface (anti DNS-rebinding). */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.split(":")[0]!;
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export function createAcpListenerFactory(
  address: AcpListenAddress,
  onListening?: (info: ListeningInfo) => void,
): AcpListenerFactory {
  return async (host) => (address.kind === "unix" ? listenUnix(address.path, host, onListening) : listenWebSocket(address.port, host, onListening));
}

async function listenUnix(path: string, host: AcpListenerHost, onListening?: (info: ListeningInfo) => void): Promise<AcpListenerHandle> {
  await claimSocketPath(path);
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const release = host.admit();
    if (!release) {
      socket.end(`${JSON.stringify(BUSY_ERROR)}\n`);
      return;
    }
    void host
      .serveConnection({ input: socket, output: socket })
      .catch(() => undefined)
      .finally(() => {
        release();
        socket.end();
      });
  });
  await listenPrivateSocket(server, path);
  onListening?.({ address: `unix:${path}` });
  return handleFor(server, sockets, () => rm(path, { force: true }));
}

async function listenWebSocket(port: number, host: AcpListenerHost, onListening?: (info: ListeningInfo) => void): Promise<AcpListenerHandle> {
  const sockets = new Set<Socket>();
  const server: HttpServer = createHttpServer((request, response) => answerProbe(request, response, host));
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => undefined);
    if (!isLoopbackHost(request.headers.host)) return writeHttpError(socket, 403, "Forbidden", JSON.stringify({ error: "Host must be a loopback name." }));
    // Browsers always send Origin on a WebSocket handshake; a page must never drive the agent.
    if (request.headers.origin !== undefined)
      return writeHttpError(socket, 403, "Forbidden", JSON.stringify({ error: "Browser-origin handshakes are rejected." }));
    const refusal = upgradeRefusal(request);
    if (refusal) return writeHttpError(socket, refusal.status, refusal.reason);
    const release = host.admit();
    if (!release) return writeHttpError(socket, 503, "Service Unavailable", JSON.stringify(BUSY_ERROR), { "Retry-After": "1" });
    const authorization = request.headers.authorization;
    const presentedToken = typeof authorization === "string" && /^Bearer\s+/iu.test(authorization) ? authorization.replace(/^Bearer\s+/iu, "").trim() : undefined;
    const peer = acceptWebSocket(request, socket, head);
    const input = new PassThrough();
    let pending = "";
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        pending += chunk.toString("utf8");
        let index: number;
        while ((index = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, index);
          pending = pending.slice(index + 1);
          if (line.trim()) peer.send(line);
        }
        callback();
      },
    });
    peer.onMessage((text) => {
      // One JSON-RPC message per line: fold a pretty-printed message onto a single line.
      let line = text;
      try {
        line = JSON.stringify(JSON.parse(text));
      } catch {
        line = text.replace(/\r?\n/gu, " ");
      }
      input.write(`${line}\n`);
    });
    peer.onClose(() => input.end());
    void host
      .serveConnection({ input, output, ...(presentedToken ? { presentedToken } : {}) })
      .catch(() => undefined)
      .finally(() => {
        release();
        peer.close(1000);
      });
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolveListen();
    });
  });
  const bound = server.address();
  const boundPort = typeof bound === "object" && bound ? bound.port : port;
  onListening?.({ address: `ws://127.0.0.1:${boundPort}`, port: boundPort });
  return handleFor(server, sockets, async () => undefined);
}

function handleFor(server: NetServer | HttpServer, sockets: Set<Socket>, cleanup: () => Promise<unknown>): AcpListenerHandle {
  const closed = new Promise<void>((resolveClosed) => server.once("close", () => resolveClosed()));
  let closing: Promise<void> | undefined;
  return {
    closed,
    close: () => {
      closing ??= (async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((done) => server.close(() => done()));
        await cleanup();
      })();
      return closing;
    },
  };
}

function answerProbe(request: IncomingMessage, response: ServerResponse, host: AcpListenerHost): void {
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  };
  if (!isLoopbackHost(request.headers.host)) return send(403, { error: "Host must be a loopback name." });
  if (request.method !== "GET") return send(405, { error: "Only GET probes are served here." });
  if (request.url === "/healthz") return send(200, { status: "ok" });
  if (request.url === "/readyz") return host.isReady() ? send(200, { status: "ready" }) : send(503, { status: "starting" });
  send(404, { error: "Not found." });
}
