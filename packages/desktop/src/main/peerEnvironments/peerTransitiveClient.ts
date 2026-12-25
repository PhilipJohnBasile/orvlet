/**
 * Client-side transitive pairing brokering, outgoing topology queries, and link renewal
 * helpers for Main's `PeerEnvironmentService` (specs/peer-environments.md).
 * Never logs pairing codes or device tokens.
 */
import {
  clientTransitivePairingRequestSchema,
  linkState,
  peerOutgoingLinksResponseSchema,
  resolveLinkExpiresAt,
  routeLabel,
  transitivePairingBrokerResponseSchema,
  type ClientTransitivePairingResult,
  type PeerOutgoingLinkSummary,
  type PeerTransitiveEdge,
  type TransitivePairingDeniedCode,
} from "@orvlet/shared/peer-environments";
import type { Live } from "./peerEnvironmentActions.js";
import type { PinnedRequestInput, PinnedResponse } from "./peerRoutes.js";

/**
 * Adopts a strictly newer session expiry returned by the peer host for an active, non-revoked link.
 * Returns true when `live.stored.link` changed and should be persisted atomically.
 */
export function adoptObservedLinkExpiry(
  live: Live,
  observedExpiresAt: number | undefined,
  now: number,
  maxExpiresAt?: number | undefined,
): boolean {
  const link = live.stored.link;
  if (!link || observedExpiresAt === undefined || !Number.isFinite(observedExpiresAt)) return false;
  if (linkState(link, now) !== "active") return false;
  const current = resolveLinkExpiresAt(link);
  const rounded = Math.round(observedExpiresAt);
  if (rounded <= current) return false;
  live.stored = {
    ...live.stored,
    link: {
      ...link,
      expiresAt: rounded,
      ...(maxExpiresAt !== undefined && Number.isFinite(maxExpiresAt) ? { maxExpiresAt: Math.round(maxExpiresAt) } : {}),
      renewedAt: now,
    },
  };
  return true;
}

/** Requests a 3-minute, single-use transitive pairing code through an active `full`-access peer. */
export async function requestTransitivePairingCode(
  raw: unknown,
  deps: {
    linksEnabled: () => boolean;
    now: () => number;
    getLive: (environmentId: string) => Live | undefined;
    call: (environmentId: string, input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number }) => Promise<PinnedResponse>;
  },
): Promise<ClientTransitivePairingResult> {
  const parsed = clientTransitivePairingRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: "That transitive pairing request is not valid." };
  }
  if (!deps.linksEnabled()) {
    return {
      ok: false,
      deniedCode: "links-disabled",
      error: "Environment links are off on this machine. Turn them on in Settings → Experimental first.",
    };
  }
  const live = deps.getLive(parsed.data.viaEnvironmentId);
  if (!live) {
    return { ok: false, error: "That peer environment is no longer saved." };
  }
  const link = live.stored.link;
  if (!link) {
    return {
      ok: false,
      deniedCode: "not-a-full-access-link",
      error: "Only a full-access linked environment can broker a transitive pairing code.",
    };
  }
  if (linkState(link, deps.now()) !== "active") {
    return { ok: false, deniedCode: "link-expired", error: "That environment link is no longer active." };
  }
  if (link.access !== "full") {
    return {
      ok: false,
      deniedCode: "not-a-full-access-link",
      error: "Only a full-access link can broker a transitive pairing code.",
    };
  }
  const answer = await deps.call(live.stored.id, {
    method: "POST",
    path: "/api/v1/peer/pairing-broker",
    timeoutMs: 8_000,
    body: {
      purpose: parsed.data.purpose,
      ...(parsed.data.linkAccess ? { linkAccess: parsed.data.linkAccess } : {}),
      ...(parsed.data.requestedScopes ? { requestedScopes: parsed.data.requestedScopes } : {}),
      ...(parsed.data.targetLabel ? { targetLabel: parsed.data.targetLabel } : {}),
    },
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  if (answer.status !== 200) {
    const errBody = answer.body as { error?: unknown; deniedCode?: unknown } | null;
    const message = typeof errBody?.error === "string" ? errBody.error : `The peer answered ${answer.status}.`;
    const deniedCode = typeof errBody?.deniedCode === "string" ? (errBody.deniedCode as TransitivePairingDeniedCode) : undefined;
    return { ok: false, error: message, ...(deniedCode ? { deniedCode } : {}) };
  }
  const validated = transitivePairingBrokerResponseSchema.safeParse(answer.body);
  if (!validated.success) {
    return { ok: false, error: "The peer returned an invalid brokered pairing response." };
  }
  return {
    ok: true,
    viaEnvironmentId: live.stored.id,
    viaName: live.stored.name,
    ...validated.data,
  };
}

/** Explicitly renews an active peer link via `POST /api/v1/session/renew` over its active route. */
export async function renewPeerLinkOn(
  live: Live,
  request: (input: PinnedRequestInput) => Promise<PinnedResponse>,
  now: number,
): Promise<{ expiresAt: number; maxExpiresAt?: number; renewed: boolean }> {
  const link = live.stored.link;
  if (!link || link.revokedAt !== undefined) throw new Error("This environment is not linked.");
  if (linkState(link, now) === "expired") throw new Error("This link already expired. Pair it again.");
  const active = live.manager.getActive();
  const route = active ? live.manager.getRoutes().find((candidate) => candidate.id === active.routeId) : undefined;
  if (!route) throw new Error("Connect to this environment before renewing its link.");
  const answer = await request({
    host: route.host,
    port: route.port,
    fingerprint: live.stored.fingerprint,
    timeoutMs: 6_000,
    method: "POST",
    path: "/api/v1/session/renew",
    token: live.token,
    body: {},
  });
  if (!answer.ok) throw new Error(answer.error);
  const body = answer.body as { expiresAt?: unknown; maxExpiresAt?: unknown; renewed?: unknown; error?: unknown } | null;
  if (answer.status !== 200 || typeof body?.expiresAt !== "number") {
    throw new Error(typeof body?.error === "string" ? body.error : "The other machine refused to renew this link.");
  }
  const maxExpiresAt = typeof body.maxExpiresAt === "number" ? body.maxExpiresAt : undefined;
  adoptObservedLinkExpiry(live, body.expiresAt, now, maxExpiresAt);
  return { expiresAt: body.expiresAt, ...(maxExpiresAt !== undefined ? { maxExpiresAt } : {}), renewed: body.renewed === true };
}

/** Builds non-secret outgoing link summaries for `GET /api/v1/peer/links`. */
export function buildOutgoingLinkSummaries(environments: Iterable<Live>, now: number): PeerOutgoingLinkSummary[] {
  const out: PeerOutgoingLinkSummary[] = [];
  for (const live of environments) {
    const link = live.stored.link;
    out.push({
      id: live.stored.id,
      name: live.stored.name,
      hostName: live.hostName,
      fingerprint: live.stored.fingerprint,
      addresses: live.manager.getRoutes().map((route) => routeLabel(route)).slice(0, 16),
      connected: live.manager.getActive() !== null,
      link: link
        ? {
            access: link.access,
            state: linkState(link, now),
            expiresAt: resolveLinkExpiresAt(link),
          }
        : null,
    });
  }
  return out.slice(0, 32);
}

/** Queries connected peers for their outgoing link summaries to render transitive topology edges. */
export async function fetchPeerTopologyLinks(
  environments: readonly { id: string; name: string; connected: boolean; linkAccess: "full" | "limited" | "read" | null }[],
  call: (environmentId: string, input: { method: "GET" | "POST"; path: string; timeoutMs?: number }) => Promise<PinnedResponse>,
): Promise<PeerTransitiveEdge[]> {
  const edges: PeerTransitiveEdge[] = [];
  await Promise.all(
    environments.map(async (env) => {
      if (!env.connected) return;
      const answer = await call(env.id, { method: "GET", path: "/api/v1/peer/links", timeoutMs: 4_000 });
      if (!answer.ok || answer.status !== 200) return;
      const parsed = peerOutgoingLinksResponseSchema.safeParse(answer.body);
      if (!parsed.success) return;
      for (const target of parsed.data.links) {
        edges.push({
          viaEnvironmentId: env.id,
          viaEnvironmentName: env.name,
          viaLinkAccess: env.linkAccess,
          viaConnected: env.connected,
          target,
        });
      }
    }),
  );
  return edges;
}
