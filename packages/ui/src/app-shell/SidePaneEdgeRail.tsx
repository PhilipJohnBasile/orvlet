// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { EdgeRail } from "@/app-shell/EdgeRail.js";
import { SidePaneTabIcon } from "@/app-shell/SidePaneTabTrigger.js";
import type { RailCluster } from "@/lib/edgeRail.js";
import type { WorkspaceSidePaneTab } from "@/lib/workspaceSidePane.js";

/**
 * A vertical toolbar rail on the outer edge of the side pane. Each group is a cluster of tool
 * icons; the icon of the tool a group shows is pressed, pressing it again folds the group, and an
 * icon dropped on a boundary between clusters (or after the last one) moves into a new group there.
 */
export function SidePaneEdgeRail({
  clusters,
  tabsById,
  dock,
  onActivate,
  onFold,
  onCreatePane,
}: {
  clusters: readonly RailCluster[];
  tabsById: ReadonlyMap<string, WorkspaceSidePaneTab>;
  dock: "right" | "left";
  onActivate: (tabId: string) => void;
  onFold: (region: string) => void;
  onCreatePane?: (tabId: string, afterRegion: string) => void;
}) {
  return (
    <EdgeRail
      edge={dock}
      label="Side pane rail"
      testAttribute="data-side-pane-edge-rail"
      clusters={clusters}
      renderIcon={({ tabId }) => {
        const tab = tabsById.get(tabId);
        return tab ? <SidePaneTabIcon tab={tab} /> : null;
      }}
      onActivate={onActivate}
      onFold={onFold}
      {...(onCreatePane ? { onCreatePane } : {})}
    />
  );
}
