// Live node-and-edge SVG agent topology view for Agent Manager (Wave 11D #16).
import { memo, useMemo } from "react";
import { cn } from "@/components/lib/utils.js";
import { Empty } from "@/components/ui/empty.js";
import type { AgentManagerEntry, AgentManagerGroup } from "@/agent-manager/agentManagerModel.js";
import {
  buildAgentTopologyGraph,
  type TopologyNodeTone,
} from "@/agent-manager/agentTopologyGraphModel.js";

export interface AgentTopologyGraphViewProps {
  groups: readonly AgentManagerGroup[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
  onOpen: (entry: AgentManagerEntry) => void;
}

const DOT_TONE_CLASS: Record<TopologyNodeTone, string> = {
  running: "bg-brand animate-pulse",
  attention: "bg-warning",
  error: "bg-destructive",
  idle: "bg-foreground-subtlest",
};

const EDGE_STROKE_CLASS: Record<TopologyNodeTone, string> = {
  running: "stroke-brand/65",
  attention: "stroke-warning/70",
  error: "stroke-destructive/65",
  idle: "stroke-border",
};

function AgentTopologyGraphViewImpl({
  groups,
  selectedKey,
  onSelect,
  onOpen,
}: AgentTopologyGraphViewProps) {
  const layout = useMemo(() => buildAgentTopologyGraph(groups), [groups]);

  if (layout.runs.length === 0) {
    return (
      <div
        data-testid="agent-manager-topology-empty"
        className="rounded-xl border border-border/80 bg-card/82 px-5 py-4 shadow-xs"
      >
        <Empty
          className="items-start px-0 py-1 text-left"
          title="No active runs in topology"
          description="Start a task or clear active filters to inspect workspace-to-agent relationships."
        />
      </div>
    );
  }

  return (
    <div
      data-testid="agent-manager-topology-graph"
      className="relative min-h-0 flex-1 overflow-auto rounded-xl border border-border/80 bg-surface/55 p-2 [scrollbar-gutter:stable]"
    >
      <div
        className="relative"
        style={{ width: layout.width, height: layout.height, minWidth: "100%" }}
      >
        <svg
          width={layout.width}
          height={layout.height}
          className="pointer-events-none absolute inset-0"
          aria-hidden="true"
        >
          {layout.edges.map((edge) => {
            const midX = Math.round((edge.fromX + edge.toX) / 2);
            const path = `M ${edge.fromX} ${edge.fromY} C ${midX} ${edge.fromY}, ${midX} ${edge.toY}, ${edge.toX} ${edge.toY}`;
            return (
              <path
                key={edge.id}
                d={path}
                fill="none"
                strokeWidth={edge.tone === "running" ? 1.75 : 1.25}
                className={EDGE_STROKE_CLASS[edge.tone]}
              />
            );
          })}
        </svg>

        {layout.hubs.map((hub) => (
          <div
            key={hub.id}
            data-testid="agent-topology-hub"
            style={{ left: hub.x, top: hub.y, width: hub.width, height: hub.height }}
            className="absolute flex items-center justify-between gap-2 rounded-lg border border-border/85 bg-card px-3 shadow-2xs"
          >
            <span className="min-w-0 truncate text-ui-sm font-medium text-foreground">
              {hub.label}
            </span>
            <span className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-ui-xs tabular-nums text-foreground-subtle">
              {hub.runCount}
            </span>
          </div>
        ))}

        {layout.runs.map((run) => {
          const isSelected = run.key === selectedKey;
          return (
            <button
              key={run.key}
              type="button"
              data-testid="agent-topology-node"
              aria-pressed={isSelected}
              onClick={() => onSelect(run.key)}
              onDoubleClick={() => onOpen(run.entry)}
              style={{ left: run.x, top: run.y, width: run.width, height: run.height }}
              className={cn(
                "absolute flex items-center gap-2.5 rounded-lg border px-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isSelected
                  ? "border-brand/60 bg-selected shadow-xs"
                  : "border-border/80 bg-card/90 hover:border-border-hover hover:bg-hover/70",
              )}
            >
              <span
                aria-hidden="true"
                className={cn("size-2 shrink-0 rounded-full", DOT_TONE_CLASS[run.tone])}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui-sm font-medium text-foreground">
                  {run.title}
                </span>
                <span className="block truncate text-ui-xs text-foreground-subtle">
                  {run.subtitle}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export const AgentTopologyGraphView = memo(AgentTopologyGraphViewImpl);
