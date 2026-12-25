// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A toolbar rail on one edge of a workspace region (specs/side-pane-layout.md, "Edge rail"): icons
// clustered per pane with hairlines, exactly one pressed icon per pane, a click on the pressed icon
// folds that pane, and dropping an icon on a boundary between clusters (or after the last one) creates
// a new pane there. The side pane, the sidebar and the bottom pane each mount one.
import { useState, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { railClickAction, type RailCluster } from "@/lib/edgeRail.js";

export type EdgeRailEdge = "left" | "right" | "bottom";

const DRAG_TYPE = "application/x-orvlet-rail-item";

export function EdgeRail({
  edge,
  label,
  clusters,
  renderIcon,
  onActivate,
  onFold,
  onCreatePane,
  testAttribute,
}: {
  edge: EdgeRailEdge;
  label: string;
  clusters: readonly RailCluster[];
  renderIcon: (item: { tabId: string; title: string }) => ReactNode;
  onActivate: (tabId: string) => void;
  onFold: (region: string) => void;
  /** Present when a new pane can be created: the dragged icon's id and the cluster the new pane follows. */
  onCreatePane?: (itemId: string, afterRegion: string) => void;
  /** Data attribute carrying the edge, for the region that owns this rail. */
  testAttribute?: string;
}) {
  const [dragging, setDragging] = useState(false);
  const [overBoundary, setOverBoundary] = useState<string | null>(null);
  if (clusters.length === 0) return null;
  const vertical = edge !== "bottom";
  const boundary = (afterRegion: string) =>
    onCreatePane ? (
      <div
        key={`boundary-${afterRegion}`}
        data-rail-boundary={afterRegion}
        data-drop-active={overBoundary === afterRegion ? "true" : undefined}
        aria-hidden="true"
        className={cn(
          "shrink-0 rounded-full transition-colors",
          vertical ? "mx-1 h-1.5 w-5" : "my-1 h-5 w-1.5",
          dragging && "bg-border",
          overBoundary === afterRegion && "bg-brand",
        )}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setOverBoundary(afterRegion);
        }}
        onDragLeave={() => setOverBoundary((current) => (current === afterRegion ? null : current))}
        onDrop={(event) => {
          const itemId = event.dataTransfer.getData(DRAG_TYPE);
          event.preventDefault();
          setOverBoundary(null);
          setDragging(false);
          if (itemId) onCreatePane?.(itemId, afterRegion);
        }}
      />
    ) : null;
  return (
    <div
      role="toolbar"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label={label}
      data-edge-rail={edge}
      {...(testAttribute ? { [testAttribute]: edge } : {})}
      className={cn(
        "absolute z-10 flex items-center gap-0 overflow-auto bg-background [app-region:no-drag]",
        vertical ? "inset-y-0 w-7 flex-col py-1" : "inset-x-0 h-7 flex-row px-1",
        edge === "left" && "left-0 border-r border-border/50",
        edge === "right" && "right-0 border-l border-border/50",
        edge === "bottom" && "bottom-0 border-t border-border/50",
      )}
    >
      {clusters.map((cluster) => (
        <div key={cluster.region} className={cn("flex items-center", vertical ? "w-full flex-col" : "flex-row")}>
          <div
            role="group"
            aria-label={`Group ${cluster.region}`}
            data-rail-cluster={cluster.region}
            className={cn(
              "flex items-center gap-0.5",
              vertical ? "w-full flex-col py-1" : "flex-row px-1",
              cluster.hairlineBefore &&
                (vertical ? "mt-1 border-t border-border/50 pt-2" : "ml-1 border-l border-border/50 pl-2"),
            )}
          >
            {cluster.items.map((item) => (
              <button
                key={item.tabId}
                type="button"
                draggable={Boolean(onCreatePane)}
                title={item.pressed ? `${item.title} (press to fold)` : item.title}
                aria-label={item.title}
                aria-pressed={item.pressed}
                data-rail-item={item.tabId}
                className={cn(
                  "flex size-6 items-center justify-center rounded-md text-foreground-subtle hover:bg-hover hover:text-foreground",
                  item.pressed && "bg-selected text-foreground",
                )}
                onDragStart={(event) => {
                  event.dataTransfer.setData(DRAG_TYPE, item.tabId);
                  event.dataTransfer.effectAllowed = "move";
                  setDragging(true);
                }}
                onDragEnd={() => {
                  setDragging(false);
                  setOverBoundary(null);
                }}
                onClick={() => {
                  const action = railClickAction(cluster, item.tabId);
                  if (action?.kind === "fold") onFold(action.region);
                  else if (action?.kind === "activate") onActivate(action.tabId);
                }}
              >
                {renderIcon({ tabId: item.tabId, title: item.title })}
              </button>
            ))}
          </div>
          {boundary(cluster.region)}
        </div>
      ))}
    </div>
  );
}
