import { useEffect, useRef } from "react";
import { StickyNote, X } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { TabsTrigger } from "@/components/ui/tabs.js";
import type { OrvletPaneView } from "@orvlet/services";
import { herdStatusLabel } from "@/herd/herdStatusText.js";
import { TERMINAL_TAB_DRAG_MIME, readTerminalTabDragPayload, serializeTerminalTabDragPayload } from "@/lib/terminalTabDrag.js";
import { TerminalAgentIcon } from "@/terminal/terminalAgentIcon.js";
import { TerminalNeedsInputBadge } from "@/terminal/TerminalNeedsInputBadge.js";
import { acknowledgeTerminalAgentNeedsInput } from "@/terminal/terminalAgentNotifications.js";
import type { TerminalSessionDescriptor } from "@/terminal/terminalPanelState.js";

export function TerminalTabTrigger({
  session,
  title,
  closeLabel,
  isActive,
  agent = null,
  note = "",
  onClose,
  onReorder,
}: {
  session: TerminalSessionDescriptor;
  title: string;
  closeLabel: string;
  isActive: boolean;
  /** The coding agent in this terminal and its state (specs/herd.md), when one is detected. */
  agent?: OrvletPaneView | null;
  /** Row 2493: the free-text note the user keeps on this session. */
  note?: string;
  onClose: (sessionId: string) => void;
  /** Row 2561: another tab of this panel was dropped on this one. */
  onReorder?: (movedSessionId: string, targetSessionId: string) => void;
}) {
  const wasActiveRef = useRef(isActive);
  useEffect(() => {
    if (isActive && !wasActiveRef.current) {
      acknowledgeTerminalAgentNeedsInput(session.id);
    }
    wasActiveRef.current = isActive;
  }, [isActive, session.id]);

  return (
    <TabsTrigger value={session.id} asChild>
      <div
        data-active={isActive ? "" : undefined}
        data-state={isActive ? "active" : "inactive"}
        onClick={() => acknowledgeTerminalAgentNeedsInput(session.id)}
        draggable
        onDragStart={(event) => {
          // Dropped on the agent pane, the tab hands the agent its output (row 2686).
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData(TERMINAL_TAB_DRAG_MIME, serializeTerminalTabDragPayload({ sessionId: session.id, title }));
          event.dataTransfer.setData("text/plain", title);
        }}
        onDragOver={(event) => {
          if (onReorder && Array.from(event.dataTransfer.types).includes(TERMINAL_TAB_DRAG_MIME)) event.preventDefault();
        }}
        onDrop={(event) => {
          const moved = onReorder ? readTerminalTabDragPayload(event.dataTransfer) : null;
          if (!moved || moved.sessionId === session.id) return;
          event.preventDefault();
          onReorder?.(moved.sessionId, session.id);
        }}
        className={cn(
          "group relative inline-flex !h-7 w-auto max-w-36 min-w-0 flex-none shrink-0 cursor-default items-center justify-start gap-1 overflow-hidden whitespace-nowrap rounded-lg border !border-transparent !bg-transparent pl-2 pr-1 text-ui-base font-medium text-foreground-subtle transition-all",
          "hover:text-foreground",
          !isActive && "hover:!bg-hover",
          "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring",
          "data-active:!bg-selected data-active:text-foreground",
        )}
      >
        <span
          data-terminal-tab-content=""
          className="flex min-w-0 flex-1 overflow-hidden whitespace-nowrap"
        >
          <span className="min-w-0 truncate">{title}</span>
        </span>
        {agent?.agent ? <TerminalAgentIcon agent={agent.agent} /> : null}
        {note ? (
          <StickyNote
            className="size-3 shrink-0 text-foreground-subtle"
            aria-label={`Note: ${note}`}
            data-testid="terminal-tab-note"
          />
        ) : null}
        {agent ? (
          <span
            className="shrink-0 rounded-md px-1 text-ui-sm text-foreground-subtle"
            data-testid="terminal-tab-agent-status"
            title={`${agent.agent}: ${herdStatusLabel(agent.status)}`}
          >
            {herdStatusLabel(agent.status)}
          </span>
        ) : null}
        <TerminalNeedsInputBadge sessionId={session.id} variant="tab" />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={closeLabel}
          className={cn(
            "shrink-0 rounded-md",
            !isActive &&
              "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
          )}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onClose(session.id);
          }}
        >
          <X className="size-3" />
        </Button>
      </div>
    </TabsTrigger>
  );
}
