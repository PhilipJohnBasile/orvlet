// View ▸ Split View commands (specs/desktop-windows.md, section 1): pure layout decisions on the
// split tree (focus order, nearest neighbor, leaf swap, close target, native menu state). The
// workbench host (V4WorkspaceChatArea) applies them to paneLayoutStore / workbenchGroupStore.
import type { SplitViewMenuState } from "@orvlet/shared";
import {
  countPanes,
  MAX_WORKBENCH_PANES,
  V4_PRIMARY_PANE_ID,
  leafPaneIds,
  type PaneLayoutNode,
} from "@/v4/paneLayoutTree.js";

export type SplitMoveDirection = "left" | "right" | "up" | "down";

export interface PaneRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Leaf rectangles in container fractions (0..1), from the stored split ratios. */
export function computePaneRects(root: PaneLayoutNode): Map<string, PaneRect> {
  const rects = new Map<string, PaneRect>();
  const visit = (node: PaneLayoutNode, rect: PaneRect) => {
    if (node.type === "leaf") {
      rects.set(node.paneId, rect);
      return;
    }
    if (node.direction === "row") {
      const firstWidth = rect.width * node.ratio;
      visit(node.first, { ...rect, width: firstWidth });
      visit(node.second, { ...rect, x: rect.x + firstWidth, width: rect.width - firstWidth });
    } else {
      const firstHeight = rect.height * node.ratio;
      visit(node.first, { ...rect, height: firstHeight });
      visit(node.second, { ...rect, y: rect.y + firstHeight, height: rect.height - firstHeight });
    }
  };
  visit(root, { x: 0, y: 0, width: 1, height: 1 });
  return rects;
}

const EDGE_EPSILON = 1e-6;

function overlap(aStart: number, aLength: number, bStart: number, bLength: number): number {
  return Math.max(0, Math.min(aStart + aLength, bStart + bLength) - Math.max(aStart, bStart));
}

/**
 * The pane whose rectangle touches the given edge of `paneId` and overlaps it most along that
 * edge; ties go to the pane nearer the start (top or left). Null when nothing is on that side.
 */
export function findNeighborPane(
  root: PaneLayoutNode,
  paneId: string,
  direction: SplitMoveDirection,
): string | null {
  const rects = computePaneRects(root);
  const source = rects.get(paneId);
  if (!source) return null;
  let best: { paneId: string; overlap: number; start: number } | null = null;
  for (const [candidateId, candidate] of rects) {
    if (candidateId === paneId) continue;
    let touches = false;
    let shared = 0;
    let start = 0;
    if (direction === "left" || direction === "right") {
      touches =
        direction === "left"
          ? Math.abs(candidate.x + candidate.width - source.x) < EDGE_EPSILON
          : Math.abs(source.x + source.width - candidate.x) < EDGE_EPSILON;
      shared = overlap(source.y, source.height, candidate.y, candidate.height);
      start = candidate.y;
    } else {
      touches =
        direction === "up"
          ? Math.abs(candidate.y + candidate.height - source.y) < EDGE_EPSILON
          : Math.abs(source.y + source.height - candidate.y) < EDGE_EPSILON;
      shared = overlap(source.x, source.width, candidate.x, candidate.width);
      start = candidate.x;
    }
    if (!touches || shared <= EDGE_EPSILON) continue;
    if (
      !best ||
      shared > best.overlap + EDGE_EPSILON ||
      (Math.abs(shared - best.overlap) <= EDGE_EPSILON && start < best.start)
    ) {
      best = { paneId: candidateId, overlap: shared, start };
    }
  }
  return best?.paneId ?? null;
}

/** Swaps the positions of two leaves; unrelated subtrees keep their references. */
export function swapPaneLeaves(root: PaneLayoutNode, a: string, b: string): PaneLayoutNode {
  if (a === b) return root;
  const ids = leafPaneIds(root);
  if (!ids.includes(a) || !ids.includes(b)) return root;
  const visit = (node: PaneLayoutNode): PaneLayoutNode => {
    if (node.type === "leaf") {
      if (node.paneId === a) return { type: "leaf", paneId: b };
      if (node.paneId === b) return { type: "leaf", paneId: a };
      return node;
    }
    const first = visit(node.first);
    const second = visit(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  };
  return visit(root);
}

/**
 * Screen-reader announcement for a completed pane move (specs/desktop-windows.md):
 * the moved pane's 1-based position in layout order after the swap; null when absent.
 */
export function paneMovedAnnouncement(root: PaneLayoutNode, paneId: string): string | null {
  const ids = leafPaneIds(root);
  const index = ids.indexOf(paneId);
  return index < 0 ? null : `Pane moved. Position ${index + 1} of ${ids.length}.`;
}

/** The pane `delta` steps from `current` in layout order, wrapping; null with fewer than 2 panes. */
export function cyclePaneId(root: PaneLayoutNode, current: string, delta: 1 | -1): string | null {
  const ids = leafPaneIds(root);
  if (ids.length < 2) return null;
  const index = ids.indexOf(current);
  const start = index < 0 ? 0 : index;
  return ids[(start + delta + ids.length) % ids.length] ?? null;
}

export type CloseSplitDecision =
  /** Close this (non-primary) pane. */
  | { kind: "close-pane"; paneId: string }
  /** The primary pane is focused with exactly one other pane holding a task: keep that task alone. */
  | { kind: "keep-only"; paneId: string }
  | null;

/**
 * Close Split View: the focused pane unless it is the primary pane. With the primary focused and
 * exactly one other pane that holds a task, that task stays open alone; otherwise nothing.
 */
export function resolveCloseSplit(input: {
  root: PaneLayoutNode;
  focusedPaneId: string;
  /** Whether a (non-primary) pane holds a task rather than an empty draft. */
  paneHasSession: (paneId: string) => boolean;
}): CloseSplitDecision {
  const ids = leafPaneIds(input.root);
  if (ids.length < 2 || !ids.includes(input.focusedPaneId)) return null;
  if (input.focusedPaneId !== V4_PRIMARY_PANE_ID) {
    return { kind: "close-pane", paneId: input.focusedPaneId };
  }
  const others = ids.filter((id) => id !== V4_PRIMARY_PANE_ID);
  const [other] = others;
  return others.length === 1 && other && input.paneHasSession(other)
    ? { kind: "keep-only", paneId: other }
    : null;
}

/**
 * The maximized pane that actually applies (specs/desktop-windows.md, "Maximized pane"): the
 * transient host state counts only while that pane is still a leaf of a layout with other panes.
 */
export function effectiveMaximizedPaneId(
  root: PaneLayoutNode,
  maximizedPaneId: string | null | undefined,
): string | null {
  if (!maximizedPaneId) return null;
  const ids = leafPaneIds(root);
  return ids.length > 1 && ids.includes(maximizedPaneId) ? maximizedPaneId : null;
}

/**
 * Maximize / Restore: the focused pane becomes maximized, or the current maximized pane is
 * restored when it is the focused one. Null when there is nothing to maximize.
 */
export function resolveToggleMaximizedPaneId(
  root: PaneLayoutNode,
  focusedPaneId: string,
  maximizedPaneId: string | null | undefined,
): string | null {
  const current = effectiveMaximizedPaneId(root, maximizedPaneId);
  if (current !== null && current === focusedPaneId) return null;
  return effectiveMaximizedPaneId(root, focusedPaneId);
}

/** Native menu state for the current layout (all false when the host cannot run split commands). */
export function computeSplitViewMenuState(input: {
  enabled: boolean;
  root: PaneLayoutNode;
  focusedPaneId: string;
  /** Moving is off while an in-memory draft pane is shown beside a session group. */
  canMove: boolean;
  paneHasSession: (paneId: string) => boolean;
}): SplitViewMenuState {
  const paneCount = countPanes({ root: input.root, panes: {}, focusedPaneId: input.focusedPaneId });
  const enabled = input.enabled;
  const neighbor = (direction: SplitMoveDirection) =>
    enabled &&
    input.canMove &&
    findNeighborPane(input.root, input.focusedPaneId, direction) !== null;
  return {
    canSplit: enabled && paneCount < MAX_WORKBENCH_PANES,
    canFocusOther: enabled && paneCount > 1,
    canClose: enabled && resolveCloseSplit(input) !== null,
    canMoveLeft: neighbor("left"),
    canMoveRight: neighbor("right"),
    canMoveUp: neighbor("up"),
    canMoveDown: neighbor("down"),
    canToggleMaximized: enabled && paneCount > 1,
  };
}
