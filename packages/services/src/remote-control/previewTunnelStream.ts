/**
 * Loopback TCP dialing, bidirectional WS<->TCP stream bridging, and bounded write-buffer
 * backpressure helpers for PreviewTunnelServer (specs/preview-loopback-tunnel.md).
 */
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  encodeWebSocketCloseFrame,
  encodeWebSocketFrame,
  WebSocketFrameDecoder,
  writeWebSocketUpgradeAccept,
  WS_OPCODE_BINARY,
  WS_OPCODE_PONG,
} from "./previewTunnelWs.js";

export interface PreviewTunnelBackpressureEvent {
  direction: "upstream-to-client" | "client-to-upstream";
  action: "pause" | "resume";
  bufferedBytes: number;
}

export interface ActiveTunnelHandle {
  readonly deviceId: string;
  terminate(code?: number, reason?: string): void;
}

export function defaultDialLoopback(
  host: "127.0.0.1" | "::1",
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let settled = false;
    const socket = netConnect({ host, port });
    socket.setNoDelay(true);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(new Error("aborted"));
    const onError = (error: Error) => fail(error);
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const timer = setTimeout(() => fail(new Error("connect-timeout")), timeoutMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

export function applyBackpressure(input: {
  source: Duplex;
  target: Duplex;
  written: boolean;
  highWaterMarkBytes: number;
  direction: "upstream-to-client" | "client-to-upstream";
  onBackpressure?: (event: PreviewTunnelBackpressureEvent) => void;
  pausedRef: { paused: boolean };
  onCleanupRegister: (fn: () => void) => void;
}): void {
  const { source, target, written, highWaterMarkBytes, direction, onBackpressure, pausedRef, onCleanupRegister } = input;
  const bufferedBytes = target.writableLength;
  if (pausedRef.paused || bufferedBytes < highWaterMarkBytes || target.destroyed || source.destroyed) {
    return;
  }
  pausedRef.paused = true;
  source.pause();
  onBackpressure?.({ direction, action: "pause", bufferedBytes });

  let settled = false;
  const resume = () => {
    if (settled) return;
    settled = true;
    target.off("drain", resume);
    target.off("close", resume);
    target.off("error", resume);
    pausedRef.paused = false;
    if (!source.destroyed && !target.destroyed) {
      onBackpressure?.({ direction, action: "resume", bufferedBytes: target.writableLength });
      source.resume();
    }
  };
  onCleanupRegister(() => {
    settled = true;
    target.off("drain", resume);
    target.off("close", resume);
    target.off("error", resume);
  });

  if (!written || target.writableNeedDrain) {
    target.once("drain", resume);
    target.once("close", resume);
    target.once("error", resume);
  } else {
    // Handles custom test high-water marks smaller than the socket's internal 16 KiB watermark.
    target.write(Buffer.alloc(0), resume);
    target.once("close", resume);
    target.once("error", resume);
  }
}

export function bridgeUpgradedTunnelStream(input: {
  deviceId: string;
  deviceName: string;
  port: number;
  wsKey: string;
  clientSocket: Duplex;
  upstream: Socket;
  head: Buffer;
  deviceSignal: AbortSignal;
  shutdownSignal: AbortSignal;
  highWaterMarkBytes: number;
  onBackpressure?: (event: PreviewTunnelBackpressureEvent) => void;
  logger?: { info: (...args: unknown[]) => void };
  onOpened: (handle: ActiveTunnelHandle) => void;
  onClosed: (handle: ActiveTunnelHandle) => void;
}): void {
  const {
    deviceId,
    deviceName,
    port,
    wsKey,
    clientSocket,
    upstream,
    head,
    deviceSignal,
    shutdownSignal,
    highWaterMarkBytes,
    onBackpressure,
    logger,
    onOpened,
    onClosed,
  } = input;

  if ("setNoDelay" in clientSocket && typeof (clientSocket as Socket).setNoDelay === "function") {
    (clientSocket as Socket).setNoDelay(true);
  }
  writeWebSocketUpgradeAccept(clientSocket, wsKey);

  let closed = false;
  const drainCleanups: Array<() => void> = [];
  const upstreamPaused = { paused: false };
  const clientPaused = { paused: false };

  const cleanup = (closeCode?: number, closeReason?: string) => {
    if (closed) return;
    closed = true;
    deviceSignal.removeEventListener("abort", onAbort);
    shutdownSignal.removeEventListener("abort", onAbort);
    for (const fn of drainCleanups) fn();
    drainCleanups.length = 0;
    if (closeCode !== undefined && !clientSocket.destroyed && clientSocket.writable) {
      try {
        clientSocket.write(encodeWebSocketCloseFrame(closeCode, closeReason ?? ""));
      } catch {
        // Ignore write errors during teardown.
      }
    }
    if (!upstream.destroyed) upstream.destroy();
    if (!clientSocket.destroyed) clientSocket.destroy();
    onClosed(handle);
  };

  const handle: ActiveTunnelHandle = {
    deviceId,
    terminate: (code = 1001, reason = "Tunnel closed.") => cleanup(code, reason),
  };
  const onAbort = () => cleanup(1008, "Session ended.");

  onOpened(handle);
  logger?.info(`[preview-tunnel] opened device=${deviceName} port=${port}`);

  deviceSignal.addEventListener("abort", onAbort, { once: true });
  shutdownSignal.addEventListener("abort", onAbort, { once: true });

  const decoder = new WebSocketFrameDecoder({
    onData: (payload) => {
      if (closed || upstream.destroyed) return;
      const written = upstream.write(payload);
      applyBackpressure({
        source: clientSocket,
        target: upstream,
        written,
        highWaterMarkBytes,
        direction: "client-to-upstream",
        onBackpressure,
        pausedRef: clientPaused,
        onCleanupRegister: (fn) => drainCleanups.push(fn),
      });
    },
    onPing: (payload) => {
      if (!closed && !clientSocket.destroyed && clientSocket.writable) {
        clientSocket.write(encodeWebSocketFrame(WS_OPCODE_PONG, payload));
      }
    },
    onClose: (code, reason) => cleanup(code >= 1000 && code < 5000 ? code : 1000, reason),
    onProtocolError: (code, reason) => cleanup(code, reason),
  });

  upstream.on("data", (chunk: Buffer) => {
    if (closed || clientSocket.destroyed) return;
    const written = clientSocket.write(encodeWebSocketFrame(WS_OPCODE_BINARY, chunk));
    applyBackpressure({
      source: upstream,
      target: clientSocket,
      written,
      highWaterMarkBytes,
      direction: "upstream-to-client",
      onBackpressure,
      pausedRef: upstreamPaused,
      onCleanupRegister: (fn) => drainCleanups.push(fn),
    });
  });

  upstream.on("end", () => cleanup(1000, "Upstream closed."));
  upstream.on("close", () => cleanup());
  upstream.on("error", () => cleanup(1011, "Upstream error."));
  clientSocket.on("data", (chunk: Buffer) => {
    if (!closed) decoder.push(chunk);
  });
  clientSocket.on("end", () => cleanup());
  clientSocket.on("close", () => cleanup());
  clientSocket.on("error", () => cleanup());

  if (head.length > 0 && !closed) {
    decoder.push(head);
  }
}
