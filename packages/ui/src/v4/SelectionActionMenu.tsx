import { useEffect, useLayoutEffect, useRef } from "react";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { createPortal } from "react-dom";
import { cn } from "@/components/lib/utils.js";
import { useOverlayPortalContainer } from "@/components/ui/overlay-portal-container.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

// The cause of the problem: Markdown He had copied a fixed width of a row menu, and was gradually broken down with the dialogue flow.
// The two locations only transfer the location and movement of the selected area, shared display and size measurement, to avoid the re-appearance of style differences.
export function SelectionActionMenu({
  center,
  top,
  bottom,
  singleLimit,
  sideActionDisabled,
  sideDisabledTitle,
  onAddToCurrentTask,
  onAskInSideChat,
  onQuoteInReply,
  onTranslate,
  onCite,
}: {
  center: number;
  top: number;
  bottom: number;
  singleLimit?: boolean;
  sideActionDisabled?: boolean;
  sideDisabledTitle?: string;
  onAddToCurrentTask: () => void;
  onAskInSideChat: () => void;
  /** Row 1680: insert the selection as a block quote into this task's composer (⌘L). */
  onQuoteInReply?: () => void;
  /** Row 2675: append a translation request for the selection to this task's composer. */
  onTranslate?: () => void;
  /** Row 3138: insert the selected words as a chip at the composer caret. */
  onCite?: () => void;
}) {
  const { intl, locale } = useOrvletIntl();
  const ref = useRef<HTMLDivElement>(null);
  // In a popped-out side pane the menu belongs to the child window and uses its viewport.
  const portalTarget = useOverlayPortalContainer() ?? document.body;
  const view = portalTarget.ownerDocument.defaultView ?? window;
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const position = () => {
      const rect = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(12, Math.min(view.innerWidth - rect.width - 12, center - rect.width / 2))}px`;
      const preferredTop = top - rect.height - 8 >= 12 ? top - rect.height - 8 : bottom + 8;
      menu.style.top = `${Math.max(12, Math.min(view.innerHeight - rect.height - 12, preferredTop))}px`;
    };
    position();
    const ResizeObserverImpl = view.ResizeObserver ?? globalThis.ResizeObserver;
    const observer =
      typeof ResizeObserverImpl === "undefined" ? null : new ResizeObserverImpl(position);
    observer?.observe(menu);
    return () => observer?.disconnect();
  }, [center, top, bottom, singleLimit, locale, view]);
  // ⌘L quotes and ⌘I adds as context while the menu is shown (Ctrl off Apple).
  const actionsRef = useRef({ onAddToCurrentTask, onQuoteInReply, singleLimit });
  actionsRef.current = { onAddToCurrentTask, onQuoteInReply, singleLimit };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const primary = isAppleKeyboardPlatform() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!primary || event.altKey || event.shiftKey || actionsRef.current.singleLimit) return;
      const key = event.key.toLowerCase();
      if (key === "l" && actionsRef.current.onQuoteInReply) {
        event.preventDefault();
        actionsRef.current.onQuoteInReply();
      } else if (key === "i") {
        event.preventDefault();
        actionsRef.current.onAddToCurrentTask();
      }
    };
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [view]);
  return createPortal(
    <div
      ref={ref}
      data-conversation-selection-tooltip="true"
      style={{
        width: "max-content",
        maxWidth: Math.min(576, view.innerWidth - 24),
        left: 12,
        top: 12,
      }}
      className="fixed z-50 flex overflow-hidden rounded-lg border border-popover-border bg-menu text-ui-sm text-foreground shadow-md"
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
    >
      {singleLimit ? (
        <div className="px-2.5 py-1.5 text-[var(--color-warning)]">
          {intl.formatMessage({ id: "chat.selections.limit.single" })}
        </div>
      ) : (
        <>
          {onQuoteInReply ? (
            <>
              <button
                type="button"
                data-conversation-selection-action="quote-in-reply"
                className="min-w-0 px-2.5 py-1.5 hover:bg-menu-hover"
                title={isAppleKeyboardPlatform() ? "Quote in reply (⌘L)" : "Quote in reply (Ctrl+L)"}
                onClick={onQuoteInReply}
              >
                Quote in reply
              </button>
              <div className="w-px shrink-0 bg-border" />
            </>
          ) : null}
          {onCite ? (
            <>
              <button type="button" data-conversation-selection-action="cite" className="min-w-0 px-2.5 py-1.5 hover:bg-menu-hover" onClick={onCite}>
                Cite in composer
              </button>
              <div className="w-px shrink-0 bg-border" />
            </>
          ) : null}
          {onTranslate ? (
            <>
              <button
                type="button"
                data-conversation-selection-action="translate"
                className="min-w-0 px-2.5 py-1.5 hover:bg-menu-hover"
                onClick={onTranslate}
              >
                Translate
              </button>
              <div className="w-px shrink-0 bg-border" />
            </>
          ) : null}
          <button
            type="button"
            data-conversation-selection-action="add-to-task"
            className="min-w-0 px-2.5 py-1.5 hover:bg-menu-hover"
            onClick={onAddToCurrentTask}
          >
            {intl.formatMessage({ id: "chat.selections.addToTask" })}
          </button>
          <div className="w-px shrink-0 bg-border" />
          <button
            type="button"
            data-conversation-selection-action="ask-in-side-chat"
            disabled={sideActionDisabled}
            title={sideActionDisabled ? sideDisabledTitle : undefined}
            className={cn(
              "min-w-0 px-2.5 py-1.5 hover:bg-menu-hover",
              sideActionDisabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
            )}
            onClick={() => {
              if (!sideActionDisabled) onAskInSideChat();
            }}
          >
            {intl.formatMessage({ id: "chat.selections.askInSideChat" })}
          </button>
        </>
      )}
    </div>,
    portalTarget,
  );
}
