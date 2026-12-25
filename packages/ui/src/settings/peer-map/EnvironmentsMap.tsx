// Interactive Machine Topology Map (specs/peer-environments.md):
// SVG + accessible HTML overlay showing This Mac, directly linked peer machines, live
// reachability/access badges, transitive reachability edges, search, pan/zoom/fit, and
// a click-to-inspect drawer with read-only remote thread preview + one-click Connect.
import { useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { Laptop, Link2, Maximize2, Minus, Plus, Search, Server } from "lucide-react";
import type {
  PeerEnvironmentView,
  PeerEnvironmentsAction,
  PeerEnvironmentsState,
  PeerReadOnlyThreadSummary,
  PeerTransitiveEdge,
  RemoteThreadsReadOnlyResult,
} from "@orvlet/shared/peer-environments";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { EnvironmentInspectorDrawer } from "./EnvironmentInspectorDrawer.js";
import {
  fitTopologyView,
  layoutTopologyGraph,
  zoomTopologyView,
  type TopologyViewTransform,
} from "./environmentsMapLayout.js";
import {
  buildTopologyGraph,
  formatExpiryCountdown,
  searchTopologyNodes,
  TOPOLOGY_LOCAL_NODE_ID,
  topologyNeighborhood,
  topologySummary,
  type TopologyEdge,
  type TopologyLinkHealth,
  type TopologyNode,
} from "./environmentsMapLogic.js";

const VIEWPORT_WIDTH = 720;
const VIEWPORT_HEIGHT = 280;

function edgeColorClass(edge: TopologyEdge): string {
  if (edge.kind === "transitive") {
    if (edge.health === "expired" || edge.health === "revoked") return "text-destructive";
    return edge.targetConnected ? "text-foreground-subtle" : "text-foreground-subtlest";
  }
  if (!edge.connected || edge.health === "expired" || edge.health === "revoked") return "text-destructive";
  if (edge.health === "expiring-soon") return "text-warning";
  return "text-success";
}

function statusDotClass(connected: boolean, health: TopologyLinkHealth): string {
  if (!connected || health === "expired" || health === "revoked") return "bg-destructive";
  if (health === "expiring-soon") return "bg-warning";
  return "bg-success";
}

function accessBadgeLabel(access: "full" | "limited" | "read" | null): string {
  if (access === "full") return "Full";
  if (access === "limited") return "Limited";
  if (access === "read") return "Read only";
  return "Paired";
}

export interface EnvironmentsMapProps {
  state: PeerEnvironmentsState;
  transitiveEdges: readonly PeerTransitiveEdge[];
  busy: boolean;
  localName?: string;
  now?: number;
  act: (action: PeerEnvironmentsAction) => void;
  listRemoteThreadsReadOnly?: (environmentId: string) => Promise<RemoteThreadsReadOnlyResult>;
  onConnectThread?: (environment: PeerEnvironmentView, thread: PeerReadOnlyThreadSummary) => void;
  onOpenLinkSeveral: (presetBrokerId?: string, presetTargetLabel?: string) => void;
}

export function EnvironmentsMap({
  state,
  transitiveEdges,
  busy,
  localName = "This Mac",
  now: nowProp,
  act,
  listRemoteThreadsReadOnly,
  onConnectThread,
  onOpenLinkSeveral,
}: EnvironmentsMapProps) {
  const now = nowProp ?? Date.now();
  const [query, setQuery] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [manualView, setManualView] = useState<TopologyViewTransform | null>(null);
  const dragRef = useRef<{ x: number; y: number; origin: TopologyViewTransform } | null>(null);

  const graph = useMemo(
    () =>
      buildTopologyGraph({
        localName,
        linksEnabled: state.linksEnabled,
        environments: state.environments,
        transitiveEdges,
        now,
      }),
    [localName, state.linksEnabled, state.environments, transitiveEdges, now],
  );
  const layout = useMemo(() => layoutTopologyGraph(graph), [graph]);
  const summary = useMemo(() => topologySummary(graph), [graph]);
  const fittedView = useMemo(
    () => fitTopologyView(layout, { width: VIEWPORT_WIDTH, height: Math.max(VIEWPORT_HEIGHT, Math.min(420, layout.height)) }),
    [layout],
  );
  const view = manualView ?? fittedView;
  const canvasHeight = Math.max(VIEWPORT_HEIGHT, Math.min(420, layout.height));

  const matches = useMemo(() => {
    const ids = searchTopologyNodes(graph, query);
    return query.trim() === "" ? null : new Set(ids);
  }, [graph, query]);

  const activeNode: TopologyNode | null = useMemo(
    () => (selectedNodeId ? (graph.nodes.find((node) => node.id === selectedNodeId) ?? null) : null),
    [graph.nodes, selectedNodeId],
  );
  const activeEnvironment: PeerEnvironmentView | null = useMemo(
    () =>
      activeNode?.kind === "environment"
        ? (state.environments.find((env) => env.id === activeNode.environmentId) ?? null)
        : null,
    [activeNode, state.environments],
  );
  const neighborhood = useMemo(
    () => topologyNeighborhood(graph, activeNode?.id ?? null),
    [graph, activeNode],
  );

  const zoom = (factor: number) => {
    setManualView(zoomTopologyView(view, factor, { x: VIEWPORT_WIDTH / 2, y: canvasHeight / 2 }));
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    zoom(Math.exp(-event.deltaY * 0.004));
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    dragRef.current = { x: event.clientX, y: event.clientY, origin: view };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = event.clientX - dragRef.current.x;
    const dy = event.clientY - dragRef.current.y;
    setManualView({
      scale: dragRef.current.origin.scale,
      x: dragRef.current.origin.x + dx,
      y: dragRef.current.origin.y + dy,
    });
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const handleNodeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      const next = graph.nodes[(index + 1) % graph.nodes.length];
      if (next) setSelectedNodeId(next.id);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = graph.nodes[(index - 1 + graph.nodes.length) % graph.nodes.length];
      if (prev) setSelectedNodeId(prev.id);
    } else if (event.key === "Escape") {
      setSelectedNodeId(null);
    }
  };

  return (
    <div className="border-t border-border" data-testid="peer-environments-map">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
            <Input
              aria-label="Filter machines"
              placeholder="Filter machines…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="h-7 w-48 pl-8 text-ui-sm"
              data-testid="peer-map-search"
            />
          </div>
          <span className="text-ui-sm text-foreground-subtle" data-testid="peer-map-summary">
            {summary.totalMachines === 0
              ? "No peer machines saved"
              : `${summary.connectedMachines}/${summary.totalMachines} connected · ${summary.activeLinks} active links${summary.transitiveMachines > 0 ? ` · ${summary.transitiveMachines} transitive` : ""}`}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Zoom out" data-testid="peer-map-zoom-out" onClick={() => zoom(0.85)}>
            <Minus className="size-3.5" />
          </Button>
          <Button type="button" size="sm" variant="ghost" aria-label="Fit map" data-testid="peer-map-fit" onClick={() => setManualView(null)}>
            <Maximize2 className="size-3.5" />
            Fit
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Zoom in" data-testid="peer-map-zoom-in" onClick={() => zoom(1.18)}>
            <Plus className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid="peer-map-link-several"
            onClick={() => onOpenLinkSeveral()}
          >
            <Link2 className="size-3.5" />
            Link several…
          </Button>
        </div>
      </div>

      <div
        className="relative overflow-hidden bg-background select-none"
        style={{ height: `${canvasHeight}px` }}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
        data-testid="peer-map-canvas"
      >
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={{
            width: `${layout.width}px`,
            height: `${layout.height}px`,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          }}
        >
          <svg
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            className="pointer-events-none absolute inset-0 overflow-visible"
            aria-hidden="true"
          >
            {graph.edges.map((edge) => {
              const geom = layout.edges.get(edge.id);
              if (!geom) return null;
              const dimmed = activeNode !== null && !neighborhood.edges.has(edge.id);
              const dashed = edge.kind === "transitive" || (edge.kind === "direct" && !edge.connected);
              return (
                <g key={edge.id} className={`${edgeColorClass(edge)} ${dimmed ? "opacity-25" : "opacity-90"}`} data-testid={`peer-map-edge-${edge.id}`}>
                  <path
                    d={geom.d}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={edge.kind === "direct" && edge.linkAccess === "full" ? 2.25 : 1.5}
                    strokeDasharray={dashed ? "5 4" : undefined}
                  />
                  <circle cx={geom.arrowX} cy={geom.arrowY} r={3} fill="currentColor" />
                </g>
              );
            })}
          </svg>

          {graph.nodes.map((node, index) => {
            const rect = layout.nodes.get(node.id);
            if (!rect) return null;
            const isSelected = activeNode?.id === node.id;
            const dimmed =
              (matches !== null && !matches.has(node.id)) ||
              (activeNode !== null && !neighborhood.nodes.has(node.id));
            return (
              <button
                key={node.id}
                type="button"
                data-testid={`peer-map-node-${node.id}`}
                data-selected={isSelected ? "true" : "false"}
                onClick={() => setSelectedNodeId((current) => (current === node.id ? null : node.id))}
                onKeyDown={(event) => handleNodeKeyDown(event, index)}
                style={{ left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` }}
                className={`absolute flex flex-col justify-between rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  isSelected
                    ? "border-primary bg-card-selected"
                    : node.id === TOPOLOGY_LOCAL_NODE_ID
                      ? "border-border-hover bg-card hover:bg-surface-hover"
                      : "border-card-border bg-card hover:border-border-hover hover:bg-surface-hover"
                } ${dimmed ? "opacity-35" : "opacity-100"}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    {node.kind === "local" ? (
                      <Laptop className="size-3.5 shrink-0 text-primary" />
                    ) : (
                      <Server className="size-3.5 shrink-0 text-foreground-subtle" />
                    )}
                    <span className="truncate text-ui-sm font-medium text-foreground">{node.label}</span>
                  </span>
                  {node.kind === "environment" ? (
                    <Badge variant="outline" className="shrink-0">
                      {accessBadgeLabel(node.linkAccess)}
                    </Badge>
                  ) : node.kind === "transitive" ? (
                    <Badge variant="outline" className="shrink-0">
                      Via peer
                    </Badge>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
                  {node.kind === "local" ? (
                    <span>{node.linksEnabled ? "Links on" : "Links off"}</span>
                  ) : node.kind === "environment" ? (
                    <>
                      <span className="flex items-center gap-1.5">
                        <span className={`size-2 rounded-full ${statusDotClass(node.connected, node.linkHealth)}`} />
                        <span>{node.connected ? "Connected" : node.linkHealth === "revoked" ? "Revoked" : node.linkHealth === "expired" ? "Expired" : "Offline"}</span>
                      </span>
                      <span className="truncate font-mono">
                        {node.expiresAt ? formatExpiryCountdown(node.expiresAt, now) : node.activeRouteKind ?? "direct"}
                      </span>
                    </>
                  ) : (
                    <span className="truncate">
                      {node.brokerEnvironmentName ? `Broker: ${node.brokerEnvironmentName}` : "Transitive target"}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {activeNode ? (
        <EnvironmentInspectorDrawer
          node={activeNode}
          environment={activeEnvironment}
          busy={busy}
          now={now}
          act={act}
          listRemoteThreadsReadOnly={listRemoteThreadsReadOnly}
          onConnectThread={onConnectThread}
          onOpenTransitiveBroker={(viaId, targetLabel) => onOpenLinkSeveral(viaId, targetLabel)}
          onClose={() => setSelectedNodeId(null)}
        />
      ) : null}
    </div>
  );
}
