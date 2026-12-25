// Split-screen layout layer: binary split-tree model with a pure state machine.
// to match: the layout of the pane in the focus direction,
// pane direction (workspaceScope, sessionId); SessionDataLayer has zero awareness of the top two layers.
//
// Design of boundaries:
// - The arrangement = split tree (VS Code editor groups model: any pane can split to the right or downward,
//   The embedded 2x2 grid; nested grids up to MAX_WORKBENCH_PANES (the performance limit is 4 panes).
// - pane connected = { workspaceScope, sessionId }: pane with its own workspace distance (including distance)
//   remoteSessionId), no longer restricts workspace; in the early version, when a split belonged to another workspace
//   the `not rendering` rule was deleted—panes persist across workspace tabs.
// - workspaceScope semantics = the session's primary workspace, the connection routing key;
//   Not every path of a session can be reached. The auxiliary path of a workspace session is
//   a session not in the layout layer).
// - Primary pane (workspace-main) keeps the leaves: it does not enter panes; connection is selective
//   (activeTaskId → shell props), avoiding double writes to orvletSessionStore/tabStore;
//   tabStore (the workspace tab is not moved at all).
// All transfer functions are side-effect-free; they return the original reference when there are no changes (avoiding heavy re-renders in zustand).

/** primary pane fixed id (Writing by Death paneId, testid The contract does not change). */
export const V4_PRIMARY_PANE_ID = "workspace-main";

/** The leaves pane The maximum number limit (performance reception line) 4 pane It does not fall down at the same time; and CLI The subprocess number is soft). */
export const MAX_WORKBENCH_PANES = 4;

/** Distribution of the boundaries: first The smallest tree 25% / The greatest 75%(Drag with persistence clamp). */
const SPLIT_RATIO_MIN = 0.25;
const SPLIT_RATIO_MAX = 0.75;
const DEFAULT_SPLIT_RATIO = 0.5;

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) {
    return DEFAULT_SPLIT_RATIO;
  }
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio));
}

/**
 * pane of workspace It is affiliated (= session of primary workspace, Connect the routing key).
 * - Local: Only workspacePath;
 * - The Distance ( SSH/WSL/Docker): workspaceIdentity must be filled ( Workspace Identity The limitation,
 *   remoteSessionId The direction remoteWorkspaceSessionStore Connection (in the absence of connection) identity to analyze).
 */
export interface PaneWorkspaceScope {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
}

/** Identity/The unified language: workspaceKey = workspaceIdentity?.trim() || workspacePath. */
export function paneWorkspaceKey(scope: PaneWorkspaceScope): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

export function paneBindingMatchesSession(
  binding: PaneBinding | null | undefined,
  scope: PaneWorkspaceScope,
  sessionId: string,
): boolean {
  return Boolean(
    binding?.sessionId === sessionId &&
    paneWorkspaceKey(binding.workspaceScope) === paneWorkspaceKey(scope),
  );
}

export interface PaneBinding {
  /** = session The Lord belongs workspace (Connect the routing key; the support route is not here. */
  readonly workspaceScope: PaneWorkspaceScope;
  /** connected CLI session; null = draft (empty pane Line: The First createSession The place is linked). */
  readonly sessionId: string | null;
  /** read-only pane not rendered composer/input; currently used subagent The inside side child session. */
  readonly readOnly?: boolean;
  /**
   * Restored from persistence not yet due scope of sessions-index Verify the existence of the bond (the labelling itself is unstable).
   * presented → confirmRestoredPaneSession Cleaned; has been removed → closePane The elegance collapses.
   */
  readonly restoredUnvalidated?: boolean;
}

export type SplitDirection = "row" | "column";

/** IDE Distributed direction: left/up to insert anchor before that, right/down to insert anchor and after. */
export type PaneSplitSide = "left" | "right" | "up" | "down";

export type PaneLayoutNode =
  | { readonly type: "leaf"; readonly paneId: string }
  | {
      readonly type: "split";
      /** Dividing Node id (withdrawn CSS The variable and setSplitRatio The positioning key). */
      readonly id: string;
      readonly direction: SplitDirection;
      /** first The trees are compared, clamp [0.25, 0.75]. */
      readonly ratio: number;
      /**
       * Split-down width (specs/desktop-windows.md): "full" marks a column split whose bottom
       * leaf spans the conversation column and the docked side pane. Absent = pane-local.
       * Carried by the snapshot/persistence owner only; no parallel layout state.
       */
      readonly span?: "full";
      readonly first: PaneLayoutNode;
      readonly second: PaneLayoutNode;
    };

export interface PaneLayoutSnapshot {
  readonly root: PaneLayoutNode;
  /** non- primary pane the connection; primary Connected along shell props (activeTaskId), Not in this table. */
  readonly panes: Readonly<Record<string, PaneBinding>>;
  /** The only “current” app pane (Focus the level of value). */
  readonly focusedPaneId: string;
}

export const PRIMARY_LEAF: PaneLayoutNode = {
  type: "leaf",
  paneId: V4_PRIMARY_PANE_ID,
};

export const INITIAL_PANE_LAYOUT: PaneLayoutSnapshot = {
  root: PRIMARY_LEAF,
  panes: {},
  focusedPaneId: V4_PRIMARY_PANE_ID,
};

// ============================================================================
// The tree tool (unchanged path to maintain structural sharing) = The original reference).
// ============================================================================

/** Pre-collection of leaves paneId. */
export function leafPaneIds(node: PaneLayoutNode): string[] {
  if (node.type === "leaf") {
    return [node.paneId];
  }
  return [...leafPaneIds(node.first), ...leafPaneIds(node.second)];
}

export function countPanes(state: PaneLayoutSnapshot): number {
  return leafPaneIds(state.root).length;
}

/** Could it be new to dissolve? pane (Number of leaves < MAX_WORKBENCH_PANES). */
export function canAddPane(state: PaneLayoutSnapshot): boolean {
  return countPanes(state) < MAX_WORKBENCH_PANES;
}

function leafExists(node: PaneLayoutNode, paneId: string): boolean {
  if (node.type === "leaf") {
    return node.paneId === paneId;
  }
  return leafExists(node.first, paneId) || leafExists(node.second, paneId);
}

/** Focus pane Not in the tree (if it was just closed)/Recovery data unusual) when degraded to primary. */
export function effectiveFocusedPaneId(state: PaneLayoutSnapshot): string {
  return leafExists(state.root, state.focusedPaneId) ? state.focusedPaneId : V4_PRIMARY_PANE_ID;
}

/** Distribution of new pane id: pane-<n>, n = There is a maximum number in the tree + 1 (and workspace-main/split retain id There is no collision). */
function allocatePaneId(root: PaneLayoutNode): string {
  let max = 0;
  for (const paneId of leafPaneIds(root)) {
    const match = /^pane-(\d+)$/.exec(paneId);
    if (match) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return `pane-${max + 1}`;
}

function splitNodeIds(node: PaneLayoutNode): string[] {
  if (node.type === "leaf") {
    return [];
  }
  return [node.id, ...splitNodeIds(node.first), ...splitNodeIds(node.second)];
}

/** Distribution of new dividing nodes id: n<k>(Shortly id, entered CSS The variable name --v4-split-<id>). */
function allocateSplitNodeId(root: PaneLayoutNode): string {
  let max = 0;
  for (const id of splitNodeIds(root)) {
    const match = /^n(\d+)$/.exec(id);
    if (match) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return `n${max + 1}`;
}

/** the paneId Replace the leaves replacement; Untold route keeps the original reference. */
function replaceLeaf(
  node: PaneLayoutNode,
  paneId: string,
  replacement: PaneLayoutNode,
): PaneLayoutNode {
  if (node.type === "leaf") {
    return node.paneId === paneId ? replacement : node;
  }
  const first = replaceLeaf(node.first, paneId, replacement);
  const second = replaceLeaf(node.second, paneId, replacement);
  if (first === node.first && second === node.second) {
    return node;
  }
  return { ...node, first, second };
}

/** Remove the leaves: Father’s split nodes collapse into the brother’s tree; return null This means that the whole tree is removed (only when the root is the leaf). */
function removeLeaf(node: PaneLayoutNode, paneId: string): PaneLayoutNode | null {
  if (node.type === "leaf") {
    return node.paneId === paneId ? null : node;
  }
  const first = removeLeaf(node.first, paneId);
  if (first === null) {
    return node.second;
  }
  const second = removeLeaf(node.second, paneId);
  if (second === null) {
    return node.first;
  }
  if (first === node.first && second === node.second) {
    return node;
  }
  return { ...node, first, second };
}

function replaceSplitRatio(node: PaneLayoutNode, splitId: string, ratio: number): PaneLayoutNode {
  if (node.type === "leaf") {
    return node;
  }
  if (node.id === splitId) {
    return node.ratio === ratio ? node : { ...node, ratio };
  }
  const first = replaceSplitRatio(node.first, splitId, ratio);
  const second = replaceSplitRatio(node.second, splitId, ratio);
  if (first === node.first && second === node.second) {
    return node;
  }
  return { ...node, first, second };
}

// ============================================================================
// Purified state machine (single test object)
// ============================================================================

/**
 * in anchor pane The division: anchor Replacing the leaves to the split nodes { anchor, New pane },
 * New pane connected binding (draft or have already session)and take the focus.
 * anchor Not in the tree / Number of leaves up to the maximum → no-op (The original reference).
 */
export function splitPaneAt(
  state: PaneLayoutSnapshot,
  anchorPaneId: string,
  direction: SplitDirection,
  binding: PaneBinding,
  options?: { readonly spanFull?: boolean },
): PaneLayoutSnapshot {
  if (!leafExists(state.root, anchorPaneId) || !canAddPane(state)) {
    return state;
  }
  const newPaneId = allocatePaneId(state.root);
  const splitNode: PaneLayoutNode = {
    type: "split",
    id: allocateSplitNodeId(state.root),
    direction,
    ratio: DEFAULT_SPLIT_RATIO,
    // Full-width bottom (specs/desktop-windows.md): only a column split whose new
    // pane is the bottom leaf may carry the span; row splits ignore it.
    ...(options?.spanFull && direction === "column" ? { span: "full" as const } : {}),
    first: { type: "leaf", paneId: anchorPaneId },
    second: { type: "leaf", paneId: newPaneId },
  };
  return {
    root: replaceLeaf(state.root, anchorPaneId, splitNode),
    panes: { ...state.panes, [newPaneId]: binding },
    focusedPaneId: newPaneId,
  };
}

/**
 * in anchor pane Four Rounds of Division: left/up Give the new pane put in anchor before that, right/down Put it after.
 * The drawing screen needs to keep the user’s direction intention; old splitPaneAt Continue to keep “ anchor Previous and New pane After the contract.
 */
export function splitPaneAtSide(
  state: PaneLayoutSnapshot,
  anchorPaneId: string,
  side: PaneSplitSide,
  binding: PaneBinding,
  options?: { readonly spanFull?: boolean },
): PaneLayoutSnapshot {
  if (!leafExists(state.root, anchorPaneId) || !canAddPane(state)) {
    return state;
  }
  const newPaneId = allocatePaneId(state.root);
  const anchorLeaf: PaneLayoutNode = { type: "leaf", paneId: anchorPaneId };
  const newLeaf: PaneLayoutNode = { type: "leaf", paneId: newPaneId };
  const before = side === "left" || side === "up";
  const splitNode: PaneLayoutNode = {
    type: "split",
    id: allocateSplitNodeId(state.root),
    direction: side === "left" || side === "right" ? "row" : "column",
    ratio: DEFAULT_SPLIT_RATIO,
    // Only a split-down (new pane below) may start full-width; "up" keeps the
    // existing pane as the bottom leaf and stays pane-local unless toggled later.
    ...(options?.spanFull && side === "down" ? { span: "full" as const } : {}),
    first: before ? newLeaf : anchorLeaf,
    second: before ? anchorLeaf : newLeaf,
  };
  return {
    root: replaceLeaf(state.root, anchorPaneId, splitNode),
    panes: { ...state.panes, [newPaneId]: binding },
    focusedPaneId: newPaneId,
  };
}

/**
 * close pane: The leaves are removed, the father’s split nodes collapse into the brother’s tree; the bonding removed.
 * primary not to be connected; pane Not in the tree → no-op. Focus is closed pane Returning at the time primary.
 * Closed pane ≠ stoped session: Just remove the view, session in CLI I run.
 */
export function closePane(state: PaneLayoutSnapshot, paneId: string): PaneLayoutSnapshot {
  if (paneId === V4_PRIMARY_PANE_ID || !leafExists(state.root, paneId)) {
    return state;
  }
  const root = removeLeaf(state.root, paneId) ?? PRIMARY_LEAF;
  const panes = { ...state.panes };
  delete panes[paneId];
  return {
    root,
    panes,
    focusedPaneId: state.focusedPaneId === paneId ? V4_PRIMARY_PANE_ID : state.focusedPaneId,
  };
}

/** draft pane The first createSession Located in connection session. pane No connected/Unchanged (and not required to verify the label) no-op. */
export function bindPaneSession(
  state: PaneLayoutSnapshot,
  paneId: string,
  sessionId: string,
): PaneLayoutSnapshot {
  const binding = state.panes[paneId];
  if (!binding || (binding.sessionId === sessionId && !binding.restoredUnvalidated)) {
    return state;
  }
  // Real-time linking is authority, no need to verify again: no restoredUnvalidated to rebuild.
  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: { workspaceScope: binding.workspaceScope, sessionId },
    },
  };
}

/**
 * The original place is replaced primary pane The Complete session binding.
 * draft split after normal session Click the past only update shell activeTaskId, causes primary
 * draft being new session Covered here, first replaced focused secondary of scope + session owner.
 */
export function replacePaneBinding(
  state: PaneLayoutSnapshot,
  paneId: string,
  binding: PaneBinding,
): PaneLayoutSnapshot {
  if (!state.panes[paneId] || paneId === V4_PRIMARY_PANE_ID) {
    return state;
  }
  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: binding,
    },
    focusedPaneId: paneId,
  };
}

export function findPaneIdForSession(
  state: PaneLayoutSnapshot,
  scope: PaneWorkspaceScope,
  sessionId: string,
): string | null {
  for (const [paneId, binding] of Object.entries(state.panes)) {
    if (paneBindingMatchesSession(binding, scope, sessionId)) {
      return paneId;
    }
  }
  return null;
}

/** Tracks to the submission: by dividing nodes id and positioning, clamp to [25%, 75%]; No change returned to the original reference. */
export function setSplitNodeRatio(
  state: PaneLayoutSnapshot,
  splitId: string,
  ratio: number,
): PaneLayoutSnapshot {
  const root = replaceSplitRatio(state.root, splitId, clampSplitRatio(ratio));
  if (root === state.root) {
    return state;
  }
  return { ...state, root };
}

/** Focus on pane: Only the leaves that exist in the current tree are accepted no-op (The original reference). */
export function focusPane(state: PaneLayoutSnapshot, paneId: string): PaneLayoutSnapshot {
  if (state.focusedPaneId === paneId || !leafExists(state.root, paneId)) {
    return state;
  }
  return { ...state, focusedPaneId: paneId };
}

/** Sustainable recovery pane Connected by sessions-index Check out the check-in mark after being present no-op. */
export function confirmRestoredPaneSession(
  state: PaneLayoutSnapshot,
  paneId: string,
): PaneLayoutSnapshot {
  const binding = state.panes[paneId];
  if (!binding?.restoredUnvalidated) {
    return state;
  }
  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: {
        workspaceScope: binding.workspaceScope,
        sessionId: binding.sessionId,
      },
    },
  };
}

/**
 * side bar/“Open on the screen” is: the session already in some pane (by workspaceKey + sessionId and the judgment,
 * The membership/Separation of language)→ Focus on it; otherwise, divide the current focus pane Right to the top and no longer pane → no-op.
 */
export function openSessionInNewPane(
  state: PaneLayoutSnapshot,
  scope: PaneWorkspaceScope,
  sessionId: string,
): PaneLayoutSnapshot {
  const workspaceKey = paneWorkspaceKey(scope);
  for (const [paneId, binding] of Object.entries(state.panes)) {
    if (
      binding.sessionId === sessionId &&
      paneWorkspaceKey(binding.workspaceScope) === workspaceKey
    ) {
      return focusPane(state, paneId);
    }
  }
  return splitPaneAt(state, effectiveFocusedPaneId(state), "row", {
    workspaceScope: scope,
    sessionId,
  });
}

// ============================================================================
// Split-down width (specs/desktop-windows.md, "Split-down width")
// ============================================================================

function replaceSplitSpan(node: PaneLayoutNode, splitId: string, full: boolean): PaneLayoutNode {
  if (node.type === "leaf") {
    return node;
  }
  if (node.id === splitId) {
    if (node.direction !== "column") {
      return node;
    }
    if (full) {
      return node.span === "full" ? node : { ...node, span: "full" as const };
    }
    if (node.span === undefined) {
      return node;
    }
    const { span: _dropped, ...rest } = node;
    return rest;
  }
  const first = replaceSplitSpan(node.first, splitId, full);
  const second = replaceSplitSpan(node.second, splitId, full);
  if (first === node.first && second === node.second) {
    return node;
  }
  return { ...node, first, second };
}

/**
 * Sets or clears the full-width span on one column split. Row splits, unknown ids
 * and unchanged spans are no-ops (original reference). Ratios, bindings and focus
 * are untouched, so toggling an open bottom pane only re-projects its geometry.
 */
export function setPaneLayoutSplitSpan(
  state: PaneLayoutSnapshot,
  splitId: string,
  full: boolean,
): PaneLayoutSnapshot {
  const root = replaceSplitSpan(state.root, splitId, full);
  return root === state.root ? state : { ...state, root };
}

/**
 * The innermost column split whose bottom (`second`) subtree contains `paneId`
 * while its top subtree does not — the split that governs this pane as a bottom
 * pane. Null when the pane is not below any column split.
 */
export function findBottomSplitForPane(
  root: PaneLayoutNode,
  paneId: string,
): { readonly splitId: string; readonly spanFull: boolean } | null {
  let found: { splitId: string; spanFull: boolean } | null = null;
  const visit = (node: PaneLayoutNode): void => {
    if (node.type === "leaf") {
      return;
    }
    if (
      node.direction === "column" &&
      leafExists(node.second, paneId) &&
      !leafExists(node.first, paneId)
    ) {
      // Keep descending: a deeper column split inside `second` is more specific.
      found = { splitId: node.id, spanFull: node.span === "full" };
    }
    visit(node.first);
    visit(node.second);
  };
  visit(root);
  return found;
}

/** Toggles the width of the bottom split governing `paneId`; no-op without one. */
export function withPaneBottomSpan(
  root: PaneLayoutNode,
  paneId: string,
  full: boolean,
): PaneLayoutNode {
  const bottom = findBottomSplitForPane(root, paneId);
  return bottom ? replaceSplitSpan(root, bottom.splitId, full) : root;
}
