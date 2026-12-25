// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Edge rail that mirrors the side pane's groups (specs/side-pane-layout.md, "Edge rail"): one
// cluster of icons per open group, hairlines between clusters, exactly one pressed icon per group,
// and a click on the pressed icon folds that group. Pure rules; the rail component renders them.
import { create } from "zustand";

export interface RailGroupInput {
  region: string;
  tabs: ReadonlyArray<{ id: string; title: string }>;
  activeTabId: string;
}

export interface RailItem {
  tabId: string;
  title: string;
  pressed: boolean;
}

export interface RailCluster {
  region: string;
  items: RailItem[];
  /** A hairline is drawn above every cluster except the first. */
  hairlineBefore: boolean;
}

/** Empty groups have no cluster. In every other group exactly one icon is pressed. */
export function buildRailClusters(groups: readonly RailGroupInput[]): RailCluster[] {
  const clusters: RailCluster[] = [];
  for (const group of groups) {
    if (group.tabs.length === 0) continue;
    const pressedId = group.tabs.some((tab) => tab.id === group.activeTabId)
      ? group.activeTabId
      : group.tabs[0]!.id;
    clusters.push({
      region: group.region,
      items: group.tabs.map((tab) => ({ tabId: tab.id, title: tab.title, pressed: tab.id === pressedId })),
      hairlineBefore: clusters.length > 0,
    });
  }
  return clusters;
}

export type RailClickAction = { kind: "fold"; region: string } | { kind: "activate"; tabId: string };

/** Clicking the pressed icon folds its group; clicking any other icon shows that tool. */
export function railClickAction(cluster: RailCluster, tabId: string): RailClickAction | null {
  const item = cluster.items.find((candidate) => candidate.tabId === tabId);
  if (!item) return null;
  return item.pressed ? { kind: "fold", region: cluster.region } : { kind: "activate", tabId };
}

export const EDGE_RAIL_STORAGE_KEY = "orvlet-edge-rail:v1";

function readStoredEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(EDGE_RAIL_STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

interface EdgeRailStore {
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
}

/** Renderer-local preference, off by default so the side pane looks as before until it is turned on. */
export const useEdgeRailStore = create<EdgeRailStore>()((set) => ({
  enabled: readStoredEnabled(),
  setEnabled: (enabled) => {
    set({ enabled });
    try {
      localStorage.setItem(EDGE_RAIL_STORAGE_KEY, enabled ? "on" : "off");
    } catch {
      // No writable storage: the live window keeps the choice.
    }
  },
}));
