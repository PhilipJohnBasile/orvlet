/**
 * Peer environments (specs/peer-environments.md), part 1: scoped grants, ordered routes and links.
 * Pure data and decisions; nothing here performs I/O.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------------------------
// Scoped grants (row 3063)
// ---------------------------------------------------------------------------------------------

export const ENVIRONMENT_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "access:read",
  "access:write",
  "relay:read",
  "relay:write",
] as const;
export type EnvironmentScope = (typeof ENVIRONMENT_SCOPES)[number];
export const environmentScopeSchema = z.enum(ENVIRONMENT_SCOPES);

/** The grant of a device paired before scopes existed: what the phone page could always do. */
export const LEGACY_DEVICE_SCOPES: readonly EnvironmentScope[] = ["orchestration:read", "orchestration:operate"];

export interface EnvironmentGrant {
  scopes: EnvironmentScope[];
  /** True when no scope was requested, so every permission was granted. */
  grantsEverything: boolean;
  /** True when the grant includes access management (`access:write`). */
  includesAccessManagement: boolean;
  /** True when the grant holds a scope that can start work that mints any other scope. */
  canActWithAnyPermission: boolean;
}

/** Scopes whose holder can start work that obtains any other permission. */
export const ESCALATING_SCOPES: readonly EnvironmentScope[] = ["terminal:operate", "orchestration:operate"];

/**
 * Repeated `--scope` values replace the default grant; none grants every permission. Unknown scope
 * names are an error, never silently dropped.
 */
export function resolveRequestedGrant(requested: readonly string[] | undefined): EnvironmentGrant {
  const unique = [...new Set((requested ?? []).map((scope) => scope.trim()).filter((scope) => scope.length > 0))];
  const invalid = unique.filter((scope) => !(ENVIRONMENT_SCOPES as readonly string[]).includes(scope));
  if (invalid.length > 0) throw new Error(`Unknown scope: ${invalid.join(", ")}.`);
  const grantsEverything = unique.length === 0;
  const scopes = (grantsEverything ? [...ENVIRONMENT_SCOPES] : unique) as EnvironmentScope[];
  return describeGrant(scopes, grantsEverything);
}

export function describeGrant(scopes: readonly EnvironmentScope[], grantsEverything = false): EnvironmentGrant {
  const ordered = ENVIRONMENT_SCOPES.filter((scope) => scopes.includes(scope));
  return {
    scopes: [...ordered],
    grantsEverything,
    includesAccessManagement: ordered.includes("access:write"),
    canActWithAnyPermission: ESCALATING_SCOPES.some((scope) => ordered.includes(scope)),
  };
}

/** A stored device's scopes: missing means the legacy phone capability set. */
export function deviceScopes(stored: readonly string[] | undefined): EnvironmentScope[] {
  if (!stored) return [...LEGACY_DEVICE_SCOPES];
  return ENVIRONMENT_SCOPES.filter((scope) => stored.includes(scope));
}

export function hasScope(granted: readonly string[], needed: EnvironmentScope): boolean {
  return granted.includes(needed);
}

/** Shared settings of a grouped checkout may change only with `orchestration:operate` on every member. */
export function canEditGroupedSettings(memberGrants: ReadonlyArray<readonly string[]>): boolean {
  return memberGrants.length > 0 && memberGrants.every((granted) => granted.includes("orchestration:operate"));
}

/** A one-line description for the pairing UI. */
export function describeGrantSummary(grant: EnvironmentGrant): string {
  if (grant.grantsEverything) {
    return "Every permission, including access management. Choose scopes to give less.";
  }
  const parts = [`${grant.scopes.length} of ${ENVIRONMENT_SCOPES.length} permissions`];
  if (grant.includesAccessManagement) parts.push("includes access management");
  if (grant.canActWithAnyPermission) parts.push("can act with any permission (terminal or task operate)");
  return `${parts.join("; ")}.`;
}

// ---------------------------------------------------------------------------------------------
// Routes (rows 3024, 3064)
// ---------------------------------------------------------------------------------------------

export const ROUTE_KINDS = ["lan", "tailscale", "vpn", "public", "ssh", "relay"] as const;
export type RouteKind = (typeof ROUTE_KINDS)[number];

/** A bounded probe: a route that does not answer in this time is skipped. */
export const ROUTE_PROBE_TIMEOUT_MS = 2500;
/** Automatic periodic re-checks of earlier routes happen at most this often. */
export const ROUTE_RECHECK_MIN_INTERVAL_MS = 60_000;
export const MAX_ROUTES_PER_ENVIRONMENT = 16;

export const routeSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.enum(ROUTE_KINDS),
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
    source: z.enum(["manual", "learned"]),
    /** For a learned route: the route that taught it. */
    learnedVia: z.string().min(1).max(64).optional(),
    /** Scopes this route's own credential holds; absent means the environment credential applies. */
    scopes: z.array(environmentScopeSchema).optional(),
    lastOkAt: z.number().int().nonnegative().optional(),
    lastFailAt: z.number().int().nonnegative().optional(),
    lastError: z.string().max(200).optional(),
  })
  .strict();
export type EnvironmentRoute = z.infer<typeof routeSchema>;

export interface HostAddress {
  kind: "lan" | "tailscale";
  host: string;
  port: number;
}

export function routeLabel(route: Pick<EnvironmentRoute, "host" | "port">): string {
  const host = route.host.includes(":") && !route.host.startsWith("[") ? `[${route.host}]` : route.host;
  return `${host}:${route.port}`;
}

export function sameRouteAddress(
  a: Pick<EnvironmentRoute, "host" | "port">,
  b: Pick<EnvironmentRoute, "host" | "port">,
): boolean {
  return a.port === b.port && a.host.toLowerCase() === b.host.toLowerCase();
}

export type RouteEditResult = { ok: true; routes: EnvironmentRoute[] } | { ok: false; message: string };

export function addRoute(routes: readonly EnvironmentRoute[], route: EnvironmentRoute): RouteEditResult {
  if (routes.length >= MAX_ROUTES_PER_ENVIRONMENT) {
    return { ok: false, message: `An environment holds at most ${MAX_ROUTES_PER_ENVIRONMENT} routes.` };
  }
  const existing = routes.find((candidate) => sameRouteAddress(candidate, route));
  if (existing) {
    if (existing.source === "learned" && route.source === "manual") {
      // A person saving a learned address makes it theirs: it can be removed and no longer follows the host.
      return {
        ok: true,
        routes: routes.map((candidate) =>
          candidate.id === existing.id ? { ...candidate, source: "manual", kind: route.kind, learnedVia: undefined } : candidate,
        ),
      };
    }
    return { ok: false, message: `${routeLabel(route)} is already a route.` };
  }
  return { ok: true, routes: [...routes, route] };
}

export function moveRoute(routes: readonly EnvironmentRoute[], routeId: string, direction: -1 | 1): RouteEditResult {
  const index = routes.findIndex((route) => route.id === routeId);
  if (index < 0) return { ok: false, message: "That route no longer exists." };
  const target = index + direction;
  if (target < 0 || target >= routes.length) return { ok: true, routes: [...routes] };
  const next = [...routes];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  return { ok: true, routes: next };
}

/** Learned routes cannot be removed on their own; removing a route also removes the routes it taught. */
export function removeRoute(routes: readonly EnvironmentRoute[], routeId: string): RouteEditResult {
  const route = routes.find((candidate) => candidate.id === routeId);
  if (!route) return { ok: false, message: "That route no longer exists." };
  if (route.source === "learned") {
    return {
      ok: false,
      message: "A learned route follows the host's addresses and cannot be removed on its own. Remove the route that taught it.",
    };
  }
  if (routes.filter((candidate) => candidate.source === "manual").length <= 1) {
    return { ok: false, message: "An environment keeps at least one route you added." };
  }
  return { ok: true, routes: routes.filter((candidate) => candidate.id !== routeId && candidate.learnedVia !== routeId) };
}

/**
 * Merges the addresses a working route reported: new addresses become learned routes after that route,
 * learned routes it taught that the host no longer reports are dropped, and the host's own address
 * changes therefore carry over. Manual routes are never touched.
 */
export function learnRoutes(
  routes: readonly EnvironmentRoute[],
  viaRouteId: string,
  reported: readonly HostAddress[],
  newId: () => string,
): EnvironmentRoute[] {
  const via = routes.find((route) => route.id === viaRouteId);
  if (!via) return [...routes];
  const next: EnvironmentRoute[] = [];
  const kept = new Set<string>();
  for (const route of routes) {
    if (route.source === "learned" && route.learnedVia === viaRouteId) {
      const match = reported.find((address) => sameRouteAddress(address, route));
      if (!match) continue;
      kept.add(`${match.host.toLowerCase()}:${match.port}`);
      next.push({ ...route, kind: match.kind });
    } else {
      next.push(route);
    }
  }
  const fresh: EnvironmentRoute[] = [];
  for (const address of reported) {
    if (next.some((route) => sameRouteAddress(route, address))) continue;
    if (next.length + fresh.length >= MAX_ROUTES_PER_ENVIRONMENT) break;
    fresh.push({
      id: newId(),
      kind: address.kind,
      host: address.host,
      port: address.port,
      source: "learned",
      learnedVia: viaRouteId,
    });
  }
  if (fresh.length === 0) return next;
  const viaIndex = next.findIndex((route) => route.id === viaRouteId);
  next.splice(viaIndex + 1, 0, ...fresh);
  return next;
}

export type RouteRecheckReason = "network-change" | "resume" | "timer";

/** Whether an automatic re-check of earlier routes may start now. */
export function mayRecheckRoutes(
  reason: RouteRecheckReason,
  now: number,
  lastCheckAt: number | null,
): boolean {
  if (reason !== "timer") return true;
  return lastCheckAt === null || now - lastCheckAt >= ROUTE_RECHECK_MIN_INTERVAL_MS;
}

/** A stable signature of the network interfaces; a change means the network changed. */
export function networkSignature(
  interfaces: Record<string, ReadonlyArray<{ address: string; internal?: boolean; family?: string | number }>>,
): string {
  const parts: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries) {
      if (entry.internal) continue;
      parts.push(`${name}=${entry.address}`);
    }
  }
  return parts.sort().join("|");
}

// ---------------------------------------------------------------------------------------------
// Links (rows 3026, 3027)
// ---------------------------------------------------------------------------------------------

export const LINK_LIFETIME_MS = 30 * 24 * 60 * 60_000;
export const LINK_ACCESS_MODES = ["full", "limited", "read"] as const;
export type LinkAccessMode = (typeof LINK_ACCESS_MODES)[number];

export type LinkState = "active" | "expired" | "revoked";

/** What each access mode grants on the host (a link never holds settings, terminal or access scopes). */
export const LINK_ACCESS_SCOPES: Record<LinkAccessMode, EnvironmentScope[]> = {
  read: ["orchestration:read"],
  limited: ["orchestration:read", "orchestration:operate"],
  full: ["orchestration:read", "orchestration:operate", "diagnostics:read", "source-control:write"],
};

const LINK_RANK: Record<LinkAccessMode, number> = { read: 0, limited: 1, full: 2 };

/** The access a link gets: what the other machine asked for, never above the host's ceiling. */
export function effectiveLinkAccess(requested: LinkAccessMode, ceiling: LinkAccessMode): LinkAccessMode {
  return LINK_RANK[requested] <= LINK_RANK[ceiling] ? requested : ceiling;
}

export interface LinkRecordView {
  state: LinkState;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  revokedBy?: "this-machine" | "other-machine";
}

export function linkState(
  link: { createdAt: number; expiresAt?: number | undefined; revokedAt?: number | undefined },
  now: number,
): LinkState {
  if (link.revokedAt !== undefined) return "revoked";
  const expiresAt = link.expiresAt ?? link.createdAt + LINK_LIFETIME_MS;
  return now >= expiresAt ? "expired" : "active";
}

export type LinkWorkDecision =
  | { allowed: true; runSetupScripts: boolean; mayChangeAnyThread: boolean }
  | { allowed: false; reason: string };

/**
 * What a link may do on the host. `labsEnabled` is the host's own Labs switch: while off, no agent starts
 * work over a link. Below `full`, the link changes only threads it started and project setup scripts are
 * skipped; `read` starts nothing.
 */
export function decideLinkWork(input: {
  labsEnabled: boolean;
  state: LinkState;
  access: LinkAccessMode;
  intent: "start" | "change";
  threadStartedByLink?: boolean;
}): LinkWorkDecision {
  if (!input.labsEnabled) return { allowed: false, reason: "Environment links are off in Labs on this machine." };
  if (input.state === "revoked") return { allowed: false, reason: "The link was revoked." };
  if (input.state === "expired") return { allowed: false, reason: "The link expired after 30 days." };
  if (input.access === "read") return { allowed: false, reason: "This link is read-only." };
  if (input.access === "full") return { allowed: true, runSetupScripts: true, mayChangeAnyThread: true };
  if (input.intent === "change" && !input.threadStartedByLink) {
    return { allowed: false, reason: "This link may change only threads it started." };
  }
  return { allowed: true, runSetupScripts: false, mayChangeAnyThread: false };
}

export const DELEGATION_STATES = ["queued", "running", "done", "failed"] as const;
export type DelegationState = (typeof DELEGATION_STATES)[number];

export const delegationRecordSchema = z
  .object({
    id: z.string().min(1).max(64),
    /** Parent thread to wake with the result. */
    parentTaskId: z.string().min(1).max(512),
    linkId: z.string().min(1).max(64),
    projectId: z.string().min(1).max(128).optional(),
    /** The local project's name, matched against the other machine's allowed projects. */
    projectName: z.string().min(1).max(200).optional(),
    prompt: z.string().min(1).max(20_000),
    state: z.enum(DELEGATION_STATES),
    remoteTaskId: z.string().min(1).max(512).optional(),
    result: z.string().max(20_000).optional(),
    failure: z.string().max(500).optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    /** True once the parent thread was woken with the outcome. */
    delivered: z.boolean().default(false),
  })
  .strict();
export type DelegationRecord = z.infer<typeof delegationRecordSchema>;
