import { useEffect, useRef, type PointerEvent } from "react";
import { useRegisterHeaderMoreEntries } from "@/WorkspaceHeaderSections/headerMoreEntriesContext.js";
import { ArrowLeft, ArrowRight, ChevronDown, GripVertical } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import type { WorkspaceArea } from "@/app-shell/workspaceMainPanelPlacement.js";
import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";

/** Moves the whole area through the shell's presentation owner, never its individual tabs. */
export function WorkspaceAreaPlacementControls({
  workspaceKey,
  area,
  onMove,
  disabled = false,
  onAreaPointerDown,
}: {
  workspaceKey: string;
  area: WorkspaceArea;
  onMove: (side: SidePaneDock) => void;
  disabled?: boolean;
  onAreaPointerDown?: (event: PointerEvent<HTMLButtonElement>) => (() => void) | void;
}) {
  const name = area === "code" ? "Code" : "Chat";
  const cancelGesture = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cancelGesture.current?.();
    cancelGesture.current = null;
  }, [workspaceKey, area, disabled]);

  // In a narrow header (below 620px) the grip and the Move menu hide and the same two moves are listed in the header's labeled More menu.
  const registerMoreEntries = useRegisterHeaderMoreEntries();
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  useEffect(() => {
    if (!registerMoreEntries || disabled) return undefined;
    registerMoreEntries("area-placement", [
      { id: "move-left", label: `Move ${name} area left`, icon: ArrowLeft, onSelect: () => onMoveRef.current("left") },
      { id: "move-right", label: `Move ${name} area right`, icon: ArrowRight, onSelect: () => onMoveRef.current("right") },
    ]);
    return () => registerMoreEntries("area-placement", []);
  }, [registerMoreEntries, disabled, name]);

  return (
    <div
      className="flex shrink-0 items-center rounded-lg hover:bg-hover [app-region:no-drag] @max-[619px]/workspace-header:hidden"
      data-workspace-area-controls={area}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        draggable={false}
        disabled={disabled}
        aria-label={`Move ${name} area`}
        title={`Drag ${name} to the left or right`}
        className="h-7 w-5 touch-none cursor-grab rounded-r-none px-0 text-foreground-subtle hover:bg-transparent active:cursor-grabbing"
        onDragStart={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (disabled) return;
          const cancel = onAreaPointerDown?.(event);
          if (cancel) cancelGesture.current = cancel;
        }}
      >
        <GripVertical className="size-3.5" aria-hidden="true" />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={`${name} area placement`}
            title={`${name} area placement`}
            className="h-7 gap-1 rounded-l-none pl-0.5 pr-2 text-ui-sm font-medium text-foreground-subtle hover:bg-transparent"
          >
            <span>Move</span>
            <ChevronDown aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>Move {name} area</DropdownMenuLabel>
          <DropdownMenuItem
            disabled={disabled}
            onSelect={() => {
              if (!disabled) onMove("left");
            }}
          >
            <ArrowLeft aria-hidden="true" />
            Move left
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={disabled}
            onSelect={() => {
              if (!disabled) onMove("right");
            }}
          >
            <ArrowRight aria-hidden="true" />
            Move right
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
