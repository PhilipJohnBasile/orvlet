// Chrome of the split side pane regions (specs/side-pane-layout.md): the resize divider, the
// drop areas that accept a dragged tab, and the positions of the two regions.
import { useCallback, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useDroppable } from "@dnd-kit/core";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  clampSidePaneLowerRatio,
  SIDE_PANE_LOWER_RATIO_MAX,
  SIDE_PANE_LOWER_RATIO_MIN,
  type SidePaneSplitDirection,
} from "@/lib/sidePaneRegionLayoutStore.js";
import type { SidePaneRegion } from "@/lib/sidePaneRegions.js";

export const SIDE_PANE_LOWER_BAR_PX = 40;
const DIVIDER_HALF_PX = 2;
const KEYBOARD_STEP = 0.05;

/** A split destination selects its owner before invoking an existing file/tool action. */
export function SidePaneEmptyRegion({
  region,
  style,
  onFocusRegion,
  actions,
}: {
  region: SidePaneRegion;
  style: CSSProperties;
  onFocusRegion?: (region: SidePaneRegion) => void;
  actions: readonly { id: string; label: string; icon: ReactNode; onOpen: () => void }[];
}) {
  return (
    <div
      data-testid={`side-pane-empty-${region}`}
      style={style}
      onPointerDownCapture={() => onFocusRegion?.(region)}
      onFocusCapture={() => onFocusRegion?.(region)}
      className="z-10 flex min-h-0 items-start justify-start overflow-auto bg-background p-5"
    >
      <div className="flex w-full max-w-sm flex-col gap-0.5" data-testid="open-a-surface-list">
        <h3 className="mb-1 px-2.5 text-ui-base font-medium text-foreground">Tools</h3>
        <p className="mb-2 px-2.5 text-ui-sm text-foreground-subtle">Choose a file or tool for this group.</p>
        {actions.map((action) => (
          <Button
            key={action.id}
            type="button"
            variant="ghost"
            className="h-9 justify-start gap-2.5 px-2.5 text-ui-base font-normal"
            onClick={() => {
              onFocusRegion?.(region);
              action.onOpen();
            }}
          >
            <span className="text-foreground-subtle">{action.icon}</span>
            {action.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** Droppable id of a region strip (or of the "show below" zone when there is no lower region). */
export function sidePaneRegionDropId(region: SidePaneRegion): string {
  return `side-pane-region:${region}`;
}

export function parseSidePaneRegionDropId(id: string): SidePaneRegion | null {
  if (id === "side-pane-region:upper") return "upper";
  if (id === "side-pane-region:lower") return "lower";
  if (id === "side-pane-region:third") return "third";
  if (id === "side-pane-region:fourth") return "fourth";
  return null;
}

/** Absolute position of a region's content inside the shared content container. */
export function sidePaneRegionContentStyle(
  region: SidePaneRegion,
  lowerRatio: number,
  direction: SidePaneSplitDirection = "vertical",
): CSSProperties {
  const upperPercent = (1 - lowerRatio) * 100;
  if (direction === "horizontal") {
    return region === "upper"
      ? {
          position: "absolute",
          left: 0,
          top: 0,
          bottom: 0,
          width: `calc(${upperPercent}% - ${DIVIDER_HALF_PX}px)`,
        }
      : {
          position: "absolute",
          left: `calc(${upperPercent}% + ${DIVIDER_HALF_PX}px)`,
          top: SIDE_PANE_LOWER_BAR_PX,
          bottom: 0,
          width: `calc(${lowerRatio * 100}% - ${DIVIDER_HALF_PX}px)`,
        };
  }
  return region === "upper"
    ? {
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        height: `calc(${upperPercent}% - ${DIVIDER_HALF_PX}px)`,
      }
    : {
        position: "absolute",
        left: 0,
        right: 0,
        top: `calc(${upperPercent}% + ${DIVIDER_HALF_PX + SIDE_PANE_LOWER_BAR_PX}px)`,
        height: `calc(${lowerRatio * 100}% - ${DIVIDER_HALF_PX + SIDE_PANE_LOWER_BAR_PX}px)`,
      };
}

export function sidePaneLowerBarStyle(
  lowerRatio: number,
  direction: SidePaneSplitDirection = "vertical",
): CSSProperties {
  if (direction === "horizontal")
    return {
      position: "absolute",
      left: `calc(${(1 - lowerRatio) * 100}% + ${DIVIDER_HALF_PX}px)`,
      top: 0,
      width: `calc(${lowerRatio * 100}% - ${DIVIDER_HALF_PX}px)`,
      height: SIDE_PANE_LOWER_BAR_PX,
    };
  return {
    position: "absolute",
    left: 0,
    right: 0,
    top: `calc(${(1 - lowerRatio) * 100}% + ${DIVIDER_HALF_PX}px)`,
    height: SIDE_PANE_LOWER_BAR_PX,
  };
}

export function SidePaneRegionDropArea({
  region,
  className,
  style,
  children,
}: {
  region: SidePaneRegion;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: sidePaneRegionDropId(region) });
  return (
    <div
      ref={setNodeRef}
      data-side-pane-region-drop={region}
      data-over={isOver ? "" : undefined}
      className={className}
      style={style}
    >
      {children}
    </div>
  );
}

/**
 * The 4 px separator between the regions. Dragging changes the ratio live and stores it on
 * release; the matching arrow keys move it by 5 %, Home/End go to the limits.
 */
export function SidePaneRegionDivider({
  lowerRatio,
  label,
  containerRef,
  onRatioPreview,
  onRatioCommit,
  direction = "vertical",
}: {
  lowerRatio: number;
  label: string;
  containerRef: React.RefObject<HTMLElement | null>;
  onRatioPreview: (ratio: number | null) => void;
  onRatioCommit: (ratio: number) => void;
  direction?: SidePaneSplitDirection;
}) {
  const [dragging, setDragging] = useState(false);
  const latestRatioRef = useRef(lowerRatio);
  const ratioAt = useCallback(
    (client: number) => {
      const rect = containerRef.current?.getBoundingClientRect();
      const size = direction === "horizontal" ? rect?.width : rect?.height;
      if (!rect || !size || size <= 0) return null;
      return clampSidePaneLowerRatio(
        ((direction === "horizontal" ? rect.right : rect.bottom) - client) / size,
      );
    },
    [containerRef, direction],
  );
  const commitKeyboard = (ratio: number) => onRatioCommit(clampSidePaneLowerRatio(ratio));
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={direction === "horizontal" ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuemin={Math.round(SIDE_PANE_LOWER_RATIO_MIN * 100)}
      aria-valuemax={Math.round(SIDE_PANE_LOWER_RATIO_MAX * 100)}
      aria-valuenow={Math.round(lowerRatio * 100)}
      data-testid="side-pane-region-divider"
      data-dragging={dragging ? "" : undefined}
      className={cn(
        "group absolute z-30 touch-none outline-none",
        direction === "horizontal"
          ? "inset-y-0 w-1 cursor-col-resize"
          : "inset-x-0 h-1 cursor-row-resize",
        // A 1px hairline marks the seam between regions (one canvas, no framed cards).
        "before:pointer-events-none before:absolute before:bg-border before:content-['']",
        direction === "horizontal"
          ? "before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2"
          : "before:inset-x-0 before:top-1/2 before:h-px before:-translate-y-1/2",
        "after:pointer-events-none after:absolute after:rounded-full after:bg-foreground-subtlest/50 after:opacity-0 after:transition-opacity after:content-['']",
        direction === "horizontal"
          ? "after:inset-y-2 after:left-1/2 after:w-0.5 after:-translate-x-1/2"
          : "after:inset-x-2 after:top-1/2 after:h-0.5 after:-translate-y-1/2",
        "hover:after:opacity-100 focus-visible:after:opacity-100 data-dragging:after:opacity-100",
      )}
      style={
        direction === "horizontal"
          ? { left: `calc(${(1 - lowerRatio) * 100}% - ${DIVIDER_HALF_PX}px)` }
          : { top: `calc(${(1 - lowerRatio) * 100}% - ${DIVIDER_HALF_PX}px)` }
      }
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          /* Synthetic tests may not own a native pointer. */
        }
        latestRatioRef.current = lowerRatio;
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (!dragging) return;
        const ratio = ratioAt(direction === "horizontal" ? event.clientX : event.clientY);
        if (ratio === null) return;
        latestRatioRef.current = ratio;
        onRatioPreview(ratio);
      }}
      onPointerUp={(event) => {
        if (!dragging) return;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
        setDragging(false);
        onRatioPreview(null);
        onRatioCommit(latestRatioRef.current);
      }}
      onPointerCancel={() => {
        setDragging(false);
        onRatioPreview(null);
      }}
      onKeyDown={(event) => {
        if (event.key === (direction === "horizontal" ? "ArrowLeft" : "ArrowUp"))
          commitKeyboard(lowerRatio + KEYBOARD_STEP);
        else if (event.key === (direction === "horizontal" ? "ArrowRight" : "ArrowDown"))
          commitKeyboard(lowerRatio - KEYBOARD_STEP);
        else if (event.key === "Home") commitKeyboard(SIDE_PANE_LOWER_RATIO_MAX);
        else if (event.key === "End") commitKeyboard(SIDE_PANE_LOWER_RATIO_MIN);
        else return;
        event.preventDefault();
      }}
    />
  );
}

/** Moves focus to a side pane tab once it has been rendered in its (possibly new) strip. */
export function focusSidePaneTabSoon(tabId: string): void {
  requestAnimationFrame(() => {
    window.setTimeout(() => {
      const target = Array.from(
        document.querySelectorAll<HTMLElement>("[data-side-pane-tab-id]"),
      ).find((element) => element.dataset.sidePaneTabId === tabId);
      target?.focus({ preventScroll: true });
    }, 0);
  });
}
