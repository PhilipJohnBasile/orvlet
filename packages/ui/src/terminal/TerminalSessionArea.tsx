/**
 * The terminal panel's session area (specs/terminal-workbench.md, "Split grid and broadcast
 * input"): tabs (one terminal shown) or a grid of every terminal of the project. The session
 * components keep the same place in the tree in both layouts, so switching never restarts a shell.
 */
import { useCallback, useRef, useState } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { terminalInstanceRegistry } from "@/terminal/terminalInstanceRegistry.js";
import { TerminalSession } from "@/terminal/LazyTerminalSession.js";

export interface TerminalAreaSession {
  id: string;
  workspaceKey: string;
  services: IServiceAccessor;
  cwd?: string;
  reattach?: boolean;
  shellProfileId?: string;
  label?: string;
  restoredScrollback?: string;
  handoffId?: string;
  title: string;
}

export function TerminalSessionArea({
  sessions,
  workspaceKey,
  activeSessionId,
  gridSessionIds,
  gridActive,
  floatingSessionId = null,
  onDock,
  broadcastActive,
  isVisible,
  isPanelResizing,
  onActivate,
  onShellLabelChange,
  onExit,
  onOpenBrowserUrl,
  onRestored,
  onTitleChange,
  predictiveEchoEnabled = true,
}: {
  sessions: readonly TerminalAreaSession[];
  workspaceKey: string;
  activeSessionId: string | null;
  /** The current project's terminals, in tab order. */
  gridSessionIds: readonly string[];
  gridActive: boolean;
  /** The terminal that floats above the window instead of filling the panel. */
  floatingSessionId?: string | null;
  onDock?: () => void;
  broadcastActive: boolean;
  isVisible: boolean;
  isPanelResizing: boolean;
  onActivate: (sessionId: string) => void;
  onShellLabelChange: (sessionId: string, shellLabel: string | null) => void;
  onExit: (sessionId: string, exitCode: number) => void;
  onOpenBrowserUrl: (url: string) => void;
  onRestored: (sessionId: string) => void;
  /** Row 2696: the terminal host's custom tab name, when one is set. */
  onTitleChange?: (sessionId: string, title: string) => void;
  predictiveEchoEnabled?: boolean;
}) {
  const broadcastRef = useRef<{ on: boolean; targets: readonly string[] }>({ on: false, targets: [] });
  broadcastRef.current = { on: broadcastActive, targets: gridSessionIds };

  /** Broadcast input: what is typed in one grid terminal is written to every other one. */
  const handleSessionInput = useCallback((sessionId: string, data: string) => {
    const { on, targets } = broadcastRef.current;
    if (!on || !targets.includes(sessionId)) return;
    for (const targetId of targets) {
      if (targetId === sessionId) continue;
      const target = terminalInstanceRegistry.get(targetId);
      if (target) void target.services.terminalService.write({ id: target.terminalId, data }).catch(() => undefined);
    }
  }, []);

  // A floating terminal keeps its place in the tree and only changes its box, so its shell never restarts.
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const dragStart = useRef<{ x: number; y: number; origin: { x: number; y: number } } | null>(null);

  const columns = gridSessionIds.length <= 3 ? gridSessionIds.length : gridSessionIds.length === 4 ? 2 : 3;

  return (
    <div
      className={cn("min-h-0 flex-1 overflow-hidden", gridActive ? "grid gap-2" : "relative")}
      style={gridActive ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoRows: "minmax(0, 1fr)" } : undefined}
      data-testid={gridActive ? "terminal-grid" : undefined}
    >
      {sessions.map((session) => {
        const inWorkspace = session.workspaceKey === workspaceKey;
        const inGrid = gridActive && inWorkspace;
        const isActive = session.id === activeSessionId;
        const floating = floatingSessionId === session.id && inWorkspace;
        const shown = inGrid || (inWorkspace && isActive) || floating;
        return (
          <div
            key={session.id}
            className={cn(
              floating
                ? "fixed bottom-8 right-8 z-50 flex h-80 w-[36rem] max-w-[90vw] resize flex-col overflow-hidden rounded-md border border-border bg-background shadow-2xl"
                : inGrid
                  ? "flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border"
                  : "absolute inset-0 flex flex-col",
              inGrid && (isActive ? "border-primary" : "border-border"),
              inGrid && broadcastActive && "ring-2 ring-warning",
              !shown && "hidden",
            )}
            onMouseDownCapture={inGrid ? () => onActivate(session.id) : undefined}
            data-terminal-grid-cell={inGrid ? "" : undefined}
            data-terminal-floating={floating ? "" : undefined}
            style={floating ? { transform: `translate(${dragOffset.x}px, ${dragOffset.y}px)` } : undefined}
          >
            {floating ? (
              <div
                className="flex shrink-0 cursor-move items-center justify-between border-b border-border bg-muted px-2 py-1 text-ui-xs"
                data-testid="terminal-floating-header"
                onPointerDown={(event) => {
                  if ((event.target as HTMLElement).closest("button")) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  dragStart.current = { x: event.clientX, y: event.clientY, origin: dragOffset };
                }}
                onPointerMove={(event) => {
                  const start = dragStart.current;
                  if (start) setDragOffset({ x: start.origin.x + event.clientX - start.x, y: start.origin.y + event.clientY - start.y });
                }}
                onPointerUp={() => {
                  dragStart.current = null;
                }}
              >
                <span className="truncate">{session.title}</span>
                <button type="button" className="rounded px-1.5 hover:bg-hover" data-testid="terminal-dock-button" onClick={onDock}>
                  Dock
                </button>
              </div>
            ) : null}
            {inGrid ? <div className="shrink-0 truncate px-2 py-0.5 text-ui-xs text-foreground-subtle">{session.title}</div> : null}
            <div className="min-h-0 flex-1">
              <TerminalSession
                sessionId={session.id}
                services={session.services}
                cwd={session.cwd}
                isVisible={isVisible && shown}
                isPanelResizing={isPanelResizing}
                onShellLabelChange={onShellLabelChange}
                onExit={onExit}
                onOpenBrowserUrl={onOpenBrowserUrl}
                workspaceKey={session.workspaceKey === "__default__" ? undefined : session.workspaceKey}
                reattach={session.reattach === true}
                shellProfileId={session.shellProfileId}
                {...(session.restoredScrollback ? { initialScrollback: session.restoredScrollback } : {})}
                {...(session.handoffId ? { handoffId: session.handoffId } : {})}
                predictiveEchoEnabled={predictiveEchoEnabled}
                onRestored={onRestored}
                onTitleChange={onTitleChange}
                label={session.title}
                onInput={handleSessionInput}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
