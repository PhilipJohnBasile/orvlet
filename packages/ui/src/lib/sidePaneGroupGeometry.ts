// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Group-tree geometry for layout presets (specs/layout-presets.md): the split shape of the
// side pane's explicit groups without any tabs, captured from the live pane and re-applied to
// the current scope. Applying never closes a tab: tabs of a group that the new shape lacks move to
// its first group. A small bridge store carries the live shape and an apply request between
// Settings and the side pane owner (useAppPanels).
import { create } from "zustand";
import {
  SIDE_PANE_REGIONS,
  getSidePaneTabRegion,
  resolveSidePaneRegionView,
  sidePaneGroupRegions,
  type SidePaneGroupNode,
  type SidePaneRegion,
  type SidePaneRegionScope,
} from "@/lib/sidePaneGroupTree.js";
import { sanitizeStoredSidePaneGroupTree } from "@/lib/sidePaneGroupTreeStore.js";
import { getVisibleSidePaneTabs, type WorkspaceSidePaneState } from "@/lib/workspaceSidePane.js";

const RATIO_TOLERANCE = 0.005;

/** Validates a stored or requested shape; a single group is `null`, anything unusable is `undefined`. */
export function sanitizeGroupGeometry(raw: unknown): SidePaneGroupNode | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object") return undefined;
  const leafLike = raw as { type?: unknown };
  if (leafLike.type === "leaf") return null;
  const stored = sanitizeStoredSidePaneGroupTree({ root: raw });
  return stored ? stored.root : undefined;
}

/** Same shape: same regions, directions and ratios (within tolerance); split ids are ignored. */
export function groupGeometryMatches(
  left: SidePaneGroupNode | null,
  right: SidePaneGroupNode | null,
): boolean {
  if (!left || !right) return !left && !right;
  if (left.type === "leaf" || right.type === "leaf") {
    return left.type === "leaf" && right.type === "leaf" && left.region === right.region;
  }
  return (
    left.direction === right.direction &&
    Math.abs(left.ratio - right.ratio) <= RATIO_TOLERANCE &&
    groupGeometryMatches(left.first, right.first) &&
    groupGeometryMatches(left.second, right.second)
  );
}

/** The live shape of the scope's groups, or null while there is one group. */
export function liveGroupGeometry(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneRegionScope,
): SidePaneGroupNode | null {
  const visible = state ? getVisibleSidePaneTabs(state.tabs, scope) : [];
  const view = resolveSidePaneRegionView(state, visible, scope);
  return view.isSplit ? view.root : null;
}

/**
 * Re-shapes the scope's groups to `root` (null collapses to one group). Tabs keep their group when
 * the new shape has it, otherwise they move to its first group; nothing is closed.
 */
export function applySidePaneGroupGeometry(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneRegionScope,
  root: SidePaneGroupNode | null,
): WorkspaceSidePaneState | null {
  if (!state) return state;
  const visible = getVisibleSidePaneTabs(state.tabs, scope);
  const view = resolveSidePaneRegionView(state, visible, scope);
  if (!root || root.type === "leaf") {
    if (!view.isSplit) return state;
    const visibleIds = new Set(visible.map((tab) => tab.id));
    return {
      ...state,
      lowerTabIds: (state.lowerTabIds ?? []).filter((id) => !visibleIds.has(id)),
      upperActiveTabId: undefined,
      lowerActiveTabId: undefined,
      regionSplit: null,
    };
  }
  const regions = sidePaneGroupRegions(root);
  const first = regions[0]!;
  const tabRegions: Record<string, SidePaneRegion> = { ...state.regionSplit?.tabRegions };
  const previousTarget = state.regionSplit?.target;
  for (const tab of visible) {
    const current = getSidePaneTabRegion(state, tab.id);
    tabRegions[tab.id] = regions.includes(current) ? current : first;
  }
  const activeTabIds: Partial<Record<SidePaneRegion, string>> = {};
  for (const region of regions) {
    const members = visible.filter((tab) => tabRegions[tab.id] === region);
    const preferred = view.groups.find((group) => group.region === region)?.activeTabId;
    const active = members.find((tab) => tab.id === preferred) ?? members[0];
    if (active) activeTabIds[region] = active.id;
  }
  const target = previousTarget && regions.includes(previousTarget) ? previousTarget : first;
  return {
    ...state,
    lowerTabIds: visible.filter((tab) => tabRegions[tab.id] === "lower").map((tab) => tab.id),
    regionSplit: { ...scope, target, root, tabRegions, activeTabIds },
  };
}

export const GROUP_GEOMETRY_REGIONS = SIDE_PANE_REGIONS;

interface GroupGeometryBridge {
  /** Published by the side pane owner for the active scope; undefined until it has published. */
  live: SidePaneGroupNode | null | undefined;
  pending: { root: SidePaneGroupNode | null; nonce: number } | null;
  publishLive: (root: SidePaneGroupNode | null) => void;
  request: (root: SidePaneGroupNode | null) => void;
  consume: (nonce: number) => void;
}

let nonce = 0;
export const useSidePaneGroupGeometryBridge = create<GroupGeometryBridge>()((set) => ({
  live: undefined,
  pending: null,
  publishLive: (root) =>
    set((state) =>
      state.live !== undefined && groupGeometryMatches(state.live, root) ? state : { live: root },
    ),
  request: (root) => set({ pending: { root, nonce: ++nonce } }),
  consume: (done) => set((state) => (state.pending?.nonce === done ? { pending: null } : state)),
}));
