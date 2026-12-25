// One authenticated request to a saved environment over its route in use (specs/peer-environments.md).
import { linkState } from "@orvlet/shared/peer-environments";
import type { LiveEnvironment } from "./peerEnvironmentView.js";
import type { PinnedRequestInput, PinnedResponse } from "./peerRoutes.js";

/**
 * Nothing is sent when the environment has no route in use, or when its link is revoked or expired: a dead
 * link must not keep using a token. The request is pinned to the environment's certificate fingerprint.
 */
export async function callThroughRoute(
  live: LiveEnvironment,
  token: string,
  now: number,
  request: (input: PinnedRequestInput) => Promise<PinnedResponse>,
  input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number },
): Promise<PinnedResponse> {
  const link = live.stored.link;
  if (link && linkState(link, now) !== "active") {
    return { ok: false, error: link.revokedAt !== undefined ? "The link was revoked." : "The link expired after 30 days." };
  }
  const active = live.manager.getActive();
  const route = active ? live.manager.getRoutes().find((candidate) => candidate.id === active.routeId) : undefined;
  if (!route) return { ok: false, error: "No saved route answers." };
  return request({
    host: route.host,
    port: route.port,
    fingerprint: live.stored.fingerprint,
    timeoutMs: input.timeoutMs ?? 15_000,
    method: input.method,
    path: input.path,
    token,
    ...(input.body !== undefined ? { body: input.body } : {}),
  });
}

/**
 * Resolves the active pinned route and credential for a connected peer environment so Main's
 * `LoopbackTunnelManager` can open authenticated WebSocket tunnels without duplicating route state.
 */
export function resolveActivePeerRouteTarget(
  live: LiveEnvironment,
  token: string,
  now: number,
): {
  environmentId: string;
  environmentName: string;
  host: string;
  port: number;
  fingerprint: string;
  token: string;
} | null {
  const link = live.stored.link;
  if (link && linkState(link, now) !== "active") return null;
  const active = live.manager.getActive();
  const route = active ? live.manager.getRoutes().find((candidate) => candidate.id === active.routeId) : undefined;
  if (!route) return null;
  return {
    environmentId: live.stored.id,
    environmentName: live.stored.name,
    host: route.host,
    port: route.port,
    fingerprint: live.stored.fingerprint,
    token,
  };
}
