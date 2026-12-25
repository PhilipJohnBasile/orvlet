import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { RefObject } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import type { IServiceAccessor } from "@orvlet/services";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";
import { cn } from "@/components/lib/utils.js";
import { ResizableHandle, ResizablePanel } from "@/components/ui/resizable.js";

// The terminal body (xterm and its addons) loads on first open (specs/desktop-build-contract.md).
const Terminal = lazy(() => import("@/Terminal.js").then((module) => ({ default: module.Terminal })));

export function AnimatedTerminalPanel({
  services,
  workspaceAbsPath,
  workspaceIdentity,
  openWorkspaceKeys,
  isVisible,
  mountTerminal = true,
  frameClassName = "border-t border-border",
  panelRef,
  panelElementRef,
  onClose,
  onOpenBrowserUrl,
}: {
  services: IServiceAccessor;
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  openWorkspaceKeys?: string[];
  isVisible: boolean;
  /** False while the bottom pane lives in the bottom dock instead (specs/side-pane-layout.md, "Bottom alignment"). */
  mountTerminal?: boolean;
  frameClassName?: string;
  panelRef: RefObject<PanelImperativeHandle | null>;
  panelElementRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onOpenBrowserUrl: (url: string) => void;
}) {
  const [hasRenderedTerminal, setHasRenderedTerminal] = useState(isVisible);
  const [isTerminalPanelResizing, setIsTerminalPanelResizing] = useState(false);
  const isDragCollapsible = !isVisible;
  const isResizeDisabled = !isVisible;
  const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;

  const finishTerminalPanelResize = useCallback(() => {
    setIsTerminalPanelResizing(false);
  }, []);

  const handleTerminalPanelResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isVisible || (event.pointerType === "mouse" && event.button !== 0)) {
        return;
      }

      // The terminal panel emits ResizeObserver callbacks continuously while animating.
      // Register on the window so TerminalSession is dragged through resize at a low frequency, then flush the final size afterward.
      setIsTerminalPanelResizing(true);
    },
    [isVisible],
  );

  useEffect(() => {
    if (isVisible) {
      // A terminal session should not be created before the first launch, otherwise the user ends up with a terminal they never opened
      // It would also create xterm and the backend terminal process. Changed here to render again on first launch,
      // Subsequent collapses only hide it rather than delete it, so the session is retained and repeated startup is avoided.
      setHasRenderedTerminal(true);
    }
  }, [isVisible]);

  useEffect(() => {
    if (!isVisible) {
      setIsTerminalPanelResizing(false);
    }
  }, [isVisible]);

  useEffect(() => {
    if (!isTerminalPanelResizing) {
      return;
    }

    window.addEventListener("pointerup", finishTerminalPanelResize);
    window.addEventListener("pointercancel", finishTerminalPanelResize);
    window.addEventListener("blur", finishTerminalPanelResize);
    return () => {
      window.removeEventListener("pointerup", finishTerminalPanelResize);
      window.removeEventListener("pointercancel", finishTerminalPanelResize);
      window.removeEventListener("blur", finishTerminalPanelResize);
    };
  }, [finishTerminalPanelResize, isTerminalPanelResizing]);

  return (
    <>
      {isVisible ? (
        <ResizableHandle
          data-workspace-terminal-resize-handle="true"
          className={cn(
            "aria-[orientation=horizontal]:h-px aria-[orientation=horizontal]:w-full aria-[orientation=horizontal]:mx-0 aria-[orientation=horizontal]:translate-y-0 aria-[orientation=horizontal]:[mask-image:none] aria-[orientation=horizontal]:[-webkit-mask-image:none] bg-border hover:bg-border data-[separator=hover]:bg-border data-[separator=active]:bg-border focus-visible:bg-border before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-[''] after:pointer-events-none after:absolute after:rounded-full after:bg-foreground-subtlest/50 after:opacity-0 after:transition-opacity after:content-[''] after:inset-x-[var(--workspace-panel-radius,var(--radius-xl))] after:h-0.5 hover:after:opacity-100 data-[separator=hover]:after:opacity-100 data-[separator=active]:after:opacity-100 focus-visible:after:opacity-100",
            isTerminalPanelResizing && "after:opacity-100",
          )}
          onPointerCancel={finishTerminalPanelResize}
          onPointerDown={handleTerminalPanelResizeStart}
          onPointerUp={finishTerminalPanelResize}
        />
      ) : null}
      <ResizablePanel
        id="terminal"
        panelRef={panelRef}
        elementRef={panelElementRef}
        defaultSize="0px"
        minSize="140px"
        maxSize="50%"
        collapsedSize="0px"
        // Dragging the terminal panel down to the minimum height collapses it directly, sharing the same trigger condition as manual collapse.
        // Here, overlap is permitted only when the terminal is explicitly closed; keep the original toggle animation while removing the "track-to-minimum auto-collapse".
        collapsible={isDragCollapsible}
        // When ResizableHandle is not rendered, the collapsed panel's edge continues to be a draggable hot area.
        // Disable the resize handle for the hidden terminal panel to prevent users from dragging it out from the edge.
        disabled={isResizeDisabled}
        className={cn(
          "transition-opacity duration-200 ease-out",
          isVisible ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <div
          data-workspace-terminal-frame="true"
          className={cn("h-full overflow-hidden bg-background", frameClassName)}
        >
          {hasRenderedTerminal && mountTerminal ? (
            // inert with aria-hidden: the hidden terminal stays mounted, and its focusable parts
            // (the xterm input, tabs, find bar) must leave the tab order too.
            <div aria-hidden={!isVisible} inert={!isVisible} className="h-full">
              {/* terminal Not rendering before the first launch, avoiding meaningless initialization;
                  After the first launch, it is kept hanging, only hidden and not removed when it is picked up, so the next launch can directly reuse the existing session. */}
              <ScopedErrorBoundary
                scope="workspace-terminal"
                resetKeys={[workspaceKey]}
                variant="panel"
                className="h-full"
              >
                <Suspense fallback={null}>
                  <Terminal
                    services={services}
                    cwd={workspaceAbsPath}
                    workspaceIdentity={workspaceIdentity}
                    openWorkspaceKeys={openWorkspaceKeys}
                    isVisible={isVisible}
                    isPanelResizing={isTerminalPanelResizing}
                    onClose={onClose}
                    onOpenBrowserUrl={onOpenBrowserUrl}
                  />
                </Suspense>
              </ScopedErrorBoundary>
            </div>
          ) : null}
        </div>
      </ResizablePanel>
    </>
  );
}
