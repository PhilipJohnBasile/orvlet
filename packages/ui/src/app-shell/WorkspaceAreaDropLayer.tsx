import type { ReactNode, Ref } from "react";
import { cn } from "@/components/lib/utils.js";
import type { WorkspaceAreaDragPayload } from "./workspaceMainPanelPlacement.js";
import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";

/** A projection of the shell's pointer gesture; it never admits native file or tab drops. */
export function WorkspaceAreaDropLayer({
  workspaceKey, activeDrag, preview, targetRef, children,
}: {
  workspaceKey: string;
  activeDrag: WorkspaceAreaDragPayload | null;
  preview: SidePaneDock | null;
  targetRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const active = activeDrag?.workspaceKey === workspaceKey ? activeDrag : null;
  return (
    <div ref={targetRef} className="relative flex min-h-0 min-w-0 flex-1" data-workspace-area-drop-layer="true">
      {children}
      {active ? (
        <div className="absolute inset-0 z-50 flex" data-workspace-area-drop-overlay="true" aria-hidden="true">
          {(["left", "right"] as const).map((side) => (
            <div key={side} data-workspace-area-drop-side={side} data-active={preview === side || undefined}
              className={cn(
                "flex min-w-0 flex-1 items-center justify-center border-2 border-transparent bg-background/60 text-ui-base text-foreground backdrop-blur-xs",
                preview === side && "border-primary bg-primary/10",
              )}>
              Move {active.area === "code" ? "Code" : "Chat"} {side}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
