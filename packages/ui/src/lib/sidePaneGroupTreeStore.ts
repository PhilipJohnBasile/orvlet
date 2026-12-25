// Stored explicit group trees (specs/side-pane-layout.md, "Cold restore of explicit group trees"):
// the split tree, focused group and remembered tab placement of each workspace-and-owner scope,
// kept per window so a relaunch restores the same group geometry for the same task. Tabs are not
// stored here; restored groups come back empty unless their tabs are still in renderer memory.
import {
  clampSidePaneSplitRatio,
  SIDE_PANE_REGIONS,
  sidePaneGroupRegions,
  type SidePaneGroupNode,
  type SidePaneRegion,
  type SidePaneRegionScope,
} from "@/lib/sidePaneGroupTree.js";

export const SIDE_PANE_GROUP_TREE_STORAGE_PREFIX = "orvlet-side-pane-group-trees:v1:";
export const MAX_STORED_SIDE_PANE_GROUP_TREES = 32;

export interface StoredSidePaneGroupTree {
  target: SidePaneRegion;
  root: SidePaneGroupNode;
  tabRegions: Record<string, SidePaneRegion>;
  activeTabIds: Partial<Record<SidePaneRegion, string>>;
}

type TreeStorage = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>;

function defaultStorage(): TreeStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The storage key of one window's trees: the first main window is "main", others use their key. */
export function sidePaneGroupTreeStorageKey(windowKey: string | null): string {
  return `${SIDE_PANE_GROUP_TREE_STORAGE_PREFIX}${encodeURIComponent(windowKey ?? "main")}`;
}

/** A scope without a workspace or owner has no durable identity and is never stored. */
export function sidePaneGroupTreeScopeKey(scope: SidePaneRegionScope): string | null {
  const workspaceKey = scope.workspaceKey?.trim();
  const ownerTaskId = scope.ownerTaskId?.trim();
  return workspaceKey && ownerTaskId ? `${workspaceKey}\n${ownerTaskId}` : null;
}

const isRegion = (value: unknown): value is SidePaneRegion =>
  typeof value === "string" && (SIDE_PANE_REGIONS as readonly string[]).includes(value);

function sanitizeNode(raw: unknown, splitIds: Set<string>): SidePaneGroupNode | null {
  if (typeof raw !== "object" || raw === null) return null;
  const node = raw as Record<string, unknown>;
  if (node.type === "leaf") return isRegion(node.region) ? { type: "leaf", region: node.region } : null;
  if (node.type !== "split") return null;
  if (typeof node.id !== "string" || !node.id.trim() || splitIds.has(node.id)) return null;
  if (node.direction !== "horizontal" && node.direction !== "vertical") return null;
  splitIds.add(node.id);
  const first = sanitizeNode(node.first, splitIds);
  const second = sanitizeNode(node.second, splitIds);
  if (!first || !second) return null;
  return {
    type: "split",
    id: node.id,
    direction: node.direction,
    ratio: clampSidePaneSplitRatio(typeof node.ratio === "number" ? node.ratio : Number.NaN),
    first,
    second,
  };
}

/** Validates one stored tree; anything unusable yields null (the scope starts unsplit). */
export function sanitizeStoredSidePaneGroupTree(raw: unknown): StoredSidePaneGroupTree | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const root = sanitizeNode(record.root, new Set());
  if (!root || root.type !== "split") return null;
  const regions = sidePaneGroupRegions(root);
  if (regions.length > SIDE_PANE_REGIONS.length || new Set(regions).size !== regions.length)
    return null;
  const target = isRegion(record.target) && regions.includes(record.target) ? record.target : regions[0]!;
  const tabRegions: Record<string, SidePaneRegion> = {};
  if (typeof record.tabRegions === "object" && record.tabRegions !== null) {
    for (const [tabId, region] of Object.entries(record.tabRegions as Record<string, unknown>))
      if (isRegion(region) && regions.includes(region)) tabRegions[tabId] = region;
  }
  const activeTabIds: Partial<Record<SidePaneRegion, string>> = {};
  if (typeof record.activeTabIds === "object" && record.activeTabIds !== null) {
    for (const [region, tabId] of Object.entries(record.activeTabIds as Record<string, unknown>))
      if (isRegion(region) && regions.includes(region) && typeof tabId === "string")
        activeTabIds[region] = tabId;
  }
  return { target, root, tabRegions, activeTabIds };
}

interface StoredTrees {
  version: 1;
  entries: Record<string, { tree: unknown; usedAt: number }>;
}

function readRecord(windowKey: string | null, storage: TreeStorage | null): StoredTrees {
  try {
    const raw = storage?.getItem(sidePaneGroupTreeStorageKey(windowKey));
    if (!raw) return { version: 1, entries: {} };
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (parsed?.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null)
      return { version: 1, entries: {} };
    const entries: StoredTrees["entries"] = {};
    for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const usedAt = (value as { usedAt?: unknown }).usedAt;
      entries[key] = {
        tree: (value as { tree?: unknown }).tree,
        usedAt: typeof usedAt === "number" && Number.isFinite(usedAt) ? usedAt : 0,
      };
    }
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

/** The region-split fields a commit carries; the split names its own scope. */
export interface SidePaneRegionSplitLike extends SidePaneRegionScope {
  target: SidePaneRegion;
  root?: SidePaneGroupNode;
  tabRegions?: Record<string, SidePaneRegion>;
  activeTabIds?: Partial<Record<SidePaneRegion, string>>;
}

export type StoredSidePaneGroupTreeWrite =
  | { kind: "set"; scope: SidePaneRegionScope; tree: StoredSidePaneGroupTree }
  | { kind: "remove"; scope: SidePaneRegionScope };

/**
 * The stored-tree write one side pane commit makes (specs/side-pane-layout.md, cold restore):
 * a changed split stores its own scope's tree; losing the split removes the entry only when the
 * commit was made for the split's own scope (the explicit merge back to one group). A commit for
 * another scope that no longer carries the split writes nothing, so task switches and remote
 * disconnect/reconnect churn cannot erase a scope's stored geometry.
 */
export function storedSidePaneGroupTreeWrite(
  previousSplit: SidePaneRegionSplitLike | null | undefined,
  nextSplit: SidePaneRegionSplitLike | null | undefined,
  scope: SidePaneRegionScope,
): StoredSidePaneGroupTreeWrite | null {
  if (nextSplit === previousSplit) return null;
  if (nextSplit?.root) {
    return {
      kind: "set",
      scope: nextSplit,
      tree: {
        target: nextSplit.target,
        root: nextSplit.root,
        tabRegions: nextSplit.tabRegions ?? {},
        activeTabIds: nextSplit.activeTabIds ?? {},
      },
    };
  }
  if (!previousSplit) return null;
  if (
    previousSplit.workspaceKey !== scope.workspaceKey ||
    previousSplit.ownerTaskId !== scope.ownerTaskId
  )
    return null;
  return { kind: "remove", scope: previousSplit };
}

/** The stored tree of this window and scope, or null. */
export function readStoredSidePaneGroupTree(
  windowKey: string | null,
  scope: SidePaneRegionScope,
  storage: TreeStorage | null = defaultStorage(),
): StoredSidePaneGroupTree | null {
  const scopeKey = sidePaneGroupTreeScopeKey(scope);
  if (!scopeKey) return null;
  const entry = readRecord(windowKey, storage).entries[scopeKey];
  return entry ? sanitizeStoredSidePaneGroupTree(entry.tree) : null;
}

/**
 * Writes (tree) or removes (null) this window's entry for the scope. Only the 32 most recently
 * used scopes are kept; other windows' records are separate keys and are never touched.
 */
export function writeStoredSidePaneGroupTree(
  windowKey: string | null,
  scope: SidePaneRegionScope,
  tree: StoredSidePaneGroupTree | null,
  storage: TreeStorage | null = defaultStorage(),
  now: number = Date.now(),
): void {
  const scopeKey = sidePaneGroupTreeScopeKey(scope);
  if (!scopeKey || !storage) return;
  try {
    const record = readRecord(windowKey, storage);
    const previous = record.entries[scopeKey];
    if (!tree) {
      if (!previous) return;
      delete record.entries[scopeKey];
    } else {
      const sanitized = sanitizeStoredSidePaneGroupTree(tree);
      if (!sanitized) return;
      if (previous && JSON.stringify(previous.tree) === JSON.stringify(sanitized)) return;
      const latest = Math.max(...Object.values(record.entries).map((entry) => entry.usedAt), -Infinity);
      record.entries[scopeKey] = {
        tree: sanitized,
        usedAt: Math.max(Number.isFinite(now) ? now : Date.now(), latest + 1),
      };
    }
    const kept = Object.entries(record.entries)
      .sort((left, right) => right[1].usedAt - left[1].usedAt || left[0].localeCompare(right[0]))
      .slice(0, MAX_STORED_SIDE_PANE_GROUP_TREES);
    const serialized = JSON.stringify({ version: 1, entries: Object.fromEntries(kept) });
    if (kept.length === 0 && storage.removeItem) storage.removeItem(sidePaneGroupTreeStorageKey(windowKey));
    else storage.setItem(sidePaneGroupTreeStorageKey(windowKey), serialized);
  } catch {
    // No writable storage (private window, quota): the live groups keep working for this window.
  }
}
