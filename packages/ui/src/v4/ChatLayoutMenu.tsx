import { useId } from "react";
import { Maximize2, Minimize2, PanelsTopLeft, SquareSplitHorizontal, SquareSplitVertical } from "lucide-react";
import {
  TID_V4_SPLIT_DOWN,
  TID_V4_SPLIT_DOWN_FULL,
  TID_V4_SPLIT_MAXIMIZE_TOGGLE,
  TID_V4_SPLIT_OPEN,
  TID_V4_SPLIT_SPAN_MENU_TOGGLE,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { ChatReadingMenuSection } from "@/v4/ChatReadingMenuSection.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";

/** Presentation only; the chat workbench owns focus, admission and split state. */
export function ChatLayoutMenu({
  canSplit,
  disabledReason,
  onSplit,
  focusedBottomSpan,
  onToggleFocusedBottomSpan,
  canToggleMaximized = false,
  maximized = false,
  onToggleMaximized,
}: {
  canSplit: boolean;
  disabledReason?: string;
  onSplit: (direction: "right" | "down", spanFull?: boolean) => void;
  /** Width choice for the focused pane when it is an open bottom pane. */
  focusedBottomSpan?: "full" | "local" | null;
  onToggleFocusedBottomSpan?: () => void;
  /** Maximize / Restore for the focused pane (specs/desktop-windows.md, "Maximized pane"). */
  canToggleMaximized?: boolean;
  maximized?: boolean;
  onToggleMaximized?: () => void;
}) {
  const descriptionId = useId();
  return (
    <DropdownMenu>
      <ControlHintTooltip title="Chat layout" side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Chat layout"
            className="h-7 gap-1.5 px-2 text-ui-sm text-foreground-subtle hover:bg-hover hover:text-foreground [app-region:no-drag] @max-[979px]/workspace-header:hidden"
          >
            <PanelsTopLeft className="size-3.5" aria-hidden="true" />
            <span>Layout</span>
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent align="start" className="w-80 p-2">
        <DropdownMenuLabel className="px-1 pt-0.5 pb-1.5">Split active chat</DropdownMenuLabel>
        <div className="grid grid-cols-2 gap-1.5 px-1 pb-1">
          <DropdownMenuItem
            data-testid={TID_V4_SPLIT_OPEN}
            disabled={!canSplit}
            aria-describedby={!canSplit ? descriptionId : undefined}
            className="flex-col items-start gap-1 rounded-lg border border-border/70 bg-surface/50 px-2.5 py-2 data-[highlighted]:border-border data-[highlighted]:bg-menu-hover"
            onSelect={() => {
              if (canSplit) onSplit("right");
            }}
          >
            <SquareSplitHorizontal className="size-4" aria-hidden="true" />
            <span className="text-ui-sm font-medium leading-tight">Split right</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid={TID_V4_SPLIT_DOWN}
            disabled={!canSplit}
            aria-describedby={!canSplit ? descriptionId : undefined}
            className="flex-col items-start gap-1 rounded-lg border border-border/70 bg-surface/50 px-2.5 py-2 data-[highlighted]:border-border data-[highlighted]:bg-menu-hover"
            onSelect={() => {
              if (canSplit) onSplit("down");
            }}
          >
            <SquareSplitVertical className="size-4" aria-hidden="true" />
            <span className="text-ui-sm font-medium leading-tight">Split down</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid={TID_V4_SPLIT_DOWN_FULL}
            disabled={!canSplit}
            aria-describedby={!canSplit ? descriptionId : undefined}
            className="flex-col items-start gap-1 rounded-lg border border-border/70 bg-surface/50 px-2.5 py-2 data-[highlighted]:border-border data-[highlighted]:bg-menu-hover"
            onSelect={() => {
              if (canSplit) onSplit("down", true);
            }}
          >
            <SquareSplitVertical className="size-4" aria-hidden="true" />
            <span className="text-ui-sm font-medium leading-tight">Split full width</span>
          </DropdownMenuItem>
          {onToggleMaximized ? (
            <DropdownMenuItem
              data-testid={TID_V4_SPLIT_MAXIMIZE_TOGGLE}
              data-maximized={maximized ? "true" : "false"}
              aria-pressed={maximized}
              disabled={!canToggleMaximized}
              className="flex-col items-start gap-1 rounded-lg border border-border/70 bg-surface/50 px-2.5 py-2 data-[highlighted]:border-border data-[highlighted]:bg-menu-hover"
              onSelect={onToggleMaximized}
            >
              {maximized ? <Minimize2 className="size-4" aria-hidden="true" /> : <Maximize2 className="size-4" aria-hidden="true" />}
              <span className="text-ui-sm font-medium leading-tight">
                {maximized ? "Restore panes" : "Maximize pane"}
              </span>
            </DropdownMenuItem>
          ) : null}
        </div>
        {focusedBottomSpan && onToggleFocusedBottomSpan ? (
          <DropdownMenuItem
            data-testid={TID_V4_SPLIT_SPAN_MENU_TOGGLE}
            data-bottom-span={focusedBottomSpan}
            aria-pressed={focusedBottomSpan === "full"}
            onSelect={onToggleFocusedBottomSpan}
          >
            <SquareSplitVertical aria-hidden="true" />
            {focusedBottomSpan === "full"
              ? "Bottom pane: this pane only"
              : "Bottom pane: full width"}
          </DropdownMenuItem>
        ) : null}
        <ChatReadingMenuSection />
        {!canSplit ? (
          <p id={descriptionId} className="px-2 pt-1 text-ui-xs text-foreground-subtle">
            {disabledReason}
          </p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
