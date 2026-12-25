import { useRef, type ReactNode } from "react";
import { ChevronDownIcon, EllipsisIcon, PanelRightIcon, type LucideIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";

export interface WorkspaceHeaderMenuEntry {
  id: string;
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
  disabledReason?: string;
  /** Marks a toggle that is currently on. */
  active?: boolean;
}

/**
 * The one labeled "Panels" entry of the task header (DESIGN.md "Shell and pages"): Files, Changes, Terminal,
 * Run & Debug and Preview, each with its visible name. The side pane's Tools landing keeps the longer list.
 */
export function WorkspaceToolsMenuButton({
  entries,
  className,
}: {
  entries: readonly WorkspaceHeaderMenuEntry[];
  className?: string;
}) {
  if (entries.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="workspace-tools-menu"
          aria-label="Panels"
          className={cn("h-7 gap-1.5 px-2 text-ui-sm font-medium text-foreground-subtle hover:text-foreground [app-region:no-drag]", className)}
        >
          <PanelRightIcon className="size-4" aria-hidden="true" />
          <span>Panels</span>
          <ChevronDownIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {entries.map(({ id, label, icon: Icon, onSelect, disabledReason, active }) => (
          <DropdownMenuItem
            key={id}
            data-testid={`workspace-tools-menu-${id}`}
            disabled={Boolean(disabledReason)}
            title={disabledReason}
            onSelect={onSelect}
          >
            <Icon className="size-4" aria-hidden="true" />
            <span className="flex-1">{label}</span>
            {active ? <span className="text-ui-xs text-foreground-subtle">On</span> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Narrow headers collapse the secondary actions into this labeled menu; icon-only buttons never stand alone
 * (the side-pane toggle excepted). Wide headers show the same actions with visible text instead.
 */
export function WorkspaceHeaderMoreMenu({
  entries,
  className,
  children,
}: {
  entries: readonly WorkspaceHeaderMenuEntry[];
  className?: string;
  /** Extra rows after the entries, for example the Help sub-menu. */
  children?: ReactNode;
}) {
  const pendingDrawer = useRef<(() => void) | null>(null);
  if (entries.length === 0 && !children) return null;
  return (
    <DropdownMenu>
      <ControlHintTooltip title="More" side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            data-testid="workspace-header-more-menu"
            data-window-bar-council-access={
              entries.some((entry) => entry.id === "workbench-council" && !entry.disabledReason) || undefined
            }
            aria-label="More actions"
            className={cn("text-foreground-subtle hover:text-foreground [app-region:no-drag]", className)}
          >
            <EllipsisIcon className="size-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent
        align="end"
        className="min-w-44"
        onCloseAutoFocus={(event) => {
          // The drawer takes focus after Radix releases its modal focus trap.
          const open = pendingDrawer.current;
          pendingDrawer.current = null;
          if (!open) return;
          event.preventDefault();
          open();
        }}
      >
        {entries.map(({ id, label, icon: Icon, onSelect, disabledReason, active }) => (
          <DropdownMenuItem
            key={id}
            data-testid={`workspace-header-more-${id}`}
            disabled={Boolean(disabledReason)}
            title={disabledReason}
            onSelect={() => {
              if (id === "workbench-council" && !active) pendingDrawer.current = onSelect;
              else onSelect();
            }}
          >
            <Icon className="size-4" aria-hidden="true" />
            <span className="flex-1">{label}</span>
            {active ? <span className="text-ui-xs text-foreground-subtle">On</span> : null}
          </DropdownMenuItem>
        ))}
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
