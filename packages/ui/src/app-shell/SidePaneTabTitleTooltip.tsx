import { useEffect, useRef, useState, type ReactNode } from "react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";

const SIDE_PANE_TAB_TOOLTIP_DELAY_MS = 1_500;

export function SidePaneTabTitleTooltip({
  children,
  isDragging,
  title,
}: {
  children: ReactNode;
  isDragging: boolean;
  title: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  // The tooltip is for the pointer only: a tab that takes focus after a click or a shortcut must not leave a floating
  // tooltip over the content (council round 2, item 11).
  const hoveringRef = useRef(false);

  useEffect(() => {
    if (isDragging) {
      // Dress off the open state after the start, and avoid dress off the old state when it ends tab The Restoration tooltip.
      setIsOpen(false);
    }
  }, [isDragging]);

  return (
    <TooltipProvider delayDuration={SIDE_PANE_TAB_TOOLTIP_DELAY_MS} skipDelayDuration={0}>
      <div
        className="contents"
        onPointerMove={() => { hoveringRef.current = true; }}
        onPointerLeave={() => { hoveringRef.current = false; setIsOpen(false); }}
        onPointerDown={() => setIsOpen(false)}
      >
        <ControlHintTooltip
          title={title}
          side="bottom"
          // ControlHintTooltip Add to the ordinary button shrink-0; side tab The capacity of extension should be retained.
          triggerClassName="shrink"
          open={isOpen && !isDragging}
          onOpenChange={(open) => setIsOpen(isDragging ? false : open && hoveringRef.current)}
        >
          {children}
        </ControlHintTooltip>
      </div>
    </TooltipProvider>
  );
}
