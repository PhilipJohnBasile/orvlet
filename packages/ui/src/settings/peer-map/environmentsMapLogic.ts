/**
 * Pure graph, layout, search, neighborhood, and viewport logic for the Machine Topology Map
 * (specs/peer-environments.md, "Interactive Machine Topology Map UI").
 * Zero React, DOM, or I/O dependencies.
 */
import {
  routeLabel,
  type LinkAccessMode,
  type PeerEnvironmentView,
  type PeerTransitiveEdge,
  type RouteKind,
} from "@orvlet/shared/peer-environments";

export const TOPOLOGY_LOCAL_NODE_ID = "local";
const EXPIRING_SOON_MS = 7 * 24 * 60 * 60_000;

export type TopologyLinkHealth = "active" | "expiring-soon" | "expired" | "revoked" | "paired";

export type TopologyNode =
  | {
      readonly id: string;
      readonly kind: "local";
      readonly label: string;
      readonly linksEnabled: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "environment";
      readonly environmentId: string;
      readonly label: string;
      readonly hostName: string | null;
      readonly fingerprint: string;
      readonly connected: boolean;
      readonly activeRouteKind: RouteKind | null;
      readonly activeRouteLabel: string | null;
      readonly routeCount: number;
      readonly linkAccess: LinkAccessMode | null;
      readonly linkHealth: TopologyLinkHealth;
      readonly expiresAt: number | null;
      readonly canBrokerTransitive: boolean;
      readonly error: string | null;
    }
  | {
      readonly id: string;
      readonly kind: "transitive";
      readonly fingerprint: string;
      readonly label: string;
      readonly hostName: string | null;
      readonly addresses: readonly string[];
      readonly connectedOnPeer: boolean;
      readonly viaEnvironmentIds: readonly string[];
      readonly brokerEnvironmentId: string | null;
      readonly brokerEnvironmentName: string | null;
    };

export type TopologyEdge =
  | {
      readonly id: string;
      readonly kind: "direct";
      readonly from: string;
      readonly to: string;
      readonly routeKind: RouteKind | null;
      readonly routeAddress: string | null;
      readonly connected: boolean;
      readonly linkAccess: LinkAccessMode | null;
      readonly health: TopologyLinkHealth;
    }
  | {
      readonly id: string;
      readonly kind: "transitive";
      readonly from: string;
      readonly to: string;
      readonly viaEnvironmentId: string;
      readonly viaEnvironmentName: string;
      readonly targetConnected: boolean;
      readonly linkAccess: LinkAccessMode | null;
      readonly health: TopologyLinkHealth;
      readonly canBroker: boolean;
    };

export interface TopologyGraph {
  readonly nodes: readonly TopologyNode[];
  readonly edges: readonly TopologyEdge[];
}

export interface TopologySummary {
  readonly totalMachines: number;
  readonly connectedMachines: number;
  readonly activeLinks: number;
  readonly attentionLinks: number;
  readonly transitiveMachines: number;
}

export const topologyEnvironmentNodeId = (environmentId: string): string => `env:${environmentId}`;
export const topologyTransitiveNodeId = (fingerprint: string): string => `peer:${fingerprint.toLowerCase()}`;

export function classifyLinkHealth(
  link: PeerEnvironmentView["link"] | { state: "active" | "expired" | "revoked"; expiresAt: number } | null,
  now: number,
): TopologyLinkHealth {
  if (!link) return "paired";
  if (link.state === "revoked") return "revoked";
  if (link.state === "expired" || now >= link.expiresAt) return "expired";
  if (link.expiresAt - now <= EXPIRING_SOON_MS) return "expiring-soon";
  return "active";
}

export function formatExpiryCountdown(expiresAt: number, now: number): string {
  const remaining = expiresAt - now;
  if (remaining <= 0) return "Expired";
  const hours = Math.floor(remaining / 3_600_000);
  if (hours < 1) {
    const minutes = Math.max(1, Math.ceil(remaining / 60_000));
    return `${minutes}m left`;
  }
  if (hours < 48) return `${hours}h left`;
  const days = Math.ceil(remaining / (24 * 3_600_000));
  return `${days}d left`;
}

/**
 * Builds the deduplicated topology graph:
 * - Column 0: This Mac (`local`)
 * - Column 1: Directly saved peer environments (`env:<id>`)
 * - Column 2: Transitive targets learned via connected peers (`peer:<fp>`), merged into Column 1
 *   when this Mac already holds a direct entry with the same pinned certificate fingerprint.
 */
export function buildTopologyGraph(input: {
  localName: string;
  linksEnabled: boolean;
  environments: readonly PeerEnvironmentView[];
  transitiveEdges?: readonly PeerTransitiveEdge[];
  now: number;
}): TopologyGraph {
  const nodes = new Map<string, TopologyNode>([
    [
      TOPOLOGY_LOCAL_NODE_ID,
      { id: TOPOLOGY_LOCAL_NODE_ID, kind: "local", label: input.localName || "This Mac", linksEnabled: input.linksEnabled },
    ],
  ]);
  const edges: TopologyEdge[] = [];
  const directByFingerprint = new Map<string, string>();
  const envById = new Map<string, PeerEnvironmentView>();

  for (const env of input.environments) {
    envById.set(env.id, env);
    const id = topologyEnvironmentNodeId(env.id);
    directByFingerprint.set(env.fingerprint.toLowerCase(), id);
    const activeRoute = env.routes.find((route) => route.inUse) ?? env.routes[0] ?? null;
    const health = classifyLinkHealth(env.link, input.now);
    const canBrokerTransitive =
      input.linksEnabled &&
      env.connected &&
      env.link !== null &&
      env.link.state === "active" &&
      env.link.access === "full" &&
      health !== "expired" &&
      health !== "revoked";

    nodes.set(id, {
      id,
      kind: "environment",
      environmentId: env.id,
      label: env.name,
      hostName: env.hostName,
      fingerprint: env.fingerprint,
      connected: env.connected,
      activeRouteKind: activeRoute?.kind ?? null,
      activeRouteLabel: activeRoute ? routeLabel(activeRoute) : null,
      routeCount: env.routes.length,
      linkAccess: env.link?.access ?? null,
      linkHealth: health,
      expiresAt: env.link?.expiresAt ?? null,
      canBrokerTransitive,
      error: env.error,
    });

    edges.push({
      id: `direct:${TOPOLOGY_LOCAL_NODE_ID}>${id}`,
      kind: "direct",
      from: TOPOLOGY_LOCAL_NODE_ID,
      to: id,
      routeKind: activeRoute?.kind ?? null,
      routeAddress: activeRoute ? routeLabel(activeRoute) : null,
      connected: env.connected,
      linkAccess: env.link?.access ?? null,
      health,
    });
  }

  const seenTransitiveEdgeIds = new Set<string>();
  for (const item of input.transitiveEdges ?? []) {
    const fromId = topologyEnvironmentNodeId(item.viaEnvironmentId);
    if (!nodes.has(fromId)) continue;
    const fp = item.target.fingerprint.toLowerCase();
    const directTargetId = directByFingerprint.get(fp);
    const toId = directTargetId ?? topologyTransitiveNodeId(fp);
    if (toId === fromId) continue;

    const viaEnv = envById.get(item.viaEnvironmentId);
    const canBroker =
      input.linksEnabled &&
      item.viaConnected &&
      viaEnv?.link?.state === "active" &&
      viaEnv.link.access === "full";

    if (!directTargetId) {
      const existing = nodes.get(toId);
      if (!existing || existing.kind !== "transitive") {
        nodes.set(toId, {
          id: toId,
          kind: "transitive",
          fingerprint: fp,
          label: item.target.name,
          hostName: item.target.hostName,
          addresses: item.target.addresses,
          connectedOnPeer: item.target.connected,
          viaEnvironmentIds: [item.viaEnvironmentId],
          brokerEnvironmentId: canBroker ? item.viaEnvironmentId : null,
          brokerEnvironmentName: canBroker ? item.viaEnvironmentName : null,
        });
      } else {
        const viaIds = existing.viaEnvironmentIds.includes(item.viaEnvironmentId)
          ? existing.viaEnvironmentIds
          : [...existing.viaEnvironmentIds, item.viaEnvironmentId];
        nodes.set(toId, {
          ...existing,
          connectedOnPeer: existing.connectedOnPeer || item.target.connected,
          viaEnvironmentIds: viaIds,
          brokerEnvironmentId: existing.brokerEnvironmentId ?? (canBroker ? item.viaEnvironmentId : null),
          brokerEnvironmentName: existing.brokerEnvironmentName ?? (canBroker ? item.viaEnvironmentName : null),
        });
      }
    }

    const edgeId = `transitive:${fromId}>${toId}`;
    if (seenTransitiveEdgeIds.has(edgeId)) continue;
    seenTransitiveEdgeIds.add(edgeId);
    edges.push({
      id: edgeId,
      kind: "transitive",
      from: fromId,
      to: toId,
      viaEnvironmentId: item.viaEnvironmentId,
      viaEnvironmentName: item.viaEnvironmentName,
      targetConnected: item.target.connected,
      linkAccess: item.target.link?.access ?? null,
      health: classifyLinkHealth(item.target.link, input.now),
      canBroker,
    });
  }

  return { nodes: [...nodes.values()], edges };
}

/** Case-insensitive search across node label, host name, route address, and access level. */
export function searchTopologyNodes(graph: TopologyGraph, rawQuery: string): string[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  return graph.nodes
    .filter((node) => {
      if (node.label.toLowerCase().includes(q)) return true;
      if (node.kind === "environment") {
        return (
          (node.hostName?.toLowerCase().includes(q) ?? false) ||
          (node.activeRouteLabel?.toLowerCase().includes(q) ?? false) ||
          (node.linkAccess?.toLowerCase().includes(q) ?? false)
        );
      }
      if (node.kind === "transitive") {
        return (
          (node.hostName?.toLowerCase().includes(q) ?? false) ||
          node.addresses.some((addr) => addr.toLowerCase().includes(q))
        );
      }
      return false;
    })
    .map((node) => node.id);
}

/** 1-hop neighborhood of the focused node (links do not implicitly chain permissions). */
export function topologyNeighborhood(
  graph: TopologyGraph,
  focusNodeId: string | null,
): { nodes: ReadonlySet<string>; edges: ReadonlySet<string> } {
  if (!focusNodeId) return { nodes: new Set(), edges: new Set() };
  const nodes = new Set<string>([focusNodeId]);
  const edges = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.from === focusNodeId || edge.to === focusNodeId) {
      edges.add(edge.id);
      nodes.add(edge.from);
      nodes.add(edge.to);
    }
  }
  return { nodes, edges };
}

export function topologySummary(graph: TopologyGraph): TopologySummary {
  let totalMachines = 0;
  let connectedMachines = 0;
  let activeLinks = 0;
  let attentionLinks = 0;
  let transitiveMachines = 0;
  for (const node of graph.nodes) {
    if (node.kind === "environment") {
      totalMachines += 1;
      if (node.connected) connectedMachines += 1;
      if (node.linkAccess !== null) {
        if (node.linkHealth === "active" || node.linkHealth === "expiring-soon") activeLinks += 1;
        if (node.linkHealth !== "active") attentionLinks += 1;
      }
    } else if (node.kind === "transitive") {
      transitiveMachines += 1;
    }
  }
  return { totalMachines, connectedMachines, activeLinks, attentionLinks, transitiveMachines };
}
