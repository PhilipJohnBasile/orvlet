import {
  getVisibleSidePaneTabs,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "@/lib/workspaceSidePane.js";

export const SIDE_PANE_REGIONS = ["upper", "lower", "third", "fourth"] as const;
export type SidePaneRegion = (typeof SIDE_PANE_REGIONS)[number];
export type SidePaneSplitDirection = "horizontal" | "vertical";
export type SidePaneGroupNode =
  | { type: "leaf"; region: SidePaneRegion }
  | {
      type: "split";
      id: string;
      direction: SidePaneSplitDirection;
      ratio: number;
      first: SidePaneGroupNode;
      second: SidePaneGroupNode;
    };
export interface SidePaneRegionScope {
  workspaceKey: string | null;
  ownerTaskId: string | null;
}
export interface SidePaneGroup {
  region: SidePaneRegion;
  tabs: WorkspaceSidePaneTab[];
  activeTabId: string;
}
export interface SidePaneRegionView {
  groups: SidePaneGroup[];
  root: SidePaneGroupNode;
  upperTabs: WorkspaceSidePaneTab[];
  lowerTabs: WorkspaceSidePaneTab[];
  upperActiveTabId: string;
  lowerActiveTabId: string;
  isSplit: boolean;
}
export interface SidePaneGroupLayout {
  direction?: SidePaneSplitDirection;
  lowerRatio?: number;
}
const leaf = (region: SidePaneRegion): SidePaneGroupNode => ({ type: "leaf", region });
export function sidePaneGroupRegions(root: SidePaneGroupNode): SidePaneRegion[] {
  return root.type === "leaf"
    ? [root.region]
    : [...sidePaneGroupRegions(root.first), ...sidePaneGroupRegions(root.second)];
}
export function clampSidePaneSplitRatio(ratio: number): number {
  return Number.isFinite(ratio) ? Math.min(0.8, Math.max(0.2, ratio)) : 0.5;
}
export function hasExplicitSidePaneSplit(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneRegionScope | undefined,
): boolean {
  return Boolean(
    scope &&
    state?.regionSplit &&
    state.regionSplit.workspaceKey === scope.workspaceKey &&
    state.regionSplit.ownerTaskId === scope.ownerTaskId,
  );
}
function pickActive(
  tabs: readonly WorkspaceSidePaneTab[],
  candidates: readonly (string | undefined)[],
): string {
  return (
    candidates.find((id) => id && tabs.some((tab) => tab.id === id)) ??
    tabs.findLast((tab) => tab.type !== "browser-use" || !tab.deferAutomaticSelection)?.id ??
    ""
  );
}
function tabInScope(tab: WorkspaceSidePaneTab, scope: SidePaneRegionScope): boolean {
  return getVisibleSidePaneTabs([tab], scope).length === 1;
}
export function getSidePaneTabRegion(
  state: WorkspaceSidePaneState | null,
  tabId: string,
): SidePaneRegion {
  const split = state?.regionSplit;
  const tab = state?.tabs.find((candidate) => candidate.id === tabId);
  const mapped = split?.tabRegions?.[tabId];
  if (
    split?.root &&
    tab &&
    tabInScope(tab, split) &&
    mapped &&
    sidePaneGroupRegions(split.root).includes(mapped)
  )
    return mapped;
  return state?.lowerTabIds?.includes(tabId) ? "lower" : "upper";
}
function legacyRoot(isSplit: boolean, layout: SidePaneGroupLayout): SidePaneGroupNode {
  return isSplit
    ? {
        type: "split",
        id: "side-split-legacy",
        direction: layout.direction ?? "vertical",
        ratio: 1 - clampSidePaneSplitRatio(layout.lowerRatio ?? 0.5),
        first: leaf("upper"),
        second: leaf("lower"),
      }
    : leaf("upper");
}
export function resolveSidePaneRegionView(
  state: WorkspaceSidePaneState | null,
  visibleTabs: readonly WorkspaceSidePaneTab[],
  scope?: SidePaneRegionScope,
  layout: SidePaneGroupLayout = {},
): SidePaneRegionView {
  const explicit = hasExplicitSidePaneSplit(state, scope);
  let root = explicit && state?.regionSplit?.root;
  const lower = new Set(state?.lowerTabIds ?? []);
  const upperTabs = visibleTabs.filter((tab) => !lower.has(tab.id));
  const lowerTabs = visibleTabs.filter((tab) => lower.has(tab.id));
  const collapseLegacy = !explicit && upperTabs.length === 0;
  if (!root) root = legacyRoot(explicit || (!collapseLegacy && lowerTabs.length > 0), layout);
  const groups = sidePaneGroupRegions(root).map((region) => {
    const tabs = visibleTabs.filter((tab) =>
      state?.regionSplit?.root && explicit
        ? getSidePaneTabRegion(state, tab.id) === region
        : collapseLegacy
          ? region === "upper"
          : (lower.has(tab.id) ? "lower" : "upper") === region,
    );
    return {
      region,
      tabs,
      activeTabId: pickActive(tabs, [
        state?.activeTabId,
        explicit ? state?.regionSplit?.activeTabIds?.[region] : undefined,
        region === "upper"
          ? state?.upperActiveTabId
          : region === "lower"
            ? state?.lowerActiveTabId
            : undefined,
      ]),
    };
  });
  const upper = groups.find((group) => group.region === "upper") ?? groups[0];
  const bottom =
    groups.find((group) => group.region === "lower" && group !== upper) ??
    groups.find((group) => group !== upper);
  return {
    groups,
    root,
    upperTabs: upper?.tabs ?? [],
    lowerTabs: bottom?.tabs ?? [],
    upperActiveTabId: upper?.activeTabId ?? "",
    lowerActiveTabId: bottom?.activeTabId ?? "",
    isSplit: groups.length > 1,
  };
}
export function mapSidePaneGroupTree(
  root: SidePaneGroupNode,
  transform: (node: SidePaneGroupNode) => SidePaneGroupNode,
): SidePaneGroupNode {
  const next =
    root.type === "split"
      ? {
          ...root,
          first: mapSidePaneGroupTree(root.first, transform),
          second: mapSidePaneGroupTree(root.second, transform),
        }
      : root;
  return transform(next);
}
export function openSidePaneSplit(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneRegionScope,
  direction: SidePaneSplitDirection = "vertical",
  anchor?: SidePaneRegion,
  lowerRatio = 0.5,
  legacyDirection: SidePaneSplitDirection = direction,
): WorkspaceSidePaneState {
  const current = state ?? { tabs: [], activeTabId: "" };
  const visible = current.tabs.filter((tab) => tabInScope(tab, scope));
  const view = resolveSidePaneRegionView(current, visible, scope, {
    direction: legacyDirection,
    lowerRatio,
  });
  const regions = sidePaneGroupRegions(view.root);
  const destination = SIDE_PANE_REGIONS.find((region) => !regions.includes(region));
  if (!destination) return current;
  const target =
    anchor && regions.includes(anchor)
      ? anchor
      : hasExplicitSidePaneSplit(current, scope) && regions.includes(current.regionSplit!.target)
        ? current.regionSplit!.target
        : regions[0]!;
  const ids = new Set<string>();
  mapSidePaneGroupTree(view.root, (node) => {
    if (node.type === "split") ids.add(node.id);
    return node;
  });
  let ordinal = 1;
  while (ids.has(`side-split-${ordinal}`)) ordinal += 1;
  const root = mapSidePaneGroupTree(view.root, (node) =>
    node.type === "leaf" && node.region === target
      ? {
          type: "split",
          id: `side-split-${ordinal}`,
          direction,
          ratio: 1 - clampSidePaneSplitRatio(lowerRatio),
          first: node,
          second: leaf(destination),
        }
      : node,
  );
  const sameScope = hasExplicitSidePaneSplit(current, scope);
  const tabRegions = { ...(sameScope ? current.regionSplit?.tabRegions : {}) };
  const activeTabIds = { ...(sameScope ? current.regionSplit?.activeTabIds : {}) };
  for (const group of view.groups) {
    for (const tab of group.tabs) tabRegions[tab.id] = group.region;
    if (group.activeTabId) activeTabIds[group.region] = group.activeTabId;
  }
  return {
    ...current,
    regionSplit: { ...scope, target: destination, root, tabRegions, activeTabIds },
  };
}
export function focusSidePaneRegion(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneRegionScope,
  target: SidePaneRegion,
): WorkspaceSidePaneState | null {
  if (
    !hasExplicitSidePaneSplit(state, scope) ||
    state!.regionSplit!.target === target ||
    (state!.regionSplit!.root && !sidePaneGroupRegions(state!.regionSplit!.root!).includes(target))
  )
    return state;
  return { ...state!, regionSplit: { ...state!.regionSplit!, target } };
}
function withoutRegion(root: SidePaneGroupNode, region: SidePaneRegion): SidePaneGroupNode | null {
  if (root.type === "leaf") return root.region === region ? null : root;
  const first = withoutRegion(root.first, region),
    second = withoutRegion(root.second, region);
  return first && second ? { ...root, first, second } : (first ?? second);
}
export function mergeSidePaneRegion(
  state: WorkspaceSidePaneState | null,
  visibleIds: ReadonlySet<string>,
  scope: SidePaneRegionScope,
  region: SidePaneRegion,
): WorkspaceSidePaneState | null {
  if (!state) return state;
  const admittedVisible = new Set(
    getVisibleSidePaneTabs(state.tabs, scope)
      .filter((tab) => visibleIds.has(tab.id))
      .map((tab) => tab.id),
  );
  visibleIds = admittedVisible;
  const view = resolveSidePaneRegionView(
    state,
    state.tabs.filter((tab) => visibleIds.has(tab.id)),
    scope,
  );
  const regions = sidePaneGroupRegions(view.root),
    index = regions.indexOf(region);
  if (regions.length < 2 || index < 0) return state;
  if (!hasExplicitSidePaneSplit(state, scope)) {
    return { ...state, lowerTabIds: (state.lowerTabIds ?? []).filter((id) => !visibleIds.has(id)) };
  }
  const root = withoutRegion(view.root, region)!;
  if (root.type === "leaf") {
    return {
      ...state,
      lowerTabIds: (state.lowerTabIds ?? []).filter((id) => !visibleIds.has(id)),
      upperActiveTabId: undefined,
      lowerActiveTabId: undefined,
      regionSplit: null,
    };
  }
  const destination = regions[index + 1] ?? regions[index - 1]!;
  const tabRegions = { ...state.regionSplit!.tabRegions },
    activeTabIds = { ...state.regionSplit!.activeTabIds };
  for (const group of view.groups) for (const tab of group.tabs) tabRegions[tab.id] = group.region;
  for (const tab of state.tabs)
    if (visibleIds.has(tab.id) && getSidePaneTabRegion(state, tab.id) === region)
      tabRegions[tab.id] = destination;
  delete activeTabIds[region];
  const selected = state.tabs.find((tab) => tab.id === state.activeTabId && visibleIds.has(tab.id));
  if (selected && tabRegions[selected.id] === destination) activeTabIds[destination] = selected.id;
  const split = { ...state.regionSplit!, root, tabRegions, activeTabIds, target: destination };
  return {
    ...state,
    lowerTabIds: state.tabs
      .filter((tab) =>
        visibleIds.has(tab.id)
          ? tabRegions[tab.id] === "lower"
          : state.lowerTabIds?.includes(tab.id),
      )
      .map((tab) => tab.id),
    regionSplit: split,
  };
}
export function reconcileSidePaneGroups(
  prev: WorkspaceSidePaneState | null,
  next: WorkspaceSidePaneState,
  options: {
    scope?: SidePaneRegionScope;
    opened?: boolean;
    restore?: boolean;
    lowerKinds?: ReadonlySet<string>;
    regionOverrides?: ReadonlyMap<string, SidePaneRegion>;
    isVisible?: (tab: WorkspaceSidePaneTab) => boolean;
  },
): WorkspaceSidePaneState {
  const carried = options.restore ? next : { ...prev, ...next };
  const split = carried.regionSplit!;
  const regions = sidePaneGroupRegions(split.root!);
  const ids = new Set(next.tabs.map((tab) => tab.id));
  const tabRegions: Record<string, SidePaneRegion> = {};
  const explicit = hasExplicitSidePaneSplit(carried, options.scope);
  const visible = (tab: WorkspaceSidePaneTab) =>
    tabInScope(tab, split) && (!explicit || !options.isVisible || options.isVisible(tab));
  for (const tab of next.tabs) {
    if (!tabInScope(tab, split)) {
      const preservedRegion = split.tabRegions?.[tab.id];
      if (preservedRegion) tabRegions[tab.id] = preservedRegion;
      continue;
    }
    const added = !prev?.tabs.some((candidate) => candidate.id === tab.id);
    const placement =
      !options.restore && added && visible(tab)
        ? (options.regionOverrides?.get(tab.id) ??
          (explicit && options.opened
            ? split.target
            : options.lowerKinds?.has(tab.type)
              ? "lower"
              : undefined))
        : undefined;
    const old = placement ?? split.tabRegions?.[tab.id] ?? getSidePaneTabRegion(prev, tab.id);
    tabRegions[tab.id] = regions.includes(old) ? old : regions[0]!;
  }
  if (!options.restore && explicit && options.opened) {
    for (const tab of next.tabs)
      if (
        visible(tab) &&
        (tab.id === next.activeTabId || !prev?.tabs.some((old) => old.id === tab.id))
      ) {
        const target = options.regionOverrides?.get(tab.id) ?? split.target;
        tabRegions[tab.id] = regions.includes(target) ? target : regions[0]!;
      }
  }
  let activeTabId = next.activeTabId;
  if (
    !options.restore &&
    prev?.activeTabId &&
    !ids.has(prev.activeTabId) &&
    !next.tabs.some((tab) => tab.id === activeTabId && !prev.tabs.some((old) => old.id === tab.id))
  ) {
    const region = getSidePaneTabRegion(prev, prev.activeTabId);
    const prior = prev.tabs.filter((tab) => getSidePaneTabRegion(prev, tab.id) === region);
    const index = prior.findIndex((tab) => tab.id === prev.activeTabId);
    const alive = (tab: WorkspaceSidePaneTab) => ids.has(tab.id) && visible(tab);
    activeTabId =
      prior.slice(index + 1).find(alive)?.id ??
      prior.slice(0, index).findLast(alive)?.id ??
      next.tabs.findLast(visible)?.id ??
      "";
  }
  const activeTabIds: Partial<Record<SidePaneRegion, string>> = {};
  for (const region of regions) {
    const tabs = next.tabs.filter((tab) => tabRegions[tab.id] === region && visible(tab));
    const selected = pickActive(tabs, [activeTabId, split.activeTabIds?.[region]]);
    if (selected) activeTabIds[region] = selected;
  }
  const lowerTabIds = next.tabs
    .filter((tab) =>
      visible(tab) ? tabRegions[tab.id] === "lower" : carried.lowerTabIds?.includes(tab.id),
    )
    .map((tab) => tab.id);
  const sameMap = (left: Record<string, unknown> | undefined, right: Record<string, unknown>) =>
    Object.keys(left ?? {}).length === Object.keys(right).length &&
    Object.entries(right).every(([key, value]) => left?.[key] === value);
  if (
    activeTabId === next.activeTabId &&
    next.regionSplit === split &&
    sameMap(split.tabRegions, tabRegions) &&
    sameMap(split.activeTabIds, activeTabIds) &&
    (next.lowerTabIds ?? []).length === lowerTabIds.length &&
    lowerTabIds.every((id, index) => next.lowerTabIds?.[index] === id) &&
    (next.lowerTabIds === undefined) === (lowerTabIds.length === 0) &&
    next.upperActiveTabId === activeTabIds.upper &&
    next.lowerActiveTabId === activeTabIds.lower
  )
    return next;
  return {
    ...carried,
    tabs: next.tabs,
    activeTabId,
    lowerTabIds: lowerTabIds.length ? lowerTabIds : undefined,
    upperActiveTabId: activeTabIds.upper,
    lowerActiveTabId: activeTabIds.lower,
    regionSplit: { ...split, tabRegions, activeTabIds },
  };
}
