// Up to four side pane groups (specs/side-pane-layout.md). Pure functions over the one
// side pane state that `useAppPanels` owns: group placement extends its scoped regionSplit,
// with compatible legacy upper/lower fields and no second copy of the tabs.
import {
  deviceScreenSidePaneTabId,
  getVisibleSidePaneTabs,
  type OpenDeviceScreenSideTabRequest,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "@/lib/workspaceSidePane.js";

import {
  getSidePaneTabRegion,
  hasExplicitSidePaneSplit,
  mergeSidePaneRegion,
  reconcileSidePaneGroups,
  sidePaneGroupRegions,
  mapSidePaneGroupTree,
  clampSidePaneSplitRatio,
} from "@/lib/sidePaneGroupTree.js";
import type { SidePaneRegion, SidePaneRegionScope } from "@/lib/sidePaneGroupTree.js";
export {
  focusSidePaneRegion,
  getSidePaneTabRegion,
  hasExplicitSidePaneSplit,
  mergeSidePaneRegion,
  openSidePaneSplit,
  resolveSidePaneRegionView,
} from "@/lib/sidePaneGroupTree.js";
export type {
  SidePaneGroupNode,
  SidePaneRegion,
  SidePaneRegionScope,
  SidePaneRegionView,
} from "@/lib/sidePaneGroupTree.js";

/**
 * A VNC viewer chosen from a device list opens where that list is (specs/vnc-framebuffer-preview.md):
 * the list's group in an explicit split (any of up to four), else its upper or lower region. Only a
 * list of the request's own workspace and task supplies the region; the stored per-kind preference
 * is not touched.
 */
export function deviceScreenReplacementRegionOverride(
  current: WorkspaceSidePaneState | null,
  target: OpenDeviceScreenSideTabRequest,
): ReadonlyMap<string, SidePaneRegion> | undefined {
  if (target.device?.platform !== "vnc" || !target.replaceTabId || !current) return undefined;
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const replaced = current.tabs.find(
    (tab) =>
      tab.type === "device-screen" &&
      tab.id === target.replaceTabId &&
      tab.ownerTaskId === target.rootSessionId &&
      tab.workspaceKey === workspaceKey,
  );
  if (!replaced) return undefined;
  return new Map([[deviceScreenSidePaneTabId(target), getSidePaneTabRegion(current, replaced.id)]]);
}

/** Closing a group moves its visible tabs; resources and file drafts remain owned by those tabs. */
export function mergeSidePaneLowerRegion(
  state: WorkspaceSidePaneState | null,
  visibleTabIds: ReadonlySet<string>,
  scope: SidePaneRegionScope,
): WorkspaceSidePaneState | null {
  if (!state) return state;
  if (state.regionSplit?.root) return mergeSidePaneRegion(state, visibleTabIds, scope, "lower");
  return {
    ...state,
    lowerTabIds: (state.lowerTabIds ?? []).filter((id) => !visibleTabIds.has(id)),
    ...(hasExplicitSidePaneSplit(state, scope) ? { regionSplit: null } : {}),
  };
}

export type SidePaneTabKind = WorkspaceSidePaneTab["type"];

/** Every tab kind; the stored layout accepts only these. */
export const SIDE_PANE_TAB_KINDS = [
  "bash-output",
  "background-tasks",
  "agent-office",
  "session-info",
  "device-screen",
  "browser",
  "git",
  "work-chat",
  "code-viewer",
  "treemapping",
  "whiteboard",
  "model-trajectory",
  "developer-tools",
  "run-debug",
  "find-in-files",
  "specs",
  "notes",
  "terminal",
  "browser-use",
  "subagent-session",
  "subagent-directory",
  "selection-side-chat",
  "plan-detail",
  "workflow-run",
  "workflow-directory",
  "workflow-actor-session",
  "workflow-workspace",
  "workflow-artifact",
  "artifact",
] as const satisfies readonly SidePaneTabKind[];

// Compile-time check that the list above names every tab kind.
type MissingSidePaneTabKind = Exclude<SidePaneTabKind, (typeof SIDE_PANE_TAB_KINDS)[number]>;
const allSidePaneTabKindsListed: MissingSidePaneTabKind extends never ? true : never = true;
void allSidePaneTabKindsListed;

const SIDE_PANE_TAB_KIND_SET: ReadonlySet<string> = new Set(SIDE_PANE_TAB_KINDS);

export function isSidePaneTabKind(value: unknown): value is SidePaneTabKind {
  return typeof value === "string" && SIDE_PANE_TAB_KIND_SET.has(value);
}

export function getSidePaneTabKind(tab: WorkspaceSidePaneTab): SidePaneTabKind {
  return tab.type;
}

export function resizeSidePaneSplit(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneRegionScope,
  id: string,
  ratio: number,
): WorkspaceSidePaneState | null {
  if (!hasExplicitSidePaneSplit(state, scope) || !state!.regionSplit!.root) return state;
  let changed = false;
  const root = mapSidePaneGroupTree(state!.regionSplit!.root!, (node) => {
    if (node.type !== "split" || node.id !== id || node.ratio === clampSidePaneSplitRatio(ratio))
      return node;
    changed = true;
    return { ...node, ratio: clampSidePaneSplitRatio(ratio) };
  });
  return changed ? { ...state!, regionSplit: { ...state!.regionSplit!, root } } : state;
}

function orderedLowerIds(
  tabs: readonly WorkspaceSidePaneTab[],
  lower: ReadonlySet<string>,
): string[] {
  return tabs.filter((tab) => lower.has(tab.id)).map((tab) => tab.id);
}

function withRegionFields(
  state: WorkspaceSidePaneState,
  fields: { lowerTabIds: string[]; upperActiveTabId?: string; lowerActiveTabId?: string },
): WorkspaceSidePaneState {
  const next: WorkspaceSidePaneState = { tabs: state.tabs, activeTabId: state.activeTabId };
  if (state.regionSplit !== undefined) next.regionSplit = state.regionSplit;
  if (fields.lowerTabIds.length > 0) next.lowerTabIds = fields.lowerTabIds;
  if (fields.upperActiveTabId) next.upperActiveTabId = fields.upperActiveTabId;
  if (fields.lowerActiveTabId) next.lowerActiveTabId = fields.lowerActiveTabId;
  return next;
}

function moveSidePaneGroupTab(
  state: WorkspaceSidePaneState,
  tabId: string,
  region: SidePaneRegion,
  beforeTabId?: string | null,
): WorkspaceSidePaneState {
  const split = state.regionSplit!;
  const without = state.tabs.filter((tab) => tab.id !== tabId),
    tab = state.tabs.find((candidate) => candidate.id === tabId)!;
  const before =
    beforeTabId && beforeTabId !== tabId
      ? without.findIndex(
          (candidate) =>
            candidate.id === beforeTabId && getSidePaneTabRegion(state, candidate.id) === region,
        )
      : -1;
  const tabs =
    before >= 0
      ? [...without.slice(0, before), tab, ...without.slice(before)]
      : getSidePaneTabRegion(state, tabId) === region
        ? state.tabs
        : [...without, tab];
  return {
    ...state,
    tabs,
    activeTabId: tabId,
    regionSplit: {
      ...split,
      target: region,
      tabRegions: { ...split.tabRegions, [tabId]: region },
      activeTabIds: { ...split.activeTabIds, [region]: tabId },
    },
  };
}

export type MoveSidePaneTabResult =
  | { moved: true; state: WorkspaceSidePaneState; kind: SidePaneTabKind }
  | { moved: false; state: WorkspaceSidePaneState | null; reason: "missing" | "last-upper-tab" };

/**
 * Moves a tab into a region (optionally before another tab of that region) and activates it.
 * `visibleTabIds` are the tabs the open task sees: the only visible upper tab cannot move down.
 */
export function moveSidePaneTabToRegion(
  state: WorkspaceSidePaneState | null,
  tabId: string,
  region: SidePaneRegion,
  options: {
    beforeTabId?: string | null;
    visibleTabIds?: ReadonlySet<string>;
    allowEmptyUpper?: boolean;
  } = {},
): MoveSidePaneTabResult {
  const tab = state?.tabs.find((candidate) => candidate.id === tabId);
  if (!state || !tab) return { moved: false, state, reason: "missing" };
  if (state.regionSplit?.root && getVisibleSidePaneTabs([tab], state.regionSplit).length > 0) {
    if (!sidePaneGroupRegions(state.regionSplit.root).includes(region))
      return { moved: false, state, reason: "missing" };
    const moved = moveSidePaneGroupTab(state, tabId, region, options.beforeTabId);
    return { moved: true, state: moved, kind: getSidePaneTabKind(tab) };
  }
  const lower = new Set(state.lowerTabIds ?? []);
  const wasLower = lower.has(tabId);
  if (region === "lower" && !wasLower) {
    const otherUpperVisible = state.tabs.some(
      (candidate) =>
        candidate.id !== tabId &&
        !lower.has(candidate.id) &&
        (options.visibleTabIds ? options.visibleTabIds.has(candidate.id) : true),
    );
    if (!otherUpperVisible && !options.allowEmptyUpper)
      return { moved: false, state, reason: "last-upper-tab" };
  }
  if (region === "lower") lower.add(tabId);
  else lower.delete(tabId);

  let tabs = state.tabs;
  const beforeTabId =
    options.beforeTabId && options.beforeTabId !== tabId ? options.beforeTabId : null;
  if (beforeTabId && tabs.some((candidate) => candidate.id === beforeTabId)) {
    const without = tabs.filter((candidate) => candidate.id !== tabId);
    const index = without.findIndex((candidate) => candidate.id === beforeTabId);
    tabs = [...without.slice(0, index), tab, ...without.slice(index)];
  } else if (wasLower !== (region === "lower")) {
    // A tab that changes region goes to the end of its new strip.
    tabs = [...tabs.filter((candidate) => candidate.id !== tabId), tab];
  }
  // A single-region state records no remembered tab: the tab that was active stays shown above.
  const previousUpper =
    state.upperActiveTabId ?? (!wasLower && state.activeTabId ? state.activeTabId : undefined);
  const upperActiveTabId =
    region === "upper"
      ? tabId
      : previousUpper && previousUpper !== tabId && !lower.has(previousUpper)
        ? previousUpper
        : undefined;
  const lowerActiveTabId =
    region === "lower"
      ? tabId
      : state.lowerActiveTabId && state.lowerActiveTabId !== tabId
        ? state.lowerActiveTabId
        : undefined;
  const moved = withRegionFields(
    { ...state, tabs, activeTabId: tabId },
    { lowerTabIds: orderedLowerIds(tabs, lower), upperActiveTabId, lowerActiveTabId },
  );
  return { moved: true, state: moved, kind: getSidePaneTabKind(tab) };
}

export interface ReconcileSidePaneRegionsOptions {
  scope?: SidePaneRegionScope;
  /** Only explicit open actions use the selected empty group; background updates do not. */
  opened?: boolean;
  /** Kinds whose new tabs open in the lower region (the stored preference). */
  lowerKinds: ReadonlySet<string>;
  /** One-off placement for replacement tabs, without changing the stored per-kind preference. */
  regionOverrides?: ReadonlyMap<string, SidePaneRegion>;
  /** A workspace switch: take the restored placement as is, place nothing by kind. */
  restore?: boolean;
  /** Tabs the open task sees; closing prefers a visible neighbour in the same region. */
  isVisible?: (tab: WorkspaceSidePaneTab) => boolean;
}

function sameIds(left: readonly string[] | undefined, right: readonly string[]): boolean {
  const a = left ?? [];
  return a.length === right.length && a.every((id, index) => id === right[index]);
}

function pickNeighbourInRegion(
  prev: WorkspaceSidePaneState,
  prevLower: ReadonlySet<string>,
  closedTabId: string,
  remaining: readonly WorkspaceSidePaneTab[],
  isVisible: (tab: WorkspaceSidePaneTab) => boolean,
): string | undefined {
  const wasLower = prevLower.has(closedTabId);
  const regionBefore = prev.tabs.filter((tab) => prevLower.has(tab.id) === wasLower);
  const index = regionBefore.findIndex((tab) => tab.id === closedTabId);
  const remainingIds = new Set(remaining.map((tab) => tab.id));
  const alive = (tab: WorkspaceSidePaneTab) => remainingIds.has(tab.id) && isVisible(tab);
  const after = regionBefore.slice(index + 1).find(alive);
  if (after) return after.id;
  return regionBefore.slice(0, Math.max(0, index)).findLast(alive)?.id;
}

/**
 * Applied after every side pane change: keeps the placement of tabs whose updater did not carry
 * it, places new tabs by kind, keeps a closed tab's region selected, prunes ids and records each
 * region's last tab. Returns `next` itself when nothing changed.
 */
export function reconcileSidePaneRegions(
  prev: WorkspaceSidePaneState | null,
  next: WorkspaceSidePaneState | null,
  options: ReconcileSidePaneRegionsOptions,
): WorkspaceSidePaneState | null {
  if (!next) {
    if (!hasExplicitSidePaneSplit(prev, options.scope)) return next;
    next = { ...prev!, tabs: [], activeTabId: "" };
  }
  const restore = options.restore === true;
  const isVisible =
    options.isVisible ??
    ((tab) => !options.scope || getVisibleSidePaneTabs([tab], options.scope).length > 0);
  const ids = new Set(next.tabs.map((tab) => tab.id));
  const carried = restore ? next : { ...prev, ...next };
  if (
    carried.regionSplit?.root &&
    (!options.scope || hasExplicitSidePaneSplit(carried, options.scope))
  )
    return reconcileSidePaneGroups(prev, next, options);
  const explicit = hasExplicitSidePaneSplit(carried, options.scope);
  const lower = new Set(
    (next.lowerTabIds ?? (restore ? undefined : prev?.lowerTabIds) ?? []).filter((id) =>
      ids.has(id),
    ),
  );
  if (!restore) {
    const prevIds = new Set(prev?.tabs.map((tab) => tab.id) ?? []);
    for (const tab of next.tabs) {
      if (prevIds.has(tab.id)) continue;
      const override = options.regionOverrides?.get(tab.id);
      if (override === "upper") lower.delete(tab.id);
      else if (override === "lower") lower.add(tab.id);
      else if (explicit && options.opened && isVisible(tab)) {
        if (carried.regionSplit!.target === "lower") lower.add(tab.id);
      } else if (options.lowerKinds.has(getSidePaneTabKind(tab))) lower.add(tab.id);
    }
    // Reopening an existing file/tool is also an explicit choice of destination.
    if (
      explicit &&
      options.opened &&
      next.tabs.some((tab) => tab.id === next!.activeTabId && isVisible(tab))
    ) {
      const target = options.regionOverrides?.get(next.activeTabId) ?? carried.regionSplit!.target;
      if (target === "lower") lower.add(next.activeTabId);
      else lower.delete(next.activeTabId);
    }
  }
  // All tabs in the lower region: there is no upper region to keep them apart from.
  if (!carried.regionSplit && lower.size > 0 && next.tabs.every((tab) => lower.has(tab.id)))
    lower.clear();

  let activeTabId = next.activeTabId;
  let upperActive = restore ? next.upperActiveTabId : carried.upperActiveTabId;
  let lowerActive = restore ? next.lowerActiveTabId : carried.lowerActiveTabId;
  const nextActiveWasAdded =
    Boolean(next.activeTabId) &&
    !prev?.tabs.some((tab) => tab.id === next.activeTabId) &&
    ids.has(next.activeTabId);
  // An updater may intentionally replace a removed active tab and already select the replacement.
  // Only choose a neighbour when the updater has not selected a newly added tab.
  if (!restore && prev?.activeTabId && !ids.has(prev.activeTabId) && !nextActiveWasAdded) {
    const prevLower = new Set(prev.lowerTabIds ?? []);
    const wasLower = prevLower.has(prev.activeTabId);
    const remaining = next.tabs.filter((tab) => lower.has(tab.id) === wasLower);
    const neighbour = pickNeighbourInRegion(
      prev,
      prevLower,
      prev.activeTabId,
      remaining,
      isVisible,
    );
    const otherRegionTab = wasLower ? upperActive : lowerActive;
    if (neighbour) activeTabId = neighbour;
    else if (otherRegionTab && ids.has(otherRegionTab)) activeTabId = otherRegionTab;
  }
  if (lower.size === 0 && !explicit) {
    // One region: nothing to remember; the resolution follows `activeTabId`.
    upperActive = undefined;
    lowerActive = undefined;
  } else if (activeTabId && ids.has(activeTabId)) {
    if (lower.has(activeTabId)) lowerActive = activeTabId;
    else upperActive = activeTabId;
  }
  if (upperActive && (!ids.has(upperActive) || lower.has(upperActive))) upperActive = undefined;
  if (lowerActive && (!ids.has(lowerActive) || !lower.has(lowerActive))) lowerActive = undefined;

  const lowerTabIds = orderedLowerIds(next.tabs, lower);
  if (
    activeTabId === next.activeTabId &&
    sameIds(next.lowerTabIds, lowerTabIds) &&
    (next.lowerTabIds === undefined) === (lowerTabIds.length === 0) &&
    next.upperActiveTabId === upperActive &&
    next.lowerActiveTabId === lowerActive &&
    next.regionSplit === carried.regionSplit
  ) {
    return next;
  }
  return withRegionFields(
    { ...carried, tabs: next.tabs, activeTabId },
    {
      lowerTabIds,
      ...(upperActive ? { upperActiveTabId: upperActive } : {}),
      ...(lowerActive ? { lowerActiveTabId: lowerActive } : {}),
    },
  );
}
