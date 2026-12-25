// Client side of a saved environment's routes (specs/peer-environments.md, "Routes"): a pinned HTTPS
// probe, ordered failover, re-checks of earlier routes and learned routes. Electron-free; the clock,
// the probe and the timers are injected so the behavior is testable without a real network.
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { createHash } from "node:crypto";
import {
  learnRoutes,
  mayRecheckRoutes,
  ROUTE_PROBE_TIMEOUT_MS,
  routeLabel,
  type EnvironmentRoute,
  type HostAddress,
  type RouteRecheckReason,
} from "@orvlet/shared/peer-environments";

export interface RouteSessionAnswer {
  host: { name: string; version: string };
  grant: { scopes: string[]; includesAccessManagement: boolean; canActWithAnyPermission: boolean };
  addresses: HostAddress[];
  session?: { expiresAt: number; maxExpiresAt?: number; renewedAt?: number };
}

export type ProbeResult = { ok: true; session: RouteSessionAnswer } | { ok: false; error: string };

export interface RouteProbeInput {
  host: string;
  port: number;
  token: string;
  /** Lower-case SHA-256 fingerprint of the host certificate (hex, no colons). */
  fingerprint: string;
  timeoutMs: number;
}

export type RouteProbe = (input: RouteProbeInput) => Promise<ProbeResult>;

export function normalizeFingerprint(value: string): string {
  return value.replace(/[^0-9a-fA-F]/gu, "").toLowerCase();
}

/**
 * `GET /api/v1/session` over HTTPS, pinned to the certificate fingerprint. A certificate that does not
 * match is an error, never a fallback to trust. The `Host` header is the address and port exactly, as
 * the listener requires.
 */
export interface PinnedRequestInput {
  host: string;
  port: number;
  fingerprint: string;
  timeoutMs: number;
  method: "GET" | "POST" | "DELETE";
  path: string;
  token?: string;
  body?: unknown;
}

export type PinnedResponse =
  | { ok: true; status: number; body: unknown; sessionExpiresAt?: number }
  | { ok: false; error: string };

/**
 * One JSON request over HTTPS pinned to the host certificate's SHA-256 fingerprint. The certificate is
 * self-signed, so the TLS layer cannot verify it; the pin is checked on the connected socket BEFORE
 * any request (and so before a token or pairing code) is written. A mismatch is an error, never a
 * fallback to trust.
 */
export function pinnedJsonRequest(input: PinnedRequestInput): Promise<PinnedResponse> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: TLSSocket | null = null;
    const finish = (result: PinnedResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardStop);
      socket?.destroy();
      resolve(result);
    };
    // A route that does not answer within the bound is skipped, not waited for.
    const hardStop = setTimeout(() => finish({ ok: false, error: "No answer in time." }), input.timeoutMs);
    socket = tlsConnect({ host: input.host, port: input.port, rejectUnauthorized: false, servername: isIP(input.host) ? undefined : input.host });
    socket.on("error", (error: NodeJS.ErrnoException) =>
      finish({ ok: false, error: error.code === "ECONNREFUSED" ? "Nothing is listening there." : (error.message || error.code || error.name).slice(0, 160) }),
    );
    socket.once("secureConnect", () => {
      const raw = socket!.getPeerCertificate().raw;
      const actual = raw ? createHash("sha256").update(raw).digest("hex") : "";
      if (actual !== normalizeFingerprint(input.fingerprint)) {
        finish({ ok: false, error: "The host presented a different certificate than the one you pinned." });
        return;
      }
      const payload = input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body));
      const request = httpRequest(
        {
          method: input.method,
          path: input.path,
          createConnection: () => socket!,
          headers: {
            host: routeLabel(input),
            ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
            ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size < 256 * 1024) chunks.push(chunk);
          });
          response.on("end", () => {
            let body: unknown = null;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              body = null;
            }
            const rawExpiry = response.headers["x-orvlet-session-expires-at"];
            const parsedExpiry = Number(Array.isArray(rawExpiry) ? rawExpiry[0] : rawExpiry);
            const sessionExpiresAt = Number.isFinite(parsedExpiry) && parsedExpiry > 0 ? parsedExpiry : undefined;
            finish({ ok: true, status: response.statusCode ?? 0, body, ...(sessionExpiresAt !== undefined ? { sessionExpiresAt } : {}) });
          });
          response.on("error", () => finish({ ok: false, error: "The connection dropped." }));
        },
      );
      request.on("error", (error: NodeJS.ErrnoException) => finish({ ok: false, error: (error.message || error.code || error.name).slice(0, 160) }));
      if (payload) request.write(payload);
      request.end();
    });
  });
}

/** `GET /api/v1/session`: whether the route answers, with this device's grant and the host's addresses. */
export const probeRouteOverHttps: RouteProbe = async (input) => {
  const response = await pinnedJsonRequest({
    host: input.host,
    port: input.port,
    fingerprint: input.fingerprint,
    timeoutMs: input.timeoutMs,
    method: "GET",
    path: "/api/v1/session",
    token: input.token,
  });
  if (!response.ok) return response;
  if (response.status === 401) return { ok: false, error: "This device is not paired on that route." };
  if (response.status !== 200) return { ok: false, error: `The host answered ${response.status}.` };
  const body = response.body as RouteSessionAnswer | null;
  if (!body?.host || !Array.isArray(body.grant?.scopes)) {
    return { ok: false, error: "The host sent an answer this app does not understand." };
  }
  const session = body.session ?? (response.sessionExpiresAt !== undefined ? { expiresAt: response.sessionExpiresAt } : undefined);
  return { ok: true, session: { ...body, addresses: Array.isArray(body.addresses) ? body.addresses : [], ...(session ? { session } : {}) } };
};

export interface RouteStatusView {
  routeId: string;
  inUse: boolean;
  /** Set only for the route in use: permissions are shown for that route alone. */
  grant?: RouteSessionAnswer["grant"];
}

export interface RouteManagerDeps {
  probe: RouteProbe;
  now: () => number;
  token: (route: EnvironmentRoute) => string;
  fingerprint: string;
  probeTimeoutMs?: number;
  /** Called with the updated route list whenever a route answered or failed, or routes were learned. */
  onRoutesChanged: (routes: EnvironmentRoute[]) => void;
  onActiveChanged: (active: { routeId: string; session: RouteSessionAnswer } | null) => void;
  newRouteId: () => string;
}

/**
 * Holds one environment's routes. `connect()` tries routes in saved order and keeps the first that
 * answers; `recheck()` probes only routes earlier than the one in use and moves back when one answers.
 */
export class RouteManager {
  private routes: EnvironmentRoute[];
  private active: { routeId: string; session: RouteSessionAnswer } | null = null;
  private lastCheckAt: number | null = null;
  private running: Promise<void> | null = null;
  /** Every probe attempt in order, for inspection and tests. */
  readonly attempts: Array<{ routeId: string; label: string; ok: boolean; at: number; reason?: RouteRecheckReason | "connect" }> = [];

  constructor(
    initial: readonly EnvironmentRoute[],
    private readonly deps: RouteManagerDeps,
  ) {
    this.routes = [...initial];
  }

  getRoutes(): EnvironmentRoute[] {
    return [...this.routes];
  }

  setRoutes(routes: readonly EnvironmentRoute[]): void {
    this.routes = [...routes];
    if (this.active && !this.routes.some((route) => route.id === this.active?.routeId)) {
      this.active = null;
      this.deps.onActiveChanged(null);
    }
  }

  getActive(): { routeId: string; session: RouteSessionAnswer } | null {
    return this.active;
  }

  status(): RouteStatusView[] {
    return this.routes.map((route) => ({
      routeId: route.id,
      inUse: this.active?.routeId === route.id,
      ...(this.active?.routeId === route.id ? { grant: this.active.session.grant } : {}),
    }));
  }

  private async probeRoute(route: EnvironmentRoute, reason: RouteRecheckReason | "connect") {
    const at = this.deps.now();
    const result = await this.deps.probe({
      host: route.host,
      port: route.port,
      token: this.deps.token(route),
      fingerprint: this.deps.fingerprint,
      timeoutMs: this.deps.probeTimeoutMs ?? ROUTE_PROBE_TIMEOUT_MS,
    });
    this.attempts.push({ routeId: route.id, label: routeLabel(route), ok: result.ok, at, reason });
    this.routes = this.routes.map((candidate) =>
      candidate.id === route.id
        ? result.ok
          ? { ...candidate, lastOkAt: at, lastError: undefined }
          : { ...candidate, lastFailAt: at, lastError: result.error }
        : candidate,
    );
    return result;
  }

  private adopt(route: EnvironmentRoute, session: RouteSessionAnswer): void {
    this.routes = learnRoutes(this.routes, route.id, session.addresses, this.deps.newRouteId);
    this.active = { routeId: route.id, session };
    this.deps.onRoutesChanged([...this.routes]);
    this.deps.onActiveChanged(this.active);
  }

  /** Tries routes in saved order and keeps the first that answers. */
  connect(): Promise<{ routeId: string } | null> {
    return this.exclusive(async () => {
      this.lastCheckAt = this.deps.now();
      for (const route of [...this.routes]) {
        const result = await this.probeRoute(route, "connect");
        if (result.ok) {
          this.adopt(route, result.session);
          return { routeId: route.id };
        }
      }
      this.active = null;
      this.deps.onRoutesChanged([...this.routes]);
      this.deps.onActiveChanged(null);
      return null;
    });
  }

  /** Probes routes earlier than the one in use; returns true when it moved to an earlier route. */
  recheck(reason: RouteRecheckReason): Promise<boolean> {
    return this.exclusive(async () => {
      if (!mayRecheckRoutes(reason, this.deps.now(), this.lastCheckAt)) return false;
      this.lastCheckAt = this.deps.now();
      const activeIndex = this.active ? this.routes.findIndex((route) => route.id === this.active?.routeId) : this.routes.length;
      for (const route of this.routes.slice(0, Math.max(0, activeIndex))) {
        const result = await this.probeRoute(route, reason);
        if (result.ok) {
          this.adopt(route, result.session);
          return true;
        }
      }
      // Nothing earlier answered. Refresh the route in use so a vanished host address is followed.
      if (this.active) {
        const current = this.routes.find((route) => route.id === this.active?.routeId);
        if (current) {
          const result = await this.probeRoute(current, reason);
          if (result.ok) this.adopt(current, result.session);
          else {
            this.active = null;
            this.deps.onActiveChanged(null);
          }
        }
      }
      this.deps.onRoutesChanged([...this.routes]);
      return false;
    }).then(
      async (moved) => {
        // Lost the route in use: fall back through the whole list in order.
        if (!this.active) await this.connect();
        return moved;
      },
    );
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.running ?? Promise.resolve();
    const next = previous.then(run, run);
    this.running = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
