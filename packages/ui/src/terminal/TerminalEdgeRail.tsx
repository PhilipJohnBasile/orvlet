// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bottom edge rail of the terminal (specs/side-pane-layout.md, "Edge rail"): in the split grid every
// terminal is a pane with its own cluster; otherwise one cluster holds every terminal. The pressed icon
// is the terminal shown. Folding hides the bottom pane without ending any terminal, and dropping an icon
// on a boundary opens a new terminal pane (the split grid) there.
import { SquareTerminal } from "lucide-react";
import { EdgeRail } from "@/app-shell/EdgeRail.js";
import { buildRailClusters, useEdgeRailStore } from "@/lib/edgeRail.js";

export function TerminalEdgeRail({
  sessions,
  activeSessionId,
  gridActive,
  onActivate,
  onFold,
  onCreatePane,
}: {
  sessions: ReadonlyArray<{ id: string; title: string }>;
  activeSessionId: string;
  gridActive: boolean;
  onActivate: (sessionId: string) => void;
  onFold: () => void;
  onCreatePane: () => void;
}) {
  const enabled = useEdgeRailStore((state) => state.enabled);
  if (!enabled || sessions.length === 0) return null;
  const clusters = buildRailClusters(
    gridActive
      ? sessions.map((session) => ({ region: session.id, activeTabId: session.id, tabs: [session] }))
      : [{ region: "terminals", activeTabId: activeSessionId, tabs: [...sessions] }],
  );
  return (
    <EdgeRail
      edge="bottom"
      label="Terminal rail"
      testAttribute="data-terminal-edge-rail"
      clusters={clusters}
      renderIcon={() => <SquareTerminal className="size-4" />}
      onActivate={onActivate}
      onFold={() => onFold()}
      onCreatePane={() => onCreatePane()}
    />
  );
}
