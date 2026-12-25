/**
 * Desktop-side local loopback listener & preview session router for saved peer environments
 * (specs/preview-loopback-tunnel.md).
 *
 * Runs strictly over Orvlet's pinned-certificate HTTPS peer transport (`GET /api/preview/tunnel?port=<N>`).
 * Verifies the host certificate SHA-256 fingerprint BEFORE sending any HTTP upgrade or Bearer token.
 * Supports:
 *   1. Explicit port forwarding (`127.0.0.1:<localPort>` -> remote peer loopback `<remotePort>`).
 *   2. Mapping remote peer loopback preview URLs onto local ephemeral loopback ports.
 *   3. Native Electron preview session loopback routing via a local SOCKS5 proxy
 *      (preserving original `localhost:<remotePort>` origin, HMR WebSockets, and 60fps scrolling).
 */
import { createServer, type Server, type Socket } from "node:net";
import type WebSocket from "ws";
import {
  extractLoopbackPreviewPort,
  isValidTunnelPort,
  PREVIEW_TUNNEL_CONNECT_TIMEOUT_MS,
  PREVIEW_TUNNEL_MAX_FORWARD_CONNECTIONS,
  PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES,
  rewriteLoopbackPreviewUrl,
  type MapPeerPreviewUrlResult,
  type PeerPortForward,
} from "@orvlet/shared/preview-tunnel";
import {
  connectionOwnerFromLsofOutput,
  connectionOwnerFromProcTables,
  defaultVerifyLocalOwner,
  parseSocks5Connect,
  readSocks5Handshake,
  SOCKS_REPLY_FAILURE,
  SOCKS_REPLY_SUCCEEDED,
  socksReplyBuffer,
  verifyLocalOwnerOnDarwin,
  type SocksConnectResult,
} from "./loopbackTunnelSocks.js";
import {
  canListenOnHost,
  closeServer,
  dialPinnedPreviewTunnel,
  isPortServedOverIpv6,
  listenOnLoopback,
  LoopbackTunnelDialError,
  pipeLocalSocketWithWebSocket,
  probeLoopbackShared,
  type LoopbackTunnelDialErrorCode,
  type LoopbackTunnelPeerTarget,
} from "./loopbackTunnelTransport.js";

export {
  canListenOnHost,
  connectionOwnerFromLsofOutput,
  connectionOwnerFromProcTables,
  dialPinnedPreviewTunnel,
  isPortServedOverIpv6,
  LoopbackTunnelDialError,
  parseSocks5Connect,
  verifyLocalOwnerOnDarwin,
};
export type { LoopbackTunnelDialErrorCode, LoopbackTunnelPeerTarget, SocksConnectResult };

const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const UNSPECIFIED_ADDRESS_URLS = ["http", "https", "ws", "wss"].flatMap((scheme) => [
  `${scheme}://0.0.0.0/*`,
  `${scheme}://[::]/*`,
]);

export interface PreviewSessionProxyLike {
  setProxy(config: { mode: "system" } | { mode: "fixed_servers"; proxyRules: string; proxyBypassRules: string }): Promise<void>;
  closeAllConnections(): Promise<void>;
  webRequest: {
    onBeforeRequest(
      filter: { urls: string[] } | null,
      listener?: (
        details: { url: string },
        callback: (response: { cancel?: boolean; redirectURL?: string }) => void,
      ) => void,
    ): void;
  };
}

export interface LoopbackTunnelManagerDeps {
  resolveTarget(environmentId: string): LoopbackTunnelPeerTarget | null;
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  now?: () => number;
  onForwardsChanged?: (forwards: PeerPortForward[]) => void;
  connectTimeoutMs?: number;
  probeTimeoutMs?: number;
  highWaterMarkBytes?: number;
  maxForwardConnections?: number;
  /**
   * Default `false`: refuses forwarding a peer environment that shares this machine's loopback.
   * Enable explicitly in local loopback integration tests where both ends run on `127.0.0.1`.
   */
  allowSameMachineLoopback?: boolean;
  /** Optional override for local OS UID ownership check (defaults to `/proc/net/tcp*` check on Linux). */
  verifyLocalOwner?: (socket: Socket) => Promise<boolean>;
}

interface ActiveForwardEntry {
  forward: PeerPortForward;
  server: Server;
  sockets: Set<Socket>;
  webSockets: Set<WebSocket>;
}

interface ActiveSocksListener {
  port: number;
  server: Server;
  sockets: Set<Socket>;
  webSockets: Set<WebSocket>;
}

export class LoopbackTunnelManager {
  private readonly forwards = new Map<string, ActiveForwardEntry>();
  private readonly socksListeners = new Map<string, ActiveSocksListener>();
  private readonly routedSessions = new WeakMap<PreviewSessionProxyLike, string>();
  private readonly connectTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly highWaterMarkBytes: number;
  private readonly maxForwardConnections: number;
  private readonly verifyLocalOwner: (socket: Socket) => Promise<boolean>;
  private readonly now: () => number;
  private operation: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LoopbackTunnelManagerDeps) {
    this.connectTimeoutMs = deps.connectTimeoutMs ?? PREVIEW_TUNNEL_CONNECT_TIMEOUT_MS;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.highWaterMarkBytes = deps.highWaterMarkBytes ?? PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES;
    this.maxForwardConnections = deps.maxForwardConnections ?? PREVIEW_TUNNEL_MAX_FORWARD_CONNECTIONS;
    this.verifyLocalOwner = deps.verifyLocalOwner ?? defaultVerifyLocalOwner;
    this.now = deps.now ?? Date.now;
  }

  private forwardKey(environmentId: string, remotePort: number): string {
    return `${environmentId}:${remotePort}`;
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.operation.then(run, run);
    this.operation = next.catch(() => undefined);
    return next;
  }

  private emitForwards(): void {
    this.deps.onForwardsChanged?.(this.listForwards());
  }

  listForwards(): PeerPortForward[] {
    return [...this.forwards.values()]
      .map((entry) => ({ ...entry.forward }))
      .sort((a, b) => a.createdAt - b.createdAt || a.remotePort - b.remotePort);
  }

  /**
   * Probes whether `environmentId` shares this computer's loopback interface by tunneling a random
   * nonce to a temporary `127.0.0.1:0` server on this computer.
   */
  async sharesLoopback(environmentId: string): Promise<boolean> {
    const target = this.deps.resolveTarget(environmentId);
    if (!target) {
      throw new Error(`Environment "${environmentId}" is not connected right now.`);
    }
    return probeLoopbackShared({
      target,
      connectTimeoutMs: this.connectTimeoutMs,
      probeTimeoutMs: this.probeTimeoutMs,
    });
  }

  /** Opens a local `127.0.0.1` TCP forward to `remotePort` on `environmentId`, reusing an open one. */
  openForward(input: { environmentId: string; remotePort: number; localPort?: number }): Promise<PeerPortForward> {
    return this.serialize(async () => {
      if (!isValidTunnelPort(input.remotePort)) {
        throw new Error("Choose a remote port from 1 to 65535.");
      }
      if (input.localPort !== undefined && !isValidTunnelPort(input.localPort)) {
        throw new Error("Choose a local port from 1 to 65535.");
      }
      const key = this.forwardKey(input.environmentId, input.remotePort);
      const existing = this.forwards.get(key);
      if (existing) return { ...existing.forward };

      const target = this.deps.resolveTarget(input.environmentId);
      if (!target) {
        throw new Error("That environment is not connected right now.");
      }
      if (!this.deps.allowSameMachineLoopback) {
        const same = await this.sharesLoopback(input.environmentId);
        if (same) {
          throw new Error(`This environment runs on this computer, so localhost:${input.remotePort} already reaches it.`);
        }
      }

      const sockets = new Set<Socket>();
      const webSockets = new Set<WebSocket>();
      const server = createServer((localSocket) => {
        if (sockets.size >= this.maxForwardConnections) {
          localSocket.destroy();
          return;
        }
        sockets.add(localSocket);
        localSocket.pause();
        localSocket.on("error", () => undefined);
        localSocket.once("close", () => sockets.delete(localSocket));

        void (async () => {
          if (!(await this.verifyLocalOwner(localSocket))) {
            localSocket.destroy();
            return;
          }
          const currentTarget = this.deps.resolveTarget(input.environmentId);
          if (!currentTarget || localSocket.destroyed) {
            localSocket.destroy();
            return;
          }
          let ws: WebSocket;
          try {
            ws = await dialPinnedPreviewTunnel({
              target: currentTarget,
              remotePort: input.remotePort,
              timeoutMs: this.connectTimeoutMs,
            });
          } catch (error) {
            this.deps.logger?.warn("[loopback-tunnel] forward dial failed", error instanceof Error ? error.message : error);
            localSocket.destroy();
            return;
          }
          if (localSocket.destroyed) {
            ws.terminate();
            return;
          }
          webSockets.add(ws);
          pipeLocalSocketWithWebSocket(localSocket, ws, this.highWaterMarkBytes, () => {
            webSockets.delete(ws);
          });
          localSocket.resume();
        })();
      });

      let boundLocalPort: number;
      if (input.localPort !== undefined) {
        boundLocalPort = await listenOnLoopback(server, input.localPort);
      } else {
        const preferredPort = (await isPortServedOverIpv6(input.remotePort)) ? 0 : input.remotePort;
        try {
          boundLocalPort = await listenOnLoopback(server, preferredPort);
        } catch {
          boundLocalPort = await listenOnLoopback(server, 0);
        }
      }

      const forward: PeerPortForward = {
        environmentId: target.environmentId,
        environmentName: target.environmentName,
        remotePort: input.remotePort,
        localPort: boundLocalPort,
        localUrl: `http://127.0.0.1:${boundLocalPort}`,
        createdAt: this.now(),
      };
      this.forwards.set(key, { forward, server, sockets, webSockets });
      this.deps.logger?.info(`[loopback-tunnel] forwarded ${target.environmentName}:${input.remotePort} -> 127.0.0.1:${boundLocalPort}`);
      this.emitForwards();
      return { ...forward };
    });
  }

  /** Closes one active port forward and terminates all sockets riding it. */
  closeForward(input: { environmentId: string; remotePort: number }): Promise<void> {
    return this.serialize(async () => {
      const key = this.forwardKey(input.environmentId, input.remotePort);
      const entry = this.forwards.get(key);
      if (!entry) return;
      this.forwards.delete(key);
      for (const ws of entry.webSockets) ws.terminate();
      for (const socket of entry.sockets) socket.destroy();
      await closeServer(entry.server);
      this.emitForwards();
    });
  }

  /** Closes all forwards and any SOCKS5 listener associated with a removed environment. */
  closeEnvironment(environmentId: string): Promise<void> {
    return this.serialize(async () => {
      let changed = false;
      for (const [key, entry] of [...this.forwards.entries()]) {
        if (entry.forward.environmentId !== environmentId) continue;
        this.forwards.delete(key);
        changed = true;
        for (const ws of entry.webSockets) ws.terminate();
        for (const socket of entry.sockets) socket.destroy();
        await closeServer(entry.server);
      }
      const socks = this.socksListeners.get(environmentId);
      if (socks) {
        this.socksListeners.delete(environmentId);
        for (const ws of socks.webSockets) ws.terminate();
        for (const socket of socks.sockets) socket.destroy();
        await closeServer(socks.server);
      }
      if (changed) this.emitForwards();
    });
  }

  /** Maps a remote environment loopback preview URL onto an ephemeral local loopback port. */
  async mapPreviewUrl(input: { environmentId: string; url: string }): Promise<MapPeerPreviewUrlResult> {
    const remotePort = extractLoopbackPreviewPort(input.url);
    if (remotePort === null) {
      throw new Error("Enter a loopback preview URL such as http://localhost:3000.");
    }
    const forward = await this.openForward({ environmentId: input.environmentId, remotePort });
    const rewritten = rewriteLoopbackPreviewUrl(input.url, forward.localPort);
    if (!rewritten) {
      throw new Error("Could not rewrite that preview URL onto the local tunnel.");
    }
    return { url: rewritten, forward };
  }

  private async ensureSocksListener(environmentId: string): Promise<number> {
    const existing = this.socksListeners.get(environmentId);
    if (existing) return existing.port;

    const sockets = new Set<Socket>();
    const webSockets = new Set<WebSocket>();
    const server = createServer((clientSocket) => {
      sockets.add(clientSocket);
      clientSocket.setNoDelay(true);
      clientSocket.on("error", () => undefined);
      clientSocket.once("close", () => sockets.delete(clientSocket));

      void (async () => {
        if (!(await this.verifyLocalOwner(clientSocket))) {
          clientSocket.end(Buffer.from([0x05, 0xff]));
          return;
        }
        const request = await readSocks5Handshake(clientSocket, this.connectTimeoutMs);
        if (!request || clientSocket.destroyed) {
          clientSocket.destroy();
          return;
        }
        if (!request.ok) {
          clientSocket.end(socksReplyBuffer(request.replyCode));
          return;
        }
        const target = this.deps.resolveTarget(environmentId);
        if (!target) {
          clientSocket.end(socksReplyBuffer(SOCKS_REPLY_FAILURE));
          return;
        }
        let ws: WebSocket;
        try {
          ws = await dialPinnedPreviewTunnel({
            target,
            remotePort: request.port,
            timeoutMs: this.connectTimeoutMs,
          });
        } catch {
          clientSocket.end(socksReplyBuffer(SOCKS_REPLY_FAILURE));
          return;
        }
        if (clientSocket.destroyed) {
          ws.terminate();
          return;
        }
        webSockets.add(ws);
        clientSocket.write(socksReplyBuffer(SOCKS_REPLY_SUCCEEDED));
        pipeLocalSocketWithWebSocket(clientSocket, ws, this.highWaterMarkBytes, () => {
          webSockets.delete(ws);
        });
      })();
    });

    const port = await listenOnLoopback(server, 0);
    this.socksListeners.set(environmentId, { port, server, sockets, webSockets });
    return port;
  }

  /**
   * Routes an Electron preview session's loopback traffic through a local SOCKS5 proxy backed by
   * `environmentId`'s pinned HTTPS tunnel, preserving the exact `localhost:<port>` origin and HMR.
   */
  routePreviewSession(input: {
    environmentId: string;
    session: PreviewSessionProxyLike;
    tunnelled: boolean;
  }): Promise<void> {
    return this.serialize(async () => {
      const currentEnv = this.routedSessions.get(input.session);
      if (input.tunnelled && currentEnv === input.environmentId) return;
      if (!input.tunnelled && currentEnv === undefined) return;

      if (!input.tunnelled) {
        await input.session.setProxy({ mode: "system" });
        input.session.webRequest.onBeforeRequest(null);
        await input.session.closeAllConnections();
        this.routedSessions.delete(input.session);
        return;
      }

      const socksPort = await this.ensureSocksListener(input.environmentId);
      await input.session.setProxy({
        mode: "fixed_servers",
        proxyRules: `socks5://127.0.0.1:${socksPort}`,
        // `*` sends remote internet traffic direct; `<-loopback>` routes loopback back through SOCKS5
        // while keeping link-local bypassed (last matching Chromium rule wins).
        proxyBypassRules: "*,<-loopback>,169.254.0.0/16,fe80::/10",
      });
      input.session.webRequest.onBeforeRequest({ urls: UNSPECIFIED_ADDRESS_URLS }, (details, callback) => {
        try {
          const parsed = new URL(details.url);
          if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
            callback({ cancel: true });
            return;
          }
          parsed.hostname = "localhost";
          callback({ redirectURL: parsed.toString() });
        } catch {
          callback({ cancel: true });
        }
      });
      await input.session.closeAllConnections();
      this.routedSessions.set(input.session, input.environmentId);
    });
  }

  /** Returns the active local SOCKS5 proxy port for an environment, if started. */
  getSocksListenerPort(environmentId: string): number | null {
    return this.socksListeners.get(environmentId)?.port ?? null;
  }

  /** Closes all local forward listeners, SOCKS5 listeners, and active connections. */
  shutdown(): Promise<void> {
    return this.serialize(async () => {
      const hadForwards = this.forwards.size > 0;
      for (const entry of this.forwards.values()) {
        for (const ws of entry.webSockets) ws.terminate();
        for (const socket of entry.sockets) socket.destroy();
        await closeServer(entry.server);
      }
      this.forwards.clear();
      for (const socks of this.socksListeners.values()) {
        for (const ws of socks.webSockets) ws.terminate();
        for (const socket of socks.sockets) socket.destroy();
        await closeServer(socks.server);
      }
      this.socksListeners.clear();
      if (hadForwards) this.emitForwards();
    });
  }
}
