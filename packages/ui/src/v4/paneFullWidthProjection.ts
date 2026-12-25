// Shell projection for a full-width bottom split (specs/desktop-windows.md,
// "Split-down width"): pure geometry derived from the one pane-layout snapshot.
// The outermost column split with span "full" divides the workspace body at its
// boundary; its bottom subtree spans the full body width below the boundary,
// every other leaf stays in the conversation column above it, and the docked
// side pane keeps only the strip above the boundary. No layout state lives here.
import { leafPaneIds, type PaneLayoutNode } from "@/v4/paneLayoutTree.js";
import { computePaneRects, type PaneRect } from "@/v4/splitViewCommands.js";

export interface FullWidthBottom {
  readonly splitId: string;
  /** Body-height fraction where the bottom region starts (the split boundary). */
  readonly boundary: number;
  readonly bottomPaneIds: readonly string[];
  /** The bottom subtree's column in conversation coordinates, mapped to full width. */
  readonly bottomColumn: { readonly x: number; readonly width: number };
}

interface FullSplitCandidate {
  readonly splitId: string;
  readonly boundary: number;
  readonly bottomColumn: { x: number; width: number };
  readonly bottomPaneIds: readonly string[];
}

function findFullSplits(node: PaneLayoutNode, rect: PaneRect, out: FullSplitCandidate[]): void {
  if (node.type === "leaf") {
    return;
  }
  if (node.direction === "row") {
    const firstWidth = rect.width * node.ratio;
    findFullSplits(node.first, { ...rect, width: firstWidth }, out);
    findFullSplits(
      node.second,
      { ...rect, x: rect.x + firstWidth, width: rect.width - firstWidth },
      out,
    );
    return;
  }
  const firstHeight = rect.height * node.ratio;
  const boundary = rect.y + firstHeight;
  if (node.span === "full") {
    out.push({
      splitId: node.id,
      boundary,
      bottomColumn: { x: rect.x, width: rect.width },
      bottomPaneIds: leafPaneIds(node.second),
    });
  }
  findFullSplits(node.first, { ...rect, height: firstHeight }, out);
  findFullSplits(
    node.second,
    { ...rect, y: boundary, height: rect.height - firstHeight },
    out,
  );
}

/**
 * The full-width bottom governing body geometry: the outermost full column split
 * (smallest boundary; ties keep tree order). Nested full splits below it stay
 * inside its bottom region and are projected pane-locally within it.
 */
export function resolveFullWidthBottom(root: PaneLayoutNode): FullWidthBottom | null {
  const candidates: FullSplitCandidate[] = [];
  findFullSplits(root, { x: 0, y: 0, width: 1, height: 1 }, candidates);
  if (candidates.length === 0) {
    return null;
  }
  const [first, ...rest] = candidates;
  const winner = rest.reduce(
    (best, candidate) => (candidate.boundary < best.boundary ? candidate : best),
    first!,
  );
  return {
    splitId: winner.splitId,
    boundary: winner.boundary,
    bottomPaneIds: winner.bottomPaneIds,
    bottomColumn: winner.bottomColumn,
  };
}

export type SidePaneDockSide = "left" | "right";

export interface BodyProjectionInput {
  readonly sidePaneOpen: boolean;
  readonly dock: SidePaneDockSide;
  /** Fraction of body width taken by the docked side pane when open (0..1). */
  readonly sidePaneWidthFraction: number;
}

export interface BodyProjection {
  readonly panes: ReadonlyMap<string, PaneRect>;
  readonly sidePane: PaneRect | null;
  readonly fullBottom: FullWidthBottom | null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

/**
 * Disjoint rectangles in workspace-body coordinates (0..1) for every conversation
 * leaf and the docked side pane. Without a full-width bottom this is the existing
 * arrangement: conversation column beside a full-height side pane. With one, the
 * bottom leaves span the body below the boundary and both the conversation column
 * and the side pane end at the boundary (stored ratios are never rewritten; a top
 * leaf whose stored rect crosses the boundary is truncated in projection only).
 */
export function projectBodyRects(root: PaneLayoutNode, input: BodyProjectionInput): BodyProjection {
  const leafRects = computePaneRects(root);
  const fullBottom = resolveFullWidthBottom(root);
  const sideWidth = input.sidePaneOpen ? clamp01(input.sidePaneWidthFraction) : 0;
  const conversation =
    input.dock === "left"
      ? { x: sideWidth, width: 1 - sideWidth }
      : { x: 0, width: 1 - sideWidth };
  const boundary = fullBottom?.boundary ?? 1;
  const bottomIds = new Set(fullBottom?.bottomPaneIds ?? []);
  const panes = new Map<string, PaneRect>();
  for (const [paneId, rect] of leafRects) {
    if (fullBottom && bottomIds.has(paneId)) {
      const column = fullBottom.bottomColumn;
      panes.set(paneId, {
        x: column.width > 0 ? (rect.x - column.x) / column.width : 0,
        y: rect.y,
        width: column.width > 0 ? rect.width / column.width : 1,
        height: rect.height,
      });
      continue;
    }
    const top = Math.min(rect.y, boundary);
    const bottom = Math.min(rect.y + rect.height, boundary);
    panes.set(paneId, {
      x: conversation.x + rect.x * conversation.width,
      y: top,
      width: rect.width * conversation.width,
      height: Math.max(0, bottom - top),
    });
  }
  const sidePane: PaneRect | null = input.sidePaneOpen
    ? {
        x: input.dock === "left" ? 0 : 1 - sideWidth,
        y: 0,
        width: sideWidth,
        height: boundary,
      }
    : null;
  return { panes, sidePane, fullBottom };
}

/** Rect of a top leaf renormalized into the top-region host (height = boundary). */
export function projectTopLeafRect(rect: PaneRect, boundary: number): PaneRect {
  const safeBoundary = boundary > 0 && boundary < 1 ? boundary : 1;
  const top = Math.min(rect.y, safeBoundary);
  const bottom = Math.min(rect.y + rect.height, safeBoundary);
  return {
    x: rect.x,
    y: top / safeBoundary,
    width: rect.width,
    height: Math.max(0, bottom - top) / safeBoundary,
  };
}

/** Rect of a bottom leaf renormalized into the full-width bottom host. */
export function projectBottomLeafRect(rect: PaneRect, fullBottom: FullWidthBottom): PaneRect {
  const { boundary, bottomColumn } = fullBottom;
  const heightFraction = 1 - boundary > 0 ? 1 - boundary : 1;
  return {
    x: bottomColumn.width > 0 ? (rect.x - bottomColumn.x) / bottomColumn.width : 0,
    y: Math.max(0, rect.y - boundary) / heightFraction,
    width: bottomColumn.width > 0 ? rect.width / bottomColumn.width : 1,
    height: rect.height / heightFraction,
  };
}

export interface NumericDivider {
  readonly splitId: string;
  readonly direction: "row" | "column";
  readonly ratio: number;
  /** Main-axis boundary and cross-axis span in conversation coordinates (0..1). */
  readonly boundary: number;
  readonly crossStart: number;
  readonly crossLength: number;
  /** Fraction of the container main axis this split's region occupies. */
  readonly regionFraction: number;
  readonly spanFull: boolean;
}

/** Numeric divider geometry for projected (full-width) rendering. */
export function collectNumericDividers(root: PaneLayoutNode): NumericDivider[] {
  const dividers: NumericDivider[] = [];
  const visit = (node: PaneLayoutNode, rect: PaneRect): void => {
    if (node.type === "leaf") {
      return;
    }
    if (node.direction === "row") {
      const boundary = rect.x + rect.width * node.ratio;
      dividers.push({
        splitId: node.id,
        direction: "row",
        ratio: node.ratio,
        boundary,
        crossStart: rect.y,
        crossLength: rect.height,
        regionFraction: rect.width,
        spanFull: false,
      });
      visit(node.first, { ...rect, width: rect.width * node.ratio });
      visit(node.second, {
        ...rect,
        x: boundary,
        width: rect.width * (1 - node.ratio),
      });
      return;
    }
    const boundary = rect.y + rect.height * node.ratio;
    dividers.push({
      splitId: node.id,
      direction: "column",
      ratio: node.ratio,
      boundary,
      crossStart: rect.x,
      crossLength: rect.width,
      regionFraction: rect.height,
      spanFull: node.span === "full",
    });
    visit(node.first, { ...rect, height: rect.height * node.ratio });
    visit(node.second, {
      ...rect,
      y: boundary,
      height: rect.height * (1 - node.ratio),
    });
  };
  visit(root, { x: 0, y: 0, width: 1, height: 1 });
  return dividers;
}

/** Percent-string rect for WorkbenchLeafPane's absolute positioning. */
export function paneRectToRectExpr(rect: PaneRect): {
  left: string;
  top: string;
  width: string;
  height: string;
} {
  const pct = (value: number) => `${clamp01(value) * 100}%`;
  return { left: pct(rect.x), top: pct(rect.y), width: pct(rect.width), height: pct(rect.height) };
}
