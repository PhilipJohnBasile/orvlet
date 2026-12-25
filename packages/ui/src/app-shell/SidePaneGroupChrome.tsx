import { useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Columns2Icon, EllipsisIcon, Rows2Icon, XIcon } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.js";
import { ToolbarIconButton } from "@/ToolbarIconButton.js";
import { cn } from "@/components/lib/utils.js";
import type { SidePaneGroupNode, SidePaneRegion } from "@/lib/sidePaneRegions.js";
import { clampSidePaneLowerRatio, SIDE_PANE_LOWER_RATIO_MAX, SIDE_PANE_LOWER_RATIO_MIN } from "@/lib/sidePaneRegionLayoutStore.js";

/**
 * No group is dragged or stepped narrower than this many px along the divider's axis (when the parent is big enough for two):
 * 54px of group controls plus a tab that can still be seen and grabbed. The stored ratio keeps its 20-80% bounds.
 */
export const SIDE_PANE_GROUP_MIN_PX = 140;
export function clampGroupRatioToMinPx(ratio: number, parentPx: number): number {
  const clamped = clampSidePaneLowerRatio(ratio);
  if (!(parentPx > 0) || parentPx < SIDE_PANE_GROUP_MIN_PX * 2) return clamped;
  const low = Math.max(SIDE_PANE_LOWER_RATIO_MIN, SIDE_PANE_GROUP_MIN_PX / parentPx);
  const high = Math.min(SIDE_PANE_LOWER_RATIO_MAX, 1 - SIDE_PANE_GROUP_MIN_PX / parentPx);
  return Math.min(high, Math.max(low, clamped));
}

/** Linear CSS lengths retain exact divider gaps through nested percentage layouts. */
type Length = { percent: number; px: number };
export type SidePaneGroupRect = { x: Length; y: Length; width: Length; height: Length };
export type SidePaneGroupDividerGeometry = {
  id: string;
  direction: "horizontal" | "vertical";
  ratio: number;
  parent: SidePaneGroupRect;
  rect: SidePaneGroupRect;
};
const length = (percent: number, px = 0): Length => ({ percent, px });
const add = (a: Length, b: Length): Length => length(a.percent + b.percent, a.px + b.px);
const scale = (a: Length, factor: number): Length => length(a.percent * factor, a.px * factor);
const css = (a: Length): string => `calc(${a.percent}% + ${a.px}px)`;
const valueAt = (a: Length, size: number): number => (a.percent * size) / 100 + a.px;

/**
 * Geometry is derived only; the existing panel hook owns the tree and tab placement. With `size` (the px size of the area the
 * groups fill) the effective ratio of every split is the stored ratio clamped so that neither side is narrower than
 * SIDE_PANE_GROUP_MIN_PX while both fit; the stored value itself is never changed, so a ratio saved earlier, or a pane that
 * narrows later, cannot squeeze a group below the minimum and widening the pane restores the stored layout.
 */
export function resolveSidePaneGroupGeometry(
  root: SidePaneGroupNode,
  preview?: { id: string; ratio: number } | null,
  size?: { width: number; height: number } | null,
) {
  const groups = new Map<SidePaneRegion, SidePaneGroupRect>();
  const dividers: SidePaneGroupDividerGeometry[] = [];
  const visit = (node: SidePaneGroupNode, rect: SidePaneGroupRect): void => {
    if (node.type === "leaf") {
      groups.set(node.region, rect);
      return;
    }
    const stored = clampSidePaneLowerRatio(preview?.id === node.id ? preview.ratio : node.ratio);
    const parentPx = size ? valueAt(node.direction === "horizontal" ? rect.width : rect.height, node.direction === "horizontal" ? size.width : size.height) : 0;
    const ratio = clampGroupRatioToMinPx(stored, parentPx);
    const axis = node.direction === "horizontal" ? "x" : "y";
    const dimension = node.direction === "horizontal" ? "width" : "height";
    const first = add(scale(rect[dimension], ratio), length(0, -2));
    const second = add(scale(rect[dimension], 1 - ratio), length(0, -2));
    const boundary = add(rect[axis], scale(rect[dimension], ratio));
    dividers.push({
      id: node.id,
      direction: node.direction,
      ratio,
      parent: rect,
      rect: { ...rect, [axis]: add(boundary, length(0, -2)), [dimension]: length(0, 4) },
    });
    visit(node.first, { ...rect, [dimension]: first });
    visit(node.second, {
      ...rect,
      [axis]: add(boundary, length(0, 2)),
      [dimension]: second,
    });
  };
  visit(root, { x: length(0), y: length(0), width: length(100), height: length(100) });
  return { groups, dividers };
}

export function sidePaneGroupRectStyle(rect: SidePaneGroupRect): CSSProperties {
  return {
    position: "absolute",
    left: css(rect.x),
    top: css(rect.y),
    width: `max(0px, ${css(rect.width)})`,
    height: `max(0px, ${css(rect.height)})`,
  };
}

export function sidePaneGroupBarStyle(rect: SidePaneGroupRect): CSSProperties {
  return { ...sidePaneGroupRectStyle(rect), height: `min(40px, max(0px, ${css(rect.height)}))` };
}

export function sidePaneGroupContentStyle(rect: SidePaneGroupRect): CSSProperties {
  return {
    ...sidePaneGroupRectStyle(rect),
    top: `calc(${css(rect.y)} + min(40px, max(0px, ${css(rect.height)})))`,
    height: `max(0px, calc(${css(rect.height)} - 40px))`,
  };
}

/** Each leaf has its own reachable controls; overflow stays within that leaf's strip. */
export function SidePaneGroupBar({
  region,
  index,
  style,
  focused,
  canSplit,
  children,
  onFocus,
  onSplit,
  onClose,
  closeTitle,
}: {
  region: SidePaneRegion;
  index: number;
  style: CSSProperties;
  focused: boolean;
  canSplit: boolean;
  children: ReactNode;
  onFocus?: (region: SidePaneRegion) => void;
  onSplit?: (direction: "horizontal" | "vertical", region: SidePaneRegion) => void;
  onClose?: (region: SidePaneRegion) => void;
  /** Names the group that receives the tabs when this group closes. */
  closeTitle?: string | undefined;
}) {
  return (
    <div
      role="toolbar"
      aria-label={`Group ${index + 1} toolbar`}
      data-side-pane-group-bar={region}
      data-focused={focused ? "" : undefined}
      style={style}
      onPointerDownCapture={() => onFocus?.(region)}
      onFocusCapture={() => onFocus?.(region)}
      className="@container/group absolute z-20 overflow-x-auto overflow-y-hidden border-b border-border/50 bg-background [app-region:no-drag] data-focused:border-border-hover"
    >
      <div className="flex h-full min-w-0 items-center gap-0.5 px-1">
        <div className="flex min-w-0 flex-1 items-center overflow-x-auto !scrollbar-hide">
          {children}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {onSplit ? (
            <>
              {/* From 110px up the two split icons sit in the bar; in a narrower group they live in the labeled menu below,
                  so the group's tabs keep the width (a group is never narrower than 20% of the pane). */}
              <div className="flex shrink-0 items-center gap-0.5 @max-[110px]/group:hidden">
                {(["horizontal", "vertical"] as const).map((direction) => (
                  <ToolbarIconButton
                    key={direction}
                    className="size-6 shrink-0"
                    disabled={!canSplit}
                    label={direction === "horizontal" ? "Split right" : "Split down"}
                    disabledLabel="Maximum of four groups"
                    icon={direction === "horizontal" ? <Columns2Icon className="size-3.5" /> : <Rows2Icon className="size-3.5" />}
                    onClick={() => onSplit(direction, region)}
                  />
                ))}
              </div>
              <div className="hidden shrink-0 @max-[110px]/group:block">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <ToolbarIconButton className="size-6 shrink-0" label="Group actions" data-testid={`side-pane-group-actions-${region}`} icon={<EllipsisIcon className="size-3.5" />} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem disabled={!canSplit} onSelect={() => onSplit("horizontal", region)}>
                      <Columns2Icon className="size-4" />
                      <span>Split right</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={!canSplit} onSelect={() => onSplit("vertical", region)}>
                      <Rows2Icon className="size-4" />
                      <span>Split down</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </>
          ) : null}
          {onClose ? (
            <ToolbarIconButton
              className="size-6 shrink-0"
              label="Close group"
              hint={closeTitle ?? "Close group and keep its tabs"}
              icon={<XIcon className="size-3.5" />}
              onClick={() => onClose(region)}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function SidePaneGroupDivider({
  geometry,
  containerRef,
  onPreview,
  onCommit,
}: {
  geometry: SidePaneGroupDividerGeometry;
  containerRef: RefObject<HTMLElement | null>;
  onPreview: (value: { id: string; ratio: number } | null) => void;
  onCommit: (id: string, ratio: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const latest = useRef(geometry.ratio);
  const horizontal = geometry.direction === "horizontal";
  const parentPx = () => {
    const bounds = containerRef.current?.getBoundingClientRect();
    if (!bounds) return 0;
    const size = horizontal ? bounds.width : bounds.height;
    return valueAt(horizontal ? geometry.parent.width : geometry.parent.height, size);
  };
  const commit = (ratio: number) => onCommit(geometry.id, clampGroupRatioToMinPx(ratio, parentPx()));
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label="Resize groups"
      aria-orientation={horizontal ? "vertical" : "horizontal"}
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(geometry.ratio * 100)}
      data-side-pane-split-id={geometry.id}
      data-testid="side-pane-region-divider"
      style={sidePaneGroupRectStyle(geometry.rect)}
      className={cn(
        "absolute z-30 touch-none outline-none bg-border/40 hover:bg-ring/50 focus-visible:bg-ring/50 [app-region:no-drag]",
        horizontal ? "cursor-col-resize" : "cursor-row-resize",
      )}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          /* Synthetic pointers have no native capture. */
        }
        latest.current = geometry.ratio;
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (!dragging) return;
        const bounds = containerRef.current?.getBoundingClientRect();
        if (!bounds) return;
        const size = horizontal ? bounds.width : bounds.height;
        const parentSize = valueAt(
          horizontal ? geometry.parent.width : geometry.parent.height,
          size,
        );
        if (parentSize <= 0) return;
        const start =
          (horizontal ? bounds.left : bounds.top) +
          valueAt(horizontal ? geometry.parent.x : geometry.parent.y, size);
        latest.current = clampGroupRatioToMinPx(
          ((horizontal ? event.clientX : event.clientY) - start) / parentSize,
          parentSize,
        );
        onPreview({ id: geometry.id, ratio: latest.current });
      }}
      onPointerUp={(event) => {
        if (!dragging) return;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
        setDragging(false);
        onPreview(null);
        commit(latest.current);
      }}
      onPointerCancel={() => {
        setDragging(false);
        onPreview(null);
      }}
      onKeyDown={(event) => {
        if (event.key === (horizontal ? "ArrowLeft" : "ArrowUp")) commit(geometry.ratio - 0.05);
        else if (event.key === (horizontal ? "ArrowRight" : "ArrowDown"))
          commit(geometry.ratio + 0.05);
        else if (event.key === "Home") commit(0.2);
        else if (event.key === "End") commit(0.8);
        else return;
        event.preventDefault();
      }}
    />
  );
}
