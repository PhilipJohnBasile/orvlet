// A terminal box that can float above the window (specs/terminal-floating-pane.md, row 2492). The children keep their place in the
// tree whether it floats or not, so the shell and its scrollback never restart; only the box's classes and a drag header change.
import { useRef, useState, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";

export function FloatingTerminalBox({
  floating,
  title,
  onDock,
  className,
  children,
}: {
  floating: boolean;
  title: string;
  onDock: () => void;
  /** Classes of the docked box. */
  className?: string;
  children: ReactNode;
}) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; origin: { x: number; y: number } } | null>(null);
  return (
    <div
      className={cn(
        floating
          ? "fixed bottom-8 right-8 z-50 flex h-80 w-[36rem] max-w-[90vw] resize flex-col overflow-hidden rounded-md border border-border bg-background shadow-2xl"
          : className,
      )}
      data-terminal-floating={floating ? "" : undefined}
      style={floating ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined}
    >
      {floating ? (
        <div
          className="flex shrink-0 cursor-move items-center justify-between border-b border-border bg-muted px-2 py-1 text-ui-xs"
          data-testid="terminal-floating-header"
          onPointerDown={(event) => {
            if ((event.target as HTMLElement).closest("button")) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { x: event.clientX, y: event.clientY, origin: offset };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start) setOffset({ x: start.origin.x + event.clientX - start.x, y: start.origin.y + event.clientY - start.y });
          }}
          onPointerUp={() => {
            drag.current = null;
          }}
        >
          <span className="truncate">{title}</span>
          <button type="button" className="rounded px-1.5 hover:bg-hover" data-testid="terminal-dock-button" onClick={onDock}>
            Dock
          </button>
        </div>
      ) : null}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
