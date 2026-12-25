/**
 * Peer environments (specs/peer-environments.md), part 3: the Settings ↔ Main protocol (state, actions,
 * queries) and address parsing. Pure data; nothing here performs I/O.
 */
import { z } from "zod";
import {
  LINK_ACCESS_MODES,
  ROUTE_KINDS,
  type DelegationRecord,
  type EnvironmentRoute,
  type LinkAccessMode,
  type LinkState,
} from "./peer-environments-core.js";
import {
  PLACEMENT_PREFERENCES,
  SOURCE_CONTROL_SHARE_LEVELS,
  type AggregatedUsage,
  type EnvironmentUsageReport,
  type PlacementDecision,
  type PlacementPreference,
  type SourceControlAnswer,
  type SourceControlOutcome,
  type SourceControlShareLevel,
} from "./peer-environments-placement.js";

import type { PeerTransitiveEdge, RemoteThreadsReadOnlyResult } from "./peer-environments-wave2c.js";

// ---------------------------------------------------------------------------------------------
// Settings ↔ Main protocol
// ---------------------------------------------------------------------------------------------

export interface PeerRouteView extends EnvironmentRoute {
  /** True for the route the client uses now (labelled "In use"). */
  inUse: boolean;
  /** Present only on the route in use: the permissions this device holds on it. */
  grant?: { scopes: string[]; includesAccessManagement: boolean; canActWithAnyPermission: boolean };
}

export interface PeerLinkView {
  access: LinkAccessMode;
  state: LinkState;
  createdAt: number;
  expiresAt: number;
  maxExpiresAt?: number;
  renewedAt?: number;
  revokedAt?: number;
}

export interface PeerEnvironmentView {
  id: string;
  name: string;
  hostName: string | null;
  fingerprint: string;
  pairedAt: number;
  routes: PeerRouteView[];
  activeRouteId: string | null;
  connected: boolean;
  error: string | null;
  link: PeerLinkView | null;
  placement: PlacementPreference;
  sourceControl: SourceControlShareLevel;
}

export interface PeerPlacementRow {
  environmentId: string;
  name: string;
  preference: PlacementPreference;
  cpuLoad: number | null;
  memoryUsed: number | null;
  reachable: boolean;
}

export interface PeerEnvironmentsState {
  environments: PeerEnvironmentView[];
  /** Labs switch: environment links and delegation; off by default. */
  linksEnabled: boolean;
  /** Auto-balance of new threads across connected machines; off by default. */
  autoBalance: boolean;
  /** This Mac's own placement preference. */
  localPlacement: PlacementPreference;
  /** This machine's own sharing of source-control access with linked environments. */
  sharesSourceControl: SourceControlShareLevel;
  /** Shared labels of grouped checkouts (row 3063), keyed by the lower-cased project name. */
  groupLabels: Record<string, string>;
  lastCheckAt: number | null;
}

const addressSchema = z.string().trim().min(1).max(260);

export const peerEnvironmentsActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("add"),
    /** `https://host:port/#fp=<sha256>` as shown by the host's pairing QR code, or `host:port`. */
    address: addressSchema,
    /** Required when `address` carries no `#fp=` part. */
    fingerprint: z.string().trim().max(120).optional(),
    code: z.string().trim().min(4).max(32),
    name: z.string().trim().min(1).max(64).optional(),
    kind: z.enum(ROUTE_KINDS).optional(),
    /** Link this machine's environment to the other one (needs the pairing code for linking). */
    linkAccess: z.enum(LINK_ACCESS_MODES).optional(),
  }),
  z.object({
    type: z.literal("addRoute"),
    environmentId: z.string().min(1).max(64),
    address: addressSchema,
    kind: z.enum(ROUTE_KINDS),
  }),
  z.object({ type: z.literal("moveRoute"), environmentId: z.string().min(1).max(64), routeId: z.string().min(1).max(64), direction: z.union([z.literal(-1), z.literal(1)]) }),
  z.object({ type: z.literal("removeRoute"), environmentId: z.string().min(1).max(64), routeId: z.string().min(1).max(64) }),
  z.object({ type: z.literal("reconnect"), environmentId: z.string().min(1).max(64) }),
  z.object({ type: z.literal("remove"), environmentId: z.string().min(1).max(64) }),
  z.object({ type: z.literal("setLinksEnabled"), enabled: z.boolean() }),
  z.object({ type: z.literal("setAutoBalance"), enabled: z.boolean() }),
  z.object({ type: z.literal("setPlacement"), environmentId: z.string().min(1).max(64), preference: z.enum(PLACEMENT_PREFERENCES) }),
  z.object({
    type: z.literal("delegate"),
    environmentId: z.string().min(1).max(64),
    projectId: z.string().min(1).max(128).optional(),
    projectName: z.string().min(1).max(200).optional(),
    prompt: z.string().trim().min(1).max(20_000),
    parentTaskId: z.string().min(1).max(512).optional(),
  }),
  z.object({ type: z.literal("markDelegationDelivered"), id: z.string().min(1).max(64) }),
  z.object({ type: z.literal("setLocalPlacement"), preference: z.enum(PLACEMENT_PREFERENCES) }),
  z.object({ type: z.literal("setSourceControl"), environmentId: z.string().min(1).max(64), level: z.enum(SOURCE_CONTROL_SHARE_LEVELS) }),
  z.object({ type: z.literal("setSharesSourceControl"), level: z.enum(SOURCE_CONTROL_SHARE_LEVELS) }),
  z.object({ type: z.literal("revokeLink"), environmentId: z.string().min(1).max(64) }),
  z.object({ type: z.literal("renewLink"), environmentId: z.string().min(1).max(64) }),
  /** Row 3063: the shared label of a grouped checkout (a project open on two or more machines); empty clears it. */
  z.object({ type: z.literal("setGroupLabel"), project: z.string().trim().min(1).max(200), label: z.string().trim().max(80) }),
]);
export type PeerEnvironmentsAction = z.infer<typeof peerEnvironmentsActionSchema>;

/** Read-only questions the Settings page asks Main; none changes a saved environment. */
export const peerEnvironmentsQuerySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("placement") }),
  z.object({ type: z.literal("delegations") }),
  z.object({ type: z.literal("placeDraft"), draftId: z.string().min(1).max(128) }),
  z.object({ type: z.literal("overrideDraft"), draftId: z.string().min(1).max(128), environmentId: z.string().min(1).max(64) }),
  z.object({ type: z.literal("projectGroups") }),
  z.object({ type: z.literal("usage"), environmentIds: z.array(z.string().min(1).max(64)).max(32).optional() }),
  z.object({ type: z.literal("topologyLinks") }),
  z.object({ type: z.literal("remoteThreads"), environmentId: z.string().min(1).max(64) }),
  z.object({
    type: z.literal("routePullRequest"),
    repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u),
    number: z.number().int().positive().max(10_000_000),
    operation: z.enum(["pr-view", "pr-comment"]),
    body: z.string().min(1).max(10_000).optional(),
  }),
]);
export type PeerEnvironmentsQuery = z.infer<typeof peerEnvironmentsQuerySchema>;

/** A project open on two or more machines (row 3063): its members, the shared label and whether this client may edit it. */
export interface ProjectGroupView {
  /** The project's name as the first machine spells it; groups match names case-insensitively. */
  project: string;
  label: string | null;
  members: Array<{ environmentId: string; name: string; canOperate: boolean }>;
  /** True only when this client holds `orchestration:operate` on every member machine. */
  canEdit: boolean;
  /** Why editing is refused, naming the machines that lack the permission. */
  reason?: string;
}

/** The machine id for this Mac in placement answers. */
export const LOCAL_PLACEMENT_ID = "local";

export type PeerEnvironmentsQueryResult =
  | { type: "placement"; rows: PeerPlacementRow[] }
  | { type: "delegations"; records: DelegationRecord[] }
  | { type: "placeDraft"; draftId: string; autoBalance: boolean; decision: PlacementDecision; chosen: { environmentId: string; source: "auto" | "manual" } | null; rows: PeerPlacementRow[] }
  | { type: "projectGroups"; groups: ProjectGroupView[] }
  | { type: "usage"; usage: AggregatedUsage; reports: EnvironmentUsageReport[] }
  | { type: "topologyLinks"; edges: PeerTransitiveEdge[] }
  | { type: "remoteThreads"; result: RemoteThreadsReadOnlyResult }
  | { type: "routePullRequest"; answer: SourceControlAnswer & { environmentId?: string }; tried: Array<{ environmentId: string; outcome: SourceControlOutcome }> };

/** Splits an environment address into host, port and the optional pinned fingerprint. */
export function parseEnvironmentAddress(
  raw: string,
): { host: string; port: number; fingerprint?: string } | { error: string } {
  const trimmed = raw.trim();
  const withScheme = /^https:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { error: "Enter the address as host:port, or paste the link the other Mac shows." };
  }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  if (!host) return { error: "Enter the address as host:port." };
  const port = url.port ? Number(url.port) : 47831;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "The port must be between 1 and 65535." };
  const fp = /(?:^|[#&])fp=([0-9A-Fa-f:]{32,200})/u.exec(url.hash)?.[1];
  return { host, port, ...(fp ? { fingerprint: fp.replace(/:/gu, "").toLowerCase() } : {}) };
}
