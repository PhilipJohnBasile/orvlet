/**
 * Peer environments Wave 2C (specs/peer-environments.md): transitive pairing brokering,
 * sliding peer/DPoP renewal, read-only remote thread summaries, outgoing topology links,
 * and batch linking helpers. Pure data and decisions; zero I/O.
 */
import { z } from "zod";
import {
  ENVIRONMENT_SCOPES,
  environmentScopeSchema,
  LINK_ACCESS_MODES,
  LINK_ACCESS_SCOPES,
  LINK_LIFETIME_MS,
  effectiveLinkAccess,
  type EnvironmentScope,
  type LinkAccessMode,
  type LinkState,
} from "./peer-environments-core.js";

// ---------------------------------------------------------------------------------------------
// Sliding auto-renewal (peer links & DPoP direct client sessions)
// ---------------------------------------------------------------------------------------------

/** Hard absolute lifetime ceiling for a sliding peer link (180 days from initial pairing). */
export const PEER_LINK_MAX_LIFETIME_MS = 180 * 24 * 60 * 60_000;
/** Renew when remaining TTL drops below 50% of the active window. */
export const PEER_LINK_RENEWAL_THRESHOLD_RATIO = 0.5;
/** One DPoP-bound direct client session window (1 hour). */
export const DPOP_SESSION_TTL_MS = 60 * 60_000;
/** Hard absolute lifetime ceiling for a DPoP-bound direct client session (30 days). */
export const DPOP_SESSION_MAX_LIFETIME_MS = 30 * 24 * 60 * 60_000;
export const DPOP_RENEWAL_THRESHOLD_RATIO = 0.5;

export interface SlidingRenewalInput {
  createdAt: number;
  expiresAt: number;
  maxExpiresAt?: number | undefined;
  windowMs: number;
  maxLifetimeMs: number;
  thresholdRatio?: number | undefined;
  revoked?: boolean | undefined;
  now: number;
}

export type SlidingRenewalDecision =
  | { renew: true; nextExpiresAt: number; maxExpiresAt: number }
  | { renew: false; reason: "revoked" | "expired" | "not-due" | "at-max-lifetime"; expiresAt: number; maxExpiresAt: number };

/**
 * Computes whether an active session or peer link should slide forward. Never extends a revoked or
 * already-expired grant and always caps at `createdAt + maxLifetimeMs`.
 */
export function computeSlidingRenewal(input: SlidingRenewalInput): SlidingRenewalDecision {
  const maxExpiresAt = input.maxExpiresAt ?? input.createdAt + input.maxLifetimeMs;
  const effectiveExpiresAt = Math.min(input.expiresAt, maxExpiresAt);
  if (input.revoked) {
    return { renew: false, reason: "revoked", expiresAt: effectiveExpiresAt, maxExpiresAt };
  }
  if (input.now >= effectiveExpiresAt) {
    return { renew: false, reason: "expired", expiresAt: effectiveExpiresAt, maxExpiresAt };
  }
  const thresholdRatio = input.thresholdRatio ?? PEER_LINK_RENEWAL_THRESHOLD_RATIO;
  const remaining = effectiveExpiresAt - input.now;
  if (remaining >= input.windowMs * thresholdRatio) {
    return { renew: false, reason: "not-due", expiresAt: effectiveExpiresAt, maxExpiresAt };
  }
  const nextExpiresAt = Math.min(input.now + input.windowMs, maxExpiresAt);
  if (nextExpiresAt <= effectiveExpiresAt) {
    return { renew: false, reason: "at-max-lifetime", expiresAt: effectiveExpiresAt, maxExpiresAt };
  }
  return { renew: true, nextExpiresAt, maxExpiresAt };
}

/** Explicit manual renewal: extends any active, non-revoked session up to `min(now + windowMs, maxExpiresAt)`. */
export function computeExplicitRenewal(
  input: Omit<SlidingRenewalInput, "thresholdRatio">,
): SlidingRenewalDecision {
  return computeSlidingRenewal({ ...input, thresholdRatio: 1.01 });
}

// ---------------------------------------------------------------------------------------------
// Transitive peer pairing brokering (3-minute TTL, single-use, scope-attenuated)
// ---------------------------------------------------------------------------------------------

export const TRANSITIVE_PAIRING_TTL_MS = 3 * 60_000;
export const TRANSITIVE_PAIRING_DENIED_CODES = [
  "links-disabled",
  "not-a-full-access-link",
  "link-expired",
  "policy-forbidden",
  "no-scopes",
  "broker-full",
] as const;
export type TransitivePairingDeniedCode = (typeof TRANSITIVE_PAIRING_DENIED_CODES)[number];

export const transitivePairingBrokerRequestSchema = z
  .object({
    purpose: z.enum(["peer-link", "client"]),
    linkAccess: z.enum(LINK_ACCESS_MODES).optional(),
    requestedScopes: z.array(environmentScopeSchema).max(16).optional(),
    targetLabel: z.string().trim().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.purpose === "peer-link" && !value.linkAccess) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["linkAccess"], message: "Choose a link access level." });
    }
    if (value.purpose === "client" && value.linkAccess !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["linkAccess"], message: "linkAccess applies only to peer links." });
    }
  });
export type TransitivePairingBrokerRequest = z.infer<typeof transitivePairingBrokerRequestSchema>;

export const transitivePairingAddressSchema = z
  .object({
    kind: z.enum(["lan", "tailscale"]),
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
  })
  .strict();

export const transitivePairingBrokerResponseSchema = z
  .object({
    code: z.string().min(8).max(16),
    expiresAt: z.number().int().nonnegative(),
    purpose: z.enum(["peer-link", "client"]),
    scopes: z.array(environmentScopeSchema).min(1).max(16),
    linkCeiling: z.enum(LINK_ACCESS_MODES).optional(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    addresses: z.array(transitivePairingAddressSchema).max(16),
  })
  .strict();
export type TransitivePairingBrokerResponse = z.infer<typeof transitivePairingBrokerResponseSchema>;

export const clientTransitivePairingRequestSchema = z
  .object({
    viaEnvironmentId: z.string().min(1).max(64),
    purpose: z.enum(["peer-link", "client"]),
    linkAccess: z.enum(LINK_ACCESS_MODES).optional(),
    requestedScopes: z.array(environmentScopeSchema).max(16).optional(),
    targetLabel: z.string().trim().min(1).max(80).optional(),
  })
  .strict();
export type ClientTransitivePairingRequest = z.infer<typeof clientTransitivePairingRequestSchema>;

export type ClientTransitivePairingResult =
  | {
      ok: true;
      viaEnvironmentId: string;
      viaName: string;
      code: string;
      expiresAt: number;
      purpose: "peer-link" | "client";
      scopes: EnvironmentScope[];
      linkCeiling?: LinkAccessMode;
      fingerprint: string;
      addresses: Array<{ kind: "lan" | "tailscale"; host: string; port: number }>;
    }
  | {
      ok: false;
      error: string;
      deniedCode?: TransitivePairingDeniedCode;
    };

/**
 * Strictly attenuates brokered pairing scopes: `requestedScopes ∩ callerScopes ∩ policyCeiling`
 * (and for `peer-link`, also capped by `LINK_ACCESS_SCOPES[effectiveLinkAccess]`).
 */
export function attenuateTransitiveScopes(input: {
  purpose: "peer-link" | "client";
  requestedScopes?: readonly EnvironmentScope[] | undefined;
  requestedLinkAccess?: LinkAccessMode | undefined;
  callerScopes: readonly EnvironmentScope[];
  callerLinkAccess: LinkAccessMode;
  policyCeiling?: readonly EnvironmentScope[] | undefined;
}): { scopes: EnvironmentScope[]; linkCeiling?: LinkAccessMode } {
  const ceiling = new Set<EnvironmentScope>(input.policyCeiling ?? ENVIRONMENT_SCOPES);
  const caller = new Set<EnvironmentScope>(input.callerScopes);
  const linkCeiling =
    input.purpose === "peer-link"
      ? effectiveLinkAccess(input.requestedLinkAccess ?? "read", input.callerLinkAccess)
      : undefined;
  const linkAllowed = linkCeiling ? new Set<EnvironmentScope>(LINK_ACCESS_SCOPES[linkCeiling]) : null;
  const requested = input.requestedScopes ? new Set<EnvironmentScope>(input.requestedScopes) : null;

  const scopes = ENVIRONMENT_SCOPES.filter(
    (scope) =>
      caller.has(scope) &&
      ceiling.has(scope) &&
      (linkAllowed === null || linkAllowed.has(scope)) &&
      (requested === null || requested.has(scope)),
  );
  return { scopes: [...scopes], ...(linkCeiling ? { linkCeiling } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Outgoing topology links (non-secret metadata for Machine Topology Map)
// ---------------------------------------------------------------------------------------------

export const peerOutgoingLinkSummarySchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    hostName: z.string().max(64).nullable(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    addresses: z.array(z.string().min(1).max(260)).max(16),
    connected: z.boolean(),
    link: z
      .object({
        access: z.enum(LINK_ACCESS_MODES),
        state: z.enum(["active", "expired", "revoked"]),
        expiresAt: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type PeerOutgoingLinkSummary = z.infer<typeof peerOutgoingLinkSummarySchema>;

export const peerOutgoingLinksResponseSchema = z
  .object({
    links: z.array(peerOutgoingLinkSummarySchema).max(32),
  })
  .strict();

export interface PeerTransitiveEdge {
  viaEnvironmentId: string;
  viaEnvironmentName: string;
  viaLinkAccess: LinkAccessMode | null;
  viaConnected: boolean;
  target: PeerOutgoingLinkSummary;
}

// ---------------------------------------------------------------------------------------------
// Read-only remote thread browsing (bounded, sanitized, workspaceIdentity-preserving)
// ---------------------------------------------------------------------------------------------

export const PEER_READONLY_THREADS_MAX = 100;
const PEER_THREAD_STATUSES = ["approval", "question", "running", "failed", "stopped", "done"] as const;
export type PeerReadOnlyThreadStatus = (typeof PEER_THREAD_STATUSES)[number];

export const peerReadOnlyThreadSummarySchema = z
  .object({
    threadId: z.string().min(1).max(512),
    title: z.string().max(200),
    workspaceIdentity: z.string().min(1).max(4096),
    project: z.string().max(200).optional(),
    remote: z.boolean(),
    status: z.enum(PEER_THREAD_STATUSES),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type PeerReadOnlyThreadSummary = z.infer<typeof peerReadOnlyThreadSummarySchema>;

export const peerReadOnlyThreadsResponseSchema = z
  .object({
    threads: z.array(peerReadOnlyThreadSummarySchema).max(PEER_READONLY_THREADS_MAX),
    truncated: z.boolean().default(false),
  })
  .strict();

export interface RemoteThreadsReadOnlyResult {
  environmentId: string;
  environmentName: string;
  readOnly: true;
  connected: boolean;
  threads: PeerReadOnlyThreadSummary[];
  truncated: boolean;
  error?: string;
}

/**
 * Qualifies a remote peer's workspace identity under the peer environment id so identical filesystem
 * paths across two different machines (or between a peer and this Mac) never merge state.
 */
export function qualifyPeerWorkspaceIdentity(environmentId: string, rawWorkspaceIdentity: string): string {
  const trimmed = rawWorkspaceIdentity.trim();
  const prefix = `peer:${environmentId}:`;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
}

/** Canonical link expiry from stored fields, defaulting to `createdAt + LINK_LIFETIME_MS`. */
export function resolveLinkExpiresAt(link: { createdAt: number; expiresAt?: number | undefined }): number {
  return link.expiresAt ?? link.createdAt + LINK_LIFETIME_MS;
}

// ---------------------------------------------------------------------------------------------
// Batch linking helpers
// ---------------------------------------------------------------------------------------------

export type BatchLinkItemStatus = "pending" | "linking" | "linked" | "failed";

export interface BatchLinkItemOutcome {
  id: string;
  label: string;
  status: BatchLinkItemStatus;
  error?: string;
  linkAccess?: LinkAccessMode;
  linkState?: LinkState;
}

export interface BatchLinkSummary {
  total: number;
  linked: number;
  failed: number;
  pending: number;
  failedIds: string[];
}

export function summarizeBatchLinkOutcomes(outcomes: readonly BatchLinkItemOutcome[]): BatchLinkSummary {
  let linked = 0;
  let failed = 0;
  let pending = 0;
  const failedIds: string[] = [];
  for (const item of outcomes) {
    if (item.status === "linked") linked += 1;
    else if (item.status === "failed") {
      failed += 1;
      failedIds.push(item.id);
    } else {
      pending += 1;
    }
  }
  return { total: outcomes.length, linked, failed, pending, failedIds };
}
