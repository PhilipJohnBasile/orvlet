import { memo, useMemo, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion.js";
import {
  buildConversationTurnNavigatorItems,
  resolveConversationTurnNavigatorActiveUnitIndex,
  type ConversationTurnNavigatorVirtualItem,
} from "@/v4/conversationTurnNavigatorHelpers.js";
import { buildConversationMinimapEntries } from "@/v4/conversationTurnMinimapModel.js";
import type { ConversationTurnRenderUnit } from "@/v4/conversationTurnRenderUnits.js";

export interface ConversationTurnMinimapProps {
  renderUnits: readonly ConversationTurnRenderUnit[];
  scrollOffsetPx: number;
  viewportHeightPx: number;
  virtualItems: readonly ConversationTurnNavigatorVirtualItem[];
  activeQueryRowId?: number;
  onJumpToQuery: (target: { unitIndex: number; rowId: number }, behavior: ScrollBehavior) => void;
}

const MAX_RENDERED_TICKS = 60;

function ConversationTurnMinimapImpl({
  renderUnits,
  scrollOffsetPx,
  viewportHeightPx,
  virtualItems,
  activeQueryRowId,
  onJumpToQuery,
}: ConversationTurnMinimapProps) {
  const { intl } = useOrvletIntl();
  const prefersReducedMotion = usePrefersReducedMotion();
  const [expanded, setExpanded] = useState(false);

  const items = useMemo(
    () =>
      buildConversationTurnNavigatorItems(renderUnits, {
        assistantEmptyPreview: intl.formatMessage({ id: "chat.turnNavigator.emptyAssistant" }),
        assistantRunningPreview: intl.formatMessage({ id: "chat.turnNavigator.runningAssistant" }),
        userFallbackPreview: intl.formatMessage({ id: "chat.turnNavigator.userFallback" }),
      }),
    [intl, renderUnits],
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

  const activeItemIndex = useMemo(() => {
    if (activeQueryRowId !== undefined) {
      const byRow = items.findIndex((item) => item.rowId === activeQueryRowId);
      if (byRow >= 0) return byRow;
    }
    if (activeUnitIndex !== undefined) {
      const byUnit = items.findIndex((item) => item.unitIndex === activeUnitIndex);
      if (byUnit >= 0) return byUnit;
    }
    return items.length - 1;
  }, [activeQueryRowId, activeUnitIndex, items]);

  const entries = useMemo(
    () => buildConversationMinimapEntries(items, activeItemIndex),
    [items, activeItemIndex],
  );

  if (entries.length < 2) {
    return null;
  }

  const visibleTicks =
    entries.length <= MAX_RENDERED_TICKS
      ? entries
      : entries.slice(entries.length - MAX_RENDERED_TICKS);

  return (
    <aside
      aria-label="Conversation turn minimap"
      data-testid="v4-conversation-minimap"
      data-expanded={expanded ? "true" : "false"}
      onPointerEnter={() => setExpanded(true)}
      onPointerLeave={() => setExpanded(false)}
      onFocus={() => setExpanded(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setExpanded(false);
        }
      }}
      className="pointer-events-none invisible absolute inset-y-0 right-2 z-10 flex items-center justify-end @min-[960px]/conversation:visible"
    >
      <div className="pointer-events-auto relative flex items-center">
        {/* Collapsed right-edge hairline tick strip */}
        <div
          aria-hidden={expanded ? "true" : undefined}
          className={cn(
            "flex flex-col items-end gap-1.5 rounded-full py-2 pl-2 pr-0.5 transition-opacity duration-150",
            expanded ? "opacity-0 pointer-events-none" : "opacity-80 hover:opacity-100",
          )}
        >
          {visibleTicks.map((entry) => (
            <span
              key={entry.key}
              className={cn(
                "block h-0.5 rounded-full transition-all duration-150",
                entry.active
                  ? "w-4 bg-foreground"
                  : entry.isRunning
                    ? "w-3 bg-brand"
                    : "w-2 bg-foreground-subtlest/70",
              )}
            />
          ))}
        </div>

        {/* Expanded numbered single-line turn preview list */}
        {expanded ? (
          <div
            role="list"
            data-testid="v4-conversation-minimap-panel"
            className="absolute right-0 top-1/2 max-h-[min(60vh,24rem)] w-64 -translate-y-1/2 overflow-y-auto rounded-xl border border-popover-border bg-popover/95 p-1.5 text-popover-foreground shadow-lg backdrop-blur-md"
          >
            <div className="flex items-center justify-between px-2 py-1 text-ui-xs font-medium text-foreground-subtle">
              <span>Turns</span>
              <span className="tabular-nums">{entries.length}</span>
            </div>
            <div className="mt-0.5 flex flex-col gap-0.5">
              {entries.map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  role="listitem"
                  aria-current={entry.active ? "location" : undefined}
                  data-testid={`v4-minimap-turn-${entry.turnNumber}`}
                  onClick={() =>
                    onJumpToQuery(
                      { unitIndex: entry.unitIndex, rowId: entry.rowId },
                      prefersReducedMotion ? "auto" : "smooth",
                    )
                  }
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    entry.active
                      ? "bg-surface-selected font-medium text-foreground"
                      : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  <span className="w-5 shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                    {String(entry.turnNumber).padStart(2, "0")}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                  {entry.isRunning ? (
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-brand"
                    />
                  ) : null}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

export const ConversationTurnMinimap = memo(ConversationTurnMinimapImpl);
