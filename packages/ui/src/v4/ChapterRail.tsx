// Chapter rail (specs/session-chapters.md): a slim column at the top-left edge of the conversation
// that expands on hover or keyboard focus into the list of chapters; activating one scrolls to it.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion.js";
import { cn } from "@/components/lib/utils.js";
import { logger } from "@/logger.js";
import { useSessionAnnotations } from "@/v4/SessionAnnotationsContext.js";
import {
  CHAPTER_RAIL_PREVIEW_COUNT,
  CHAPTER_RAIL_TICK_COUNT,
  buildSessionChapters,
  listBookmarks,
  resolveActiveChapterIndex,
  type SessionChapter,
} from "@/v4/sessionChapters.js";

export interface ChapterRailProps {
  rows: readonly ConversationRow[];
  renderUnits: readonly { turnId: string }[];
  activeRowId: number | undefined;
  canLoadOlder: boolean;
  loadingOlder: boolean;
  onLoadAllOlder?: () => Promise<unknown>;
  onJump: (target: { unitIndex: number; rowId: number }, behavior: ScrollBehavior) => void;
}

export function ChapterRail({
  rows,
  renderUnits,
  activeRowId,
  canLoadOlder,
  loadingOlder,
  onLoadAllOlder,
  onJump,
}: ChapterRailProps) {
  const { intl } = useOrvletIntl();
  const context = useSessionAnnotations();
  const prefersReducedMotion = usePrefersReducedMotion();
  // Expansion belongs to one task: switching tasks in the same pane starts collapsed.
  const taskId = context?.taskId ?? null;
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = taskId !== null && expandedFor === taskId;
  const [showAll, setShowAll] = useState(false);
  // Bookmarks view: only the messages the user pinned (specs/app-ui-refresh-2026-10.md §6).
  const [view, setView] = useState<"all" | "bookmarks">("all");
  const navRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  // Escape returns focus to the rail button; that focus must not expand the panel again.
  const suppressFocusExpandRef = useRef(false);
  const pins = context?.annotations.chapterPins;
  const { chapters, unresolvedPinCount } = useMemo(
    () => buildSessionChapters(rows, pins ?? []),
    [pins, rows],
  );
  const unitIndexByTurnId = useMemo(() => {
    const map = new Map<string, number>();
    renderUnits.forEach((unit, index) => {
      if (!map.has(unit.turnId)) map.set(unit.turnId, index);
    });
    return map;
  }, [renderUnits]);
  const activeIndex = resolveActiveChapterIndex(chapters, activeRowId);

  const expand = useCallback(() => setExpandedFor(taskId), [taskId]);
  const collapse = useCallback((restoreFocus: boolean) => {
    setExpandedFor(null);
    setShowAll(false);
    if (restoreFocus) {
      suppressFocusExpandRef.current = true;
      toggleRef.current?.focus();
      suppressFocusExpandRef.current = false;
    }
  }, []);

  // Like a popover: a pointer press or focus anywhere else collapses the panel, also when focus
  // left without a blur (the focused element was removed).
  useEffect(() => {
    if (!expanded) return;
    const collapseIfOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && navRef.current?.contains(target)) return;
      collapse(false);
    };
    document.addEventListener("pointerdown", collapseIfOutside, true);
    document.addEventListener("focusin", collapseIfOutside);
    return () => {
      document.removeEventListener("pointerdown", collapseIfOutside, true);
      document.removeEventListener("focusin", collapseIfOutside);
    };
  }, [collapse, expanded]);

  const jump = useCallback(
    (chapter: SessionChapter) => {
      const unitIndex = unitIndexByTurnId.get(chapter.turnId);
      if (unitIndex === undefined) {
        logger.warn("[session-chapters] chapter row is not in the rendered turns", {
          rowId: chapter.rowId,
        });
        return;
      }
      onJump({ unitIndex, rowId: chapter.rowId }, prefersReducedMotion ? "auto" : "smooth");
    },
    [onJump, prefersReducedMotion, unitIndexByTurnId],
  );

  const canLoadEarlier = unresolvedPinCount > 0 && canLoadOlder && Boolean(onLoadAllOlder);
  if (!context || (chapters.length === 0 && !canLoadEarlier)) return null;

  const listed = view === "bookmarks" ? listBookmarks(chapters) : chapters;
  const visible = showAll || view === "bookmarks" ? listed : listed.slice(0, CHAPTER_RAIL_PREVIEW_COUNT);
  const hiddenCount = listed.length - visible.length;
  const tickCount = Math.min(chapters.length, CHAPTER_RAIL_TICK_COUNT);
  const railLabel = intl.formatMessage({ id: "sessionChapters.rail" });

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      event.stopPropagation();
      collapse(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (!listRef.current?.contains(event.target as Node)) return;
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-chapter-key]") ?? [],
    );
    if (buttons.length === 0) return;
    event.preventDefault();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "ArrowDown"
        ? (current + 1) % buttons.length
        : (current - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  return (
    <nav
      aria-label={railLabel}
      data-testid="v4-chapter-rail"
      data-chapter-count={chapters.length}
      ref={navRef}
      // Like the prompt navigator, only where the conversation keeps a side margin (≥ 864px), so it
      // never covers transcript text; below the pane chrome when that floats at the top-left.
      className={cn(
        "invisible absolute left-1 z-20 @min-[864px]/conversation:visible",
        context.paneChromeAtTopLeft ? "top-11" : "top-2",
      )}
      onKeyDown={handleKeyDown}
      onPointerEnter={expand}
      onPointerLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) collapse(false);
      }}
      onFocus={() => {
        if (!suppressFocusExpandRef.current) expand();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) collapse(false);
      }}
    >
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-label={intl.formatMessage(
          { id: "sessionChapters.railToggle" },
          { count: String(chapters.length) },
        )}
        onClick={() => (expanded ? collapse(false) : expand())}
        className="flex w-6 flex-col items-center gap-1 rounded-md py-1 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
      >
        {Array.from({ length: tickCount }, (_, index) => (
          <span
            key={index}
            aria-hidden="true"
            className={cn(
              "block h-0.5 w-3 rounded-full",
              index === activeIndex ? "bg-brand" : "bg-foreground-subtlest",
            )}
          />
        ))}
      </button>
      <div
        className={cn(
          "absolute left-7 top-0 w-72 max-w-[calc(100vw-4rem)] rounded-lg border border-border bg-popover p-1.5 shadow-md",
          expanded ? "block" : "hidden",
        )}
      >
        <div className="flex items-center gap-1 px-1 pb-1 pt-0.5" role="group" aria-label={railLabel}>
          {(["all", "bookmarks"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={view === option}
              data-chapter-view={option}
              onClick={() => setView(option)}
              className={cn(
                "rounded-md px-2 py-0.5 text-ui-sm hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
                view === option ? "bg-accent font-medium text-foreground" : "text-foreground-subtle",
              )}
            >
              {intl.formatMessage({ id: option === "all" ? "sessionChapters.viewAll" : "sessionChapters.viewBookmarks" })}
            </button>
          ))}
        </div>
        {view === "bookmarks" && visible.length === 0 ? (
          <p className="px-2 py-1.5 text-ui-sm text-foreground-subtle" data-testid="v4-bookmarks-empty">
            {intl.formatMessage({ id: "sessionChapters.bookmarksEmpty" })}
          </p>
        ) : null}
        <ul
          id={listId}
          ref={listRef}
          className="max-h-80 overflow-y-auto"
        >
          {visible.map((chapter) => {
            const index = chapters.indexOf(chapter);
            return (
              <li key={chapter.key}>
                <button
                  type="button"
                  data-chapter-key={chapter.key}
                  aria-current={index === activeIndex ? "location" : undefined}
                  onClick={() => jump(chapter)}
                  className={cn(
                    "flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
                    index === activeIndex && "bg-accent",
                  )}
                >
                  <span className="flex w-full min-w-0 items-center gap-1.5 text-ui-base text-foreground">
                    <span className="truncate">{chapter.title}</span>
                    {chapter.source === "pinned" ? (
                      <span className="shrink-0 rounded bg-surface px-1 text-ui-xs text-foreground-subtle">
                        {intl.formatMessage({ id: "sessionChapters.pinnedBadge" })}
                      </span>
                    ) : null}
                  </span>
                  {chapter.summary ? (
                    <span className="line-clamp-2 text-ui-sm text-foreground-subtle">
                      {chapter.summary}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
        {hiddenCount > 0 ? (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="mt-1 w-full rounded-md px-2 py-1 text-left text-ui-sm text-brand hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
          >
            {intl.formatMessage(
              { id: "sessionChapters.showAll" },
              { count: String(chapters.length) },
            )}
          </button>
        ) : null}
        {canLoadEarlier && onLoadAllOlder ? (
          <button
            type="button"
            disabled={loadingOlder}
            aria-busy={loadingOlder || undefined}
            onClick={() => {
              void onLoadAllOlder().catch((error: unknown) =>
                logger.warn("[session-chapters] loading earlier history failed", error),
              );
            }}
            className="mt-1 w-full rounded-md px-2 py-1 text-left text-ui-sm text-foreground-subtle hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused disabled:opacity-60"
          >
            {intl.formatMessage(
              { id: "sessionChapters.loadEarlier" },
              { count: String(unresolvedPinCount) },
            )}
          </button>
        ) : null}
      </div>
    </nav>
  );
}
