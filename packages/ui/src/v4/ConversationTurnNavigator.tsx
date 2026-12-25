import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  TID_V4_TURN_NAVIGATOR,
  TID_V4_TURN_NAVIGATOR_ITEM,
  TID_V4_TURN_NAVIGATOR_TOOLTIP,
  testId,
} from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  createConversationTurnNavigatorItemsSelector,
  resolveConversationTurnNavigatorActiveUnitIndex,
  resolveConversationTurnNavigatorBarVisualState,
  resolveConversationTurnNavigatorVisualFocusItemIndex,
  type ConversationTurnNavigatorItem,
  type ConversationTurnNavigatorVirtualItem,
} from "@/v4/conversationTurnNavigatorHelpers.js";
import type { ConversationTurnRenderUnit } from "@/v4/conversationTurnRenderUnits.js";
import type { ConversationTurnRenderUnitsPartition } from "@/v4/conversationTurnRenderUnitsCache.js";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion.js";

export interface ConversationTurnNavigatorProps {
  enabled?: boolean;
  /** Accepts either a `{ history, tail }` partition or a flat unit list for legacy callers. */
  renderUnits: ConversationTurnRenderUnitsPartition | readonly ConversationTurnRenderUnit[];
  scrollOffsetPx: number;
  viewportHeightPx: number;
  virtualItems: readonly ConversationTurnNavigatorVirtualItem[];
  activeQueryRowId?: number;
  isHydratingDirectory?: boolean;
  onJumpToQuery: (target: { unitIndex: number; rowId: number }, behavior: ScrollBehavior) => void;
}

const EMPTY_UNIT_PARTITION: ConversationTurnRenderUnitsPartition = { history: [], tail: [] };

function isRenderUnitsPartition(
  value: ConversationTurnRenderUnitsPartition | readonly ConversationTurnRenderUnit[],
): value is ConversationTurnRenderUnitsPartition {
  return !Array.isArray(value);
}

function usePartitionedRenderUnits(
  renderUnits: ConversationTurnRenderUnitsPartition | readonly ConversationTurnRenderUnit[],
): ConversationTurnRenderUnitsPartition {
  const previousHistoryRef = useRef<readonly ConversationTurnRenderUnit[]>([]);
  return useMemo(() => {
    if (isRenderUnitsPartition(renderUnits)) {
      previousHistoryRef.current = renderUnits.history;
      return renderUnits;
    }
    if (renderUnits.length === 0) {
      previousHistoryRef.current = EMPTY_UNIT_PARTITION.history;
      return EMPTY_UNIT_PARTITION;
    }
    const historyLen = renderUnits.length - 1;
    const previousHistory = previousHistoryRef.current;
    let history: readonly ConversationTurnRenderUnit[];
    if (previousHistory.length === historyLen) {
      let same = true;
      for (let index = 0; index < historyLen; index += 1) {
        if (previousHistory[index] !== renderUnits[index]) {
          same = false;
          break;
        }
      }
      history = same ? previousHistory : renderUnits.slice(0, historyLen);
    } else {
      history = renderUnits.slice(0, historyLen);
    }
    previousHistoryRef.current = history;
    return { history, tail: [renderUnits[historyLen]!] };
  }, [renderUnits]);
}

function ConversationTurnNavigatorImpl({
  enabled = true,
  renderUnits,
  scrollOffsetPx,
  viewportHeightPx,
  virtualItems,
  activeQueryRowId,
  isHydratingDirectory = false,
  onJumpToQuery,
}: ConversationTurnNavigatorProps) {
  const { intl } = useOrvletIntl();
  const prefersReducedMotion = usePrefersReducedMotion();
  const [interactionItemIndex, setInteractionItemIndex] = useState<number | undefined>(undefined);
  const partitionedRenderUnits = usePartitionedRenderUnits(renderUnits);
  const selectItems = useMemo(() => createConversationTurnNavigatorItemsSelector(), []);
  const items = useMemo(
    () =>
      selectItems(partitionedRenderUnits, {
        assistantEmptyPreview: intl.formatMessage({
          id: "chat.turnNavigator.emptyAssistant",
        }),
        assistantRunningPreview: intl.formatMessage({
          id: "chat.turnNavigator.runningAssistant",
        }),
        userFallbackPreview: intl.formatMessage({
          id: "chat.turnNavigator.userFallback",
        }),
      }),
    [intl, partitionedRenderUnits, selectItems],
  );

  const activeUnitIndex = useMemo(
    () =>
      resolveConversationTurnNavigatorActiveUnitIndex({
        items,
        scrollOffsetPx,
        viewportHeightPx,
        virtualItems,
      }),
    [items, scrollOffsetPx, viewportHeightPx, virtualItems],
  );
  const itemIndexes = useMemo(() => {
    const byRowId = new Map<number, number>();
    const firstByUnitIndex = new Map<number, number>();
    items.forEach((item, index) => {
      byRowId.set(item.rowId, index);
      if (!firstByUnitIndex.has(item.unitIndex)) {
        firstByUnitIndex.set(item.unitIndex, index);
      }
    });
    return { byRowId, firstByUnitIndex };
  }, [items]);
  const activeItemIndex =
    (activeQueryRowId === undefined ? undefined : itemIndexes.byRowId.get(activeQueryRowId)) ??
    (activeUnitIndex === undefined
      ? undefined
      : itemIndexes.firstByUnitIndex.get(activeUnitIndex)) ??
    -1;
  const visualFocusItemIndex = resolveConversationTurnNavigatorVisualFocusItemIndex({
    activeItemIndex,
    interactionItemIndex,
  });
  const railScrollRef = useRef<HTMLDivElement>(null);
  const getRailScrollElement = useCallback(() => railScrollRef.current, []);
  const getRailItemKey = useCallback((index: number) => items[index]?.key ?? index, [items]);
  const railVirtualizer = useVirtualizer({
    enabled,
    count: items.length,
    estimateSize: () => 10,
    getItemKey: getRailItemKey,
    getScrollElement: getRailScrollElement,
    overscan: 6,
  });
  const virtualRows = railVirtualizer.getVirtualItems();

  useEffect(() => {
    if (!enabled || activeItemIndex < 0 || items.length < 2) return;
    railVirtualizer.scrollToIndex(activeItemIndex, { align: "auto" });
    const element = railScrollRef.current;
    if (!element) return;
    window.queueMicrotask(() => {
      if (railScrollRef.current !== element) return;
      // When the directory expands from tail to thousands of items in the same commit as scrollToIndex,
      // Chromium may coalesce scroll notifications; dispatch a local scroll event to sync the rail observer.
      element.dispatchEvent(new Event("scroll"));
    });
  }, [activeItemIndex, enabled, items.length, railVirtualizer]);

  if (items.length < 2) {
    return null;
  }

  return (
    <nav
      aria-label={intl.formatMessage({ id: "chat.turnNavigator.label" })}
      aria-busy={isHydratingDirectory}
      data-testid={TID_V4_TURN_NAVIGATOR}
      data-item-count={items.length}
      data-rendered-item-count={virtualRows.length}
      className="pointer-events-none invisible absolute inset-y-0 left-0 z-10 w-12 -translate-x-2 opacity-0 transition-[opacity,transform,visibility] duration-150 ease-out motion-reduce:transition-none @min-[864px]/conversation:visible @min-[864px]/conversation:translate-x-0 @min-[864px]/conversation:opacity-100"
    >
      <div
        ref={railScrollRef}
        // Explicitly disable horizontal overflow so hover magnification never spawns a horizontal scrollbar.
        className="!scrollbar-hide pointer-events-auto absolute left-3 top-1/2 max-h-[calc(100%-6rem)] w-9 -translate-y-1/2 overflow-x-hidden overflow-y-auto py-1"
        onPointerLeave={() => setInteractionItemIndex(undefined)}
        onScroll={() => setInteractionItemIndex(undefined)}
      >
        {/* A virtualized list: each rendered item states its position in the whole list. */}
        <div
          role="list"
          className="relative w-9"
          style={{ height: `${railVirtualizer.getTotalSize()}px` }}
        >
          {virtualRows.map((virtualRow) => {
            const itemIndex = virtualRow.index;
            const item = items[itemIndex];
            if (!item) return null;
            return (
              <ConversationTurnNavigatorItemView
                key={item.key}
                item={item}
                itemIndex={itemIndex}
                itemCount={items.length}
                start={virtualRow.start}
                active={itemIndex === activeItemIndex}
                visualDistance={
                  visualFocusItemIndex === undefined
                    ? undefined
                    : Math.min(3, Math.abs(itemIndex - visualFocusItemIndex))
                }
                prefersReducedMotion={prefersReducedMotion}
                onInteractionChange={setInteractionItemIndex}
                onJumpToQuery={onJumpToQuery}
              />
            );
          })}
        </div>
      </div>
    </nav>
  );
}

// Isolate each HoverCard to its own visual inputs so hover or stream updates only touch affected rows.
const ConversationTurnNavigatorItemView = memo(function ConversationTurnNavigatorItemView({
  item,
  itemIndex,
  itemCount,
  start,
  active,
  visualDistance,
  prefersReducedMotion,
  onInteractionChange,
  onJumpToQuery,
}: {
  item: ConversationTurnNavigatorItem;
  itemIndex: number;
  itemCount: number;
  start: number;
  active: boolean;
  visualDistance: number | undefined;
  prefersReducedMotion: boolean;
  onInteractionChange: (index: number | undefined) => void;
  onJumpToQuery: ConversationTurnNavigatorProps["onJumpToQuery"];
}) {
  const { intl } = useOrvletIntl();
  const visualState = resolveConversationTurnNavigatorBarVisualState({
    itemIndex: 0,
    visualFocusItemIndex: visualDistance,
  });
  const showScrollActiveColor = visualDistance === undefined && active;
  return (
    <div
      role="listitem"
      aria-posinset={itemIndex + 1}
      aria-setsize={itemCount}
      className="absolute left-0 top-0 h-2.5 w-9"
      style={{ transform: `translateY(${start}px)` }}
    >
      <HoverCard closeDelay={80} openDelay={120}>
        <HoverCardTrigger asChild>
          <button
            type="button"
            aria-current={active ? "location" : undefined}
            aria-label={intl.formatMessage(
              { id: "chat.turnNavigator.jumpToQuery" },
              { index: String(itemIndex + 1) },
            )}
            data-testid={testId(TID_V4_TURN_NAVIGATOR_ITEM, item.key)}
            data-item-index={itemIndex}
            data-unit-index={item.unitIndex}
            data-turn-id={item.turnId}
            data-query-row-id={item.rowId}
            data-active={active ? "true" : "false"}
            data-running={item.isRunning ? "true" : "false"}
            data-visual-color-tone={visualState.colorTone}
            data-visual-scale={String(visualState.scaleX)}
            data-visual-tone={visualState.tone}
            onBlur={() => onInteractionChange(undefined)}
            onClick={() =>
              onJumpToQuery(
                { unitIndex: item.unitIndex, rowId: item.rowId },
                prefersReducedMotion ? "auto" : "smooth",
              )
            }
            onFocus={() => onInteractionChange(itemIndex)}
            onPointerEnter={() => onInteractionChange(itemIndex)}
            onPointerLeave={() => onInteractionChange(undefined)}
            className="flex h-2.5 w-9 items-center justify-start rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <span
              className={cn(
                "block h-0.5 w-3 origin-left rounded-full transition-[height,opacity,transform,background-color] duration-150 ease-out motion-reduce:transition-none",
                visualState.colorTone === "focus" && "bg-foreground",
                visualState.colorTone === "muted" &&
                  (showScrollActiveColor ? "bg-foreground" : "bg-foreground-subtlest"),
              )}
              style={{
                opacity: showScrollActiveColor
                  ? 0.9
                  : item.isRunning
                    ? Math.max(visualState.opacity, 0.72)
                    : visualState.opacity,
                transform: `scaleX(${visualState.scaleX})`,
              }}
            />
          </button>
        </HoverCardTrigger>
        <HoverCardContent
          align="start"
          side="right"
          sideOffset={8}
          data-testid={testId(TID_V4_TURN_NAVIGATOR_TOOLTIP, item.key)}
          className="w-80 max-w-[calc(100vw-2rem)] border border-popover-border bg-popover p-3 text-popover-foreground shadow-lg"
        >
          <div className="space-y-2">
            <p className="line-clamp-2 whitespace-pre-line text-ui-base font-medium leading-5">
              {item.userPreview}
            </p>
            <p
              className={cn(
                "line-clamp-3 whitespace-pre-line text-ui-base leading-5",
                item.assistantPreviewKind === "text"
                  ? "text-popover-foreground/80"
                  : "text-foreground-subtle",
              )}
            >
              {item.assistantPreview}
            </p>
          </div>
        </HoverCardContent>
      </HoverCard>
    </div>
  );
});

export const ConversationTurnNavigator = memo(ConversationTurnNavigatorImpl, (previous, next) => {
  if (previous.enabled !== next.enabled) return false;
  // Keep outer shell transitions while CSS-hidden without propagating body updates; re-enabling reads latest props.
  if (next.enabled === false) return true;
  return (
    previous.renderUnits === next.renderUnits &&
    previous.isHydratingDirectory === next.isHydratingDirectory &&
    previous.onJumpToQuery === next.onJumpToQuery &&
    previous.activeQueryRowId === next.activeQueryRowId &&
    // When an exact query anchor is active, pixel scroll offsets do not change the rail display.
    (next.activeQueryRowId !== undefined ||
      (previous.scrollOffsetPx === next.scrollOffsetPx &&
        previous.viewportHeightPx === next.viewportHeightPx &&
        previous.virtualItems === next.virtualItems))
  );
});
