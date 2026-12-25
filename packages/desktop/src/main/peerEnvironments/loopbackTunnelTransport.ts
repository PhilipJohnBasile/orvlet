/**
 * Pinned-TLS WebSocket dialer, bounded-backpressure TCP<->WS pipe, and loopback server helpers
 * for LoopbackTunnelManager (specs/preview-loopback-tunnel.md).
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, isIP, type Server, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import WebSocket, { type RawData } from "ws";
import { routeLabel } from "@orvlet/shared/peer-environments";
import {
  PREVIEW_TUNNEL_DISABLED_HEADER,
  PREVIEW_TUNNEL_PORT_REFUSED_HEADER,
  PREVIEW_TUNNEL_ROUTE,
} from "@orvlet/shared/preview-tunnel";
import { normalizeFingerprint } from "./peerRoutes.js";

export interface LoopbackTunnelPeerTarget {
  environmentId: string;
  environmentName: string;
  host: string;
  port: number;
  fingerprint: string;
  token: string;
}

export type LoopbackTunnelDialErrorCode =
  | "certificate-mismatch"
  | "port-refused"
  | "tunnel-disabled"
  | "unauthorized"
  | "forbidden"
  | "connect-failed";

export class LoopbackTunnelDialError extends Error {
  constructor(
    readonly code: LoopbackTunnelDialErrorCode,
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "LoopbackTunnelDialError";
  }
}

/**
 * Establishes TLS to the peer route, verifies its pinned SHA-256 certificate fingerprint BEFORE
 * writing any request bytes or Bearer token, and then upgrades `/api/preview/tunnel?port=<N>`.
 */
export function dialPinnedPreviewTunnel(input: {
  target: LoopbackTunnelPeerTarget;
  remotePort: number;
  timeoutMs: number;
}): Promise<WebSocket> {
  const { target, remotePort, timeoutMs } = input;
  const expectedFingerprint = normalizeFingerprint(target.fingerprint);
  return new Promise((resolve, reject) => {
    let settled = false;
    let tlsSocket: TLSSocket | null = null;
    let ws: WebSocket | null = null;

    const fail = (error: LoopbackTunnelDialError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.terminate();
      } catch {
        // Ignore teardown errors.
      }
      if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(new LoopbackTunnelDialError("connect-failed", "Timed out connecting to the remote preview tunnel."));
    }, timeoutMs);
    timer.unref?.();

    tlsSocket = tlsConnect({
      host: target.host,
      port: target.port,
      rejectUnauthorized: false,
      servername: isIP(target.host) ? undefined : target.host,
    });
    tlsSocket.setNoDelay(true);

    tlsSocket.once("error", (error: NodeJS.ErrnoException) => {
      fail(
        new LoopbackTunnelDialError(
          "connect-failed",
          error.code === "ECONNREFUSED"
            ? "The peer environment is not listening on that route."
            : error.message || "Could not connect to the peer environment.",
        ),
      );
    });

    tlsSocket.once("secureConnect", () => {
      if (settled || !tlsSocket) return;
      const rawCert = tlsSocket.getPeerCertificate().raw;
      const actualFingerprint = rawCert ? createHash("sha256").update(rawCert).digest("hex") : "";
      if (!actualFingerprint || actualFingerprint !== expectedFingerprint) {
        fail(
          new LoopbackTunnelDialError(
            "certificate-mismatch",
            "The peer environment presented a different certificate than the one you pinned.",
          ),
        );
        return;
      }

      const hostHeader = routeLabel(target);
      const url = `ws://${hostHeader}${PREVIEW_TUNNEL_ROUTE}?port=${remotePort}`;
      const verifiedSocket = tlsSocket;
      ws = new WebSocket(url, {
        createConnection: () => verifiedSocket,
        perMessageDeflate: false,
        handshakeTimeout: timeoutMs,
        headers: {
          host: hostHeader,
          authorization: `Bearer ${target.token}`,
        },
      });

      ws.once("unexpected-response", (_request, response) => {
        const status = response.statusCode ?? 0;
        if (response.headers[PREVIEW_TUNNEL_PORT_REFUSED_HEADER] !== undefined) {
          fail(
            new LoopbackTunnelDialError(
              "port-refused",
              `Nothing accepted a connection on remote port ${remotePort}.`,
              status,
            ),
          );
          return;
        }
        if (response.headers[PREVIEW_TUNNEL_DISABLED_HEADER] !== undefined) {
          fail(
            new LoopbackTunnelDialError(
              "tunnel-disabled",
              "The preview tunnel is turned off on the remote environment.",
              status,
            ),
          );
          return;
        }
        if (status === 401) {
          fail(new LoopbackTunnelDialError("unauthorized", "This device is no longer paired with the remote environment.", status));
          return;
        }
        if (status === 403) {
          fail(
            new LoopbackTunnelDialError(
              "forbidden",
              "This device does not have terminal:operate permission on the remote environment.",
              status,
            ),
          );
          return;
        }
        fail(new LoopbackTunnelDialError("connect-failed", `The remote environment answered HTTP ${status}.`, status));
      });

      ws.once("open", () => {
        if (settled || !ws) return;
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      });

      ws.on("error", (error: Error) => {
        if (!settled) {
          fail(new LoopbackTunnelDialError("connect-failed", error.message || "Preview tunnel connection failed."));
        }
      });
    });
  });
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function pipeLocalSocketWithWebSocket(
  localSocket: Socket,
  ws: WebSocket,
  highWaterMarkBytes: number,
  onDone: () => void,
): void {
  localSocket.setNoDelay(true);
  let closed = false;
  let localPaused = false;
  let wsPaused = false;
  const wsUnderlyingSocket = (ws as unknown as { _socket?: Socket })._socket;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    localSocket.off("drain", resumeWs);
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.close(1000);
      } catch {
        ws.terminate();
      }
    }
    if (!localSocket.destroyed) localSocket.destroy();
    onDone();
  };

  const resumeWs = () => {
    if (closed || !wsPaused) return;
    wsPaused = false;
    wsUnderlyingSocket?.resume();
  };

  localSocket.on("data", (chunk: Buffer) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    const shouldPause = ws.bufferedAmount + chunk.length >= highWaterMarkBytes;
    if (shouldPause && !localPaused) {
      localPaused = true;
      localSocket.pause();
    }
    ws.send(chunk, { binary: true }, (error) => {
      if (error) {
        cleanup();
        return;
      }
      if (localPaused && !closed && !localSocket.destroyed && ws.bufferedAmount < highWaterMarkBytes) {
        localPaused = false;
        localSocket.resume();
      }
    });
  });

  ws.on("message", (data: RawData) => {
    if (closed || localSocket.destroyed) return;
    const buffer = rawDataToBuffer(data);
    const written = localSocket.write(buffer);
    if (!wsPaused && localSocket.writableLength >= highWaterMarkBytes && wsUnderlyingSocket) {
      wsPaused = true;
      wsUnderlyingSocket.pause();
      if (!written || localSocket.writableNeedDrain) {
        localSocket.once("drain", resumeWs);
      } else {
        localSocket.write(Buffer.alloc(0), resumeWs);
      }
    }
  });

  ws.once("close", cleanup);
  ws.once("error", cleanup);
  localSocket.once("end", cleanup);
  localSocket.once("close", cleanup);
  localSocket.once("error", cleanup);
}

export function canListenOnHost(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    let settled = false;
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolve(available);
    };
    probe.once("error", (error: NodeJS.ErrnoException) => {
      // If IPv6 is unavailable on this host, nothing can shadow `localhost` over IPv6.
      if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") {
        finish(true);
        return;
      }
      finish(false);
    });
    probe.once("listening", () => {
      probe.close(() => finish(true));
    });
    probe.listen({ host, port, exclusive: true, ipv6Only: host.includes(":") });
  });
}

/**
 * Returns `true` when `::1:<port>` or `[::]:<port>` is already bound on this host, meaning an
 * IPv6 listener would shadow `localhost:<port>` even if `127.0.0.1:<port>` succeeds.
 */
export async function isPortServedOverIpv6(
  port: number,
  probeHost: (targetPort: number, host: string) => Promise<boolean> = canListenOnHost,
): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return false;
  const results = await Promise.all([probeHost(port, "::1"), probeHost(port, "::")]);
  return results.includes(false);
}

export function listenOnLoopback(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address !== "object") {
        reject(new Error("Could not determine local listener port."));
        return;
      }
      resolve(address.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host: "127.0.0.1", port, exclusive: true });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Probes whether `target` shares this computer's loopback interface by tunneling a random nonce
 * to a temporary `127.0.0.1:0` listener on this computer.
 */
export async function probeLoopbackShared(input: {
  target: LoopbackTunnelPeerTarget;
  connectTimeoutMs: number;
  probeTimeoutMs: number;
}): Promise<boolean> {
  const { target, connectTimeoutMs, probeTimeoutMs } = input;
  const nonce = Buffer.from(randomUUID(), "utf8");
  let resolveArrived!: (arrived: boolean) => void;
  const arrivedPromise = new Promise<boolean>((resolve) => {
    resolveArrived = resolve;
  });
  const probeSockets = new Set<Socket>();
  const probeServer = createServer((socket) => {
    probeSockets.add(socket);
    let received: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = received.length === 0 ? chunk : Buffer.concat([received, chunk]);
      if (received.length >= nonce.length) {
        if (received.subarray(0, nonce.length).equals(nonce)) resolveArrived(true);
        socket.destroy();
      }
    });
    socket.on("error", () => undefined);
    socket.once("close", () => probeSockets.delete(socket));
  });

  const probePort = await listenOnLoopback(probeServer, 0);
  let ws: WebSocket | null = null;
  try {
    try {
      ws = await dialPinnedPreviewTunnel({
        target,
        remotePort: probePort,
        timeoutMs: connectTimeoutMs,
      });
    } catch (error) {
      if (error instanceof LoopbackTunnelDialError && error.code === "port-refused") {
        return false;
      }
      throw error;
    }

    const activeWs = ws;
    const remoteClosed = new Promise<boolean>((resolve) => {
      activeWs.once("message", () => resolve(false));
      activeWs.once("close", () => resolve(false));
      activeWs.once("error", () => resolve(false));
    });
    const timeout = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), probeTimeoutMs);
      timer.unref?.();
    });

    activeWs.send(nonce, { binary: true });
    const result = await Promise.race([arrivedPromise, remoteClosed, timeout]);
    if (result === "timeout") {
      throw new Error(`Environment "${target.environmentName}" did not answer the loopback probe in time.`);
    }
    return result;
  } finally {
    try {
      ws?.terminate();
    } catch {
      // Ignore teardown errors.
    }
    for (const socket of probeSockets) socket.destroy();
    await closeServer(probeServer);
  }
}
