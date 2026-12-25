/**
 * Server-side local-first raw-TCP-over-authenticated-WebSocket loopback preview tunnel
 * (specs/preview-loopback-tunnel.md).
 *
 * Security invariants enforced here:
 * - Requires `terminal:operate` scope on a valid paired device token.
 * - Enforces `enablePreviewTunnel` setting + managed policy (fail-closed on unreadable/invalid).
 * - Subscribes to policy turn-off BEFORE evaluating/dialing and kills all active sockets live.
 * - Refuses tunneling to `servedPort` (loopback SSRF guard) and ports outside 1..65535.
 * - Dials `127.0.0.1` / `::1` BEFORE completing WebSocket upgrade, returning
 *   `x-orvlet-tunnel-port-refused: 1` when nothing listens.
 * - Enforces bounded `1 MiB` write-buffer backpressure in both directions.
 */
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  parsePreviewTunnelPort,
  PREVIEW_TUNNEL_CONNECT_TIMEOUT_MS,
  PREVIEW_TUNNEL_DISABLED_HEADER,
  PREVIEW_TUNNEL_PORT_REFUSED_HEADER,
  PREVIEW_TUNNEL_REQUIRED_SCOPE,
  PREVIEW_TUNNEL_ROUTE,
  PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES,
  type PreviewTunnelPolicyDecision,
} from "@orvlet/shared/preview-tunnel";
import { deviceScopes, hasScope } from "@orvlet/shared/peer-environments";
import { verifyDeviceToken, type RemoteControlRateLimiter } from "./remoteControlAuth.js";
import { checkRemoteControlRequestHeaders } from "./remoteControlNetwork.js";
import type { RemoteDeviceRecord } from "./remoteControlStore.js";
import {
  createDisabledPreviewTunnelPolicySource,
  createFileBackedPreviewTunnelPolicySource,
  type PreviewTunnelPolicySource,
} from "./previewTunnelPolicy.js";
import {
  bridgeUpgradedTunnelStream,
  defaultDialLoopback,
  type ActiveTunnelHandle,
  type PreviewTunnelBackpressureEvent,
} from "./previewTunnelStream.js";
import {
  validateWebSocketUpgradeHeaders,
  writeHttpUpgradeRejection,
} from "./previewTunnelWs.js";

export {
  createDisabledPreviewTunnelPolicySource,
  createFileBackedPreviewTunnelPolicySource,
  PREVIEW_TUNNEL_CONNECT_TIMEOUT_MS,
  PREVIEW_TUNNEL_DISABLED_HEADER,
  PREVIEW_TUNNEL_PORT_REFUSED_HEADER,
  PREVIEW_TUNNEL_REQUIRED_SCOPE,
  PREVIEW_TUNNEL_ROUTE,
  PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES,
};
export type { PreviewTunnelBackpressureEvent, PreviewTunnelPolicySource };

export interface PreviewTunnelServerOptions {
  policy: PreviewTunnelPolicySource;
  connectTimeoutMs?: number;
  highWaterMarkBytes?: number;
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  onBackpressure?: (event: PreviewTunnelBackpressureEvent) => void;
  onActiveCountChanged?: (count: number) => void;
  onPolicyChanged?: (decision: PreviewTunnelPolicyDecision) => void;
  /** Test seam to replace loopback dialing. */
  dialLoopback?: (host: "127.0.0.1" | "::1", port: number, timeoutMs: number, signal: AbortSignal) => Promise<Socket>;
}

export interface PreviewTunnelUpgradeContext {
  expectedHost: string;
  extraHosts: readonly string[];
  servedPort: number | undefined;
  limiter: RemoteControlRateLimiter;
  now: () => number;
  devices: () => readonly RemoteDeviceRecord[];
  touch: (device: RemoteDeviceRecord) => void;
  deviceSignal: (deviceId: string) => AbortSignal;
  shutdownSignal: AbortSignal;
}

export class PreviewTunnelServer {
  private readonly active = new Set<ActiveTunnelHandle>();
  private readonly policyOffListeners = new Set<() => void>();
  private readonly connectTimeoutMs: number;
  private readonly highWaterMarkBytes: number;
  private readonly dialLoopback: NonNullable<PreviewTunnelServerOptions["dialLoopback"]>;
  private readonly unsubscribePolicy: (() => void) | null;
  private lastDecision: PreviewTunnelPolicyDecision = { allowed: false, reason: "setting-off" };
  private disposed = false;

  constructor(private readonly options: PreviewTunnelServerOptions) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? PREVIEW_TUNNEL_CONNECT_TIMEOUT_MS;
    this.highWaterMarkBytes = options.highWaterMarkBytes ?? PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES;
    this.dialLoopback = options.dialLoopback ?? defaultDialLoopback;
    this.unsubscribePolicy =
      options.policy.subscribe?.(() => {
        void this.enforcePolicyNow();
      }) ?? null;
  }

  get activeConnectionCount(): number {
    return this.active.size;
  }

  get lastPolicyDecision(): PreviewTunnelPolicyDecision {
    return this.lastDecision;
  }

  /** Re-evaluates settings + managed policy and immediately kills all active tunnels if disabled. */
  async enforcePolicyNow(): Promise<PreviewTunnelPolicyDecision> {
    let decision: PreviewTunnelPolicyDecision;
    try {
      decision = await this.options.policy.evaluate();
    } catch {
      decision = { allowed: false, reason: "policy-unreadable" };
    }
    const changed = decision.allowed !== this.lastDecision.allowed || decision.reason !== this.lastDecision.reason;
    this.lastDecision = decision;
    if (!decision.allowed) {
      this.killAllForPolicyOff();
    }
    if (changed) {
      this.options.onPolicyChanged?.(decision);
    }
    return decision;
  }

  private killAllForPolicyOff(): void {
    for (const listener of [...this.policyOffListeners]) {
      try {
        listener();
      } catch {
        // Continue terminating every handle.
      }
    }
    this.closeAll(1008, "Preview tunnel disabled.");
  }

  /** Immediately closes every active tunnel owned by a revoked device. */
  closeDevice(deviceId: string): void {
    for (const handle of [...this.active]) {
      if (handle.deviceId === deviceId) {
        handle.terminate(1008, "Device revoked.");
      }
    }
  }

  /** Immediately closes every active tunnel connection. */
  closeAll(code = 1001, reason = "Tunnel closed."): void {
    for (const handle of [...this.active]) {
      handle.terminate(code, reason);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribePolicy?.();
    this.closeAll(1001, "Server shutting down.");
    this.policyOffListeners.clear();
  }

  private notifyActiveCount(): void {
    this.options.onActiveCountChanged?.(this.active.size);
  }

  /** Handles an HTTP `upgrade` request arriving on the Remote Control HTTPS listener. */
  async handleUpgrade(
    request: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    context: PreviewTunnelUpgradeContext,
  ): Promise<void> {
    clientSocket.on("error", () => {
      // Closed/reset peer sockets are expected; never crash the host process.
    });
    const source = request.socket.remoteAddress ?? "unknown";
    if (!context.limiter.allowRequest(source, context.now())) {
      writeHttpUpgradeRejection(clientSocket, 429, "Too many requests. Slow down.");
      return;
    }
    const headerCheck = checkRemoteControlRequestHeaders({
      expectedHost: context.expectedHost,
      extraHosts: context.extraHosts,
      host: request.headers.host,
      origin: request.headers.origin,
      secFetchSite: request.headers["sec-fetch-site"] as string | undefined,
      method: request.method,
      path: (request.url ?? "/").split(/[?#]/u, 1)[0],
      secFetchMode: request.headers["sec-fetch-mode"] as string | undefined,
      secFetchDest: request.headers["sec-fetch-dest"] as string | undefined,
    });
    if (!headerCheck.ok) {
      writeHttpUpgradeRejection(
        clientSocket,
        headerCheck.status,
        headerCheck.status === 421 ? "Wrong host." : "Forbidden.",
      );
      return;
    }

    let url: URL;
    try {
      url = new URL(request.url ?? "/", `https://${context.expectedHost}`);
    } catch {
      writeHttpUpgradeRejection(clientSocket, 400, "Bad request.");
      return;
    }
    if (url.pathname !== PREVIEW_TUNNEL_ROUTE) {
      writeHttpUpgradeRejection(clientSocket, 404, "Not found.");
      return;
    }
    if ((request.method ?? "GET").toUpperCase() !== "GET") {
      writeHttpUpgradeRejection(clientSocket, 405, "Method not allowed.");
      return;
    }

    const wsKey = validateWebSocketUpgradeHeaders(request.headers);
    const port = parsePreviewTunnelPort(url.searchParams.get("port"));
    if (!wsKey || port === null) {
      writeHttpUpgradeRejection(clientSocket, 400, "Bad request.");
      return;
    }

    if (context.limiter.isAuthLocked(source, context.now())) {
      writeHttpUpgradeRejection(clientSocket, 429, "Too many failed attempts. Try again in 10 minutes.");
      return;
    }
    const device = verifyDeviceToken(request.headers.authorization, context.devices());
    if (!device) {
      context.limiter.recordAuthFailure(source, context.now());
      writeHttpUpgradeRejection(clientSocket, 401, "This device is not paired. Pair it again.");
      return;
    }
    context.touch(device);

    const grantedScopes = deviceScopes(device.scopes);
    if (!hasScope(grantedScopes, PREVIEW_TUNNEL_REQUIRED_SCOPE)) {
      writeHttpUpgradeRejection(
        clientSocket,
        403,
        `This device was not given the ${PREVIEW_TUNNEL_REQUIRED_SCOPE} permission.`,
      );
      return;
    }

    // Subscribe to policy turn-off, revocation, shutdown, and client close BEFORE evaluating or dialing.
    const dialAbort = new AbortController();
    let turnedOffDuringSetup = false;
    const onPolicyOff = () => {
      turnedOffDuringSetup = true;
      dialAbort.abort();
    };
    const onAbort = () => dialAbort.abort();
    const deviceSignal = context.deviceSignal(device.id);
    this.policyOffListeners.add(onPolicyOff);
    deviceSignal.addEventListener("abort", onAbort, { once: true });
    context.shutdownSignal.addEventListener("abort", onAbort, { once: true });
    clientSocket.once("close", onAbort);

    const cleanupSetupWatchers = () => {
      this.policyOffListeners.delete(onPolicyOff);
      deviceSignal.removeEventListener("abort", onAbort);
      context.shutdownSignal.removeEventListener("abort", onAbort);
      clientSocket.off("close", onAbort);
    };

    try {
      let decision: PreviewTunnelPolicyDecision;
      try {
        decision = await this.options.policy.evaluate();
      } catch {
        decision = { allowed: false, reason: "policy-unreadable" };
      }
      this.lastDecision = decision;
      if (!decision.allowed || turnedOffDuringSetup || this.disposed) {
        writeHttpUpgradeRejection(clientSocket, 403, "The preview tunnel is turned off on this Orvlet host.", {
          [PREVIEW_TUNNEL_DISABLED_HEADER]: "1",
        });
        return;
      }

      const servedPort = context.servedPort ?? request.socket.localPort;
      if (servedPort !== undefined && port === servedPort) {
        writeHttpUpgradeRejection(clientSocket, 403, `Port ${port} is this Orvlet server's own port.`, {
          [PREVIEW_TUNNEL_PORT_REFUSED_HEADER]: "1",
        });
        return;
      }

      const upstream = await this.dialLoopbackForUpgrade(port, clientSocket, dialAbort.signal, () => turnedOffDuringSetup);
      if (!upstream) return;

      if (turnedOffDuringSetup || this.disposed || deviceSignal.aborted || context.shutdownSignal.aborted || clientSocket.destroyed) {
        upstream.destroy();
        if (turnedOffDuringSetup || this.disposed) {
          writeHttpUpgradeRejection(clientSocket, 403, "The preview tunnel is turned off on this Orvlet host.", {
            [PREVIEW_TUNNEL_DISABLED_HEADER]: "1",
          });
        } else {
          clientSocket.destroy();
        }
        return;
      }

      cleanupSetupWatchers();
      bridgeUpgradedTunnelStream({
        deviceId: device.id,
        deviceName: device.name,
        port,
        wsKey,
        clientSocket,
        upstream,
        head,
        deviceSignal,
        shutdownSignal: context.shutdownSignal,
        highWaterMarkBytes: this.highWaterMarkBytes,
        onBackpressure: this.options.onBackpressure,
        logger: this.options.logger,
        onOpened: (handle) => {
          this.active.add(handle);
          this.notifyActiveCount();
        },
        onClosed: (handle) => {
          this.active.delete(handle);
          this.notifyActiveCount();
        },
      });
    } finally {
      cleanupSetupWatchers();
    }
  }

  private async dialLoopbackForUpgrade(
    port: number,
    clientSocket: Duplex,
    signal: AbortSignal,
    isTurnedOff: () => boolean,
  ): Promise<Socket | null> {
    try {
      return await this.dialLoopback("127.0.0.1", port, this.connectTimeoutMs, signal);
    } catch {
      if (signal.aborted) {
        if (isTurnedOff() || this.disposed) {
          writeHttpUpgradeRejection(clientSocket, 403, "The preview tunnel is turned off on this Orvlet host.", {
            [PREVIEW_TUNNEL_DISABLED_HEADER]: "1",
          });
        } else {
          clientSocket.destroy();
        }
        return null;
      }
      try {
        return await this.dialLoopback("::1", port, this.connectTimeoutMs, signal);
      } catch {
        if (isTurnedOff() || this.disposed) {
          writeHttpUpgradeRejection(clientSocket, 403, "The preview tunnel is turned off on this Orvlet host.", {
            [PREVIEW_TUNNEL_DISABLED_HEADER]: "1",
          });
        } else {
          writeHttpUpgradeRejection(clientSocket, 403, `Nothing accepted a connection on loopback port ${port}.`, {
            [PREVIEW_TUNNEL_PORT_REFUSED_HEADER]: "1",
          });
        }
        return null;
      }
    }
  }
}
