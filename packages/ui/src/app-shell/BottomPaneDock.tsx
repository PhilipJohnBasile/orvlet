// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The bottom pane when it spans more than the conversation column (specs/side-pane-layout.md,
// "Bottom alignment", row 2123). It is laid over the bottom of the workspace shell across the columns
// the chosen mode spans; those columns (and only those) end above it through the shell's
// data-bottom-dock attribute and --workspace-bottom-dock-height variable, so an unspanned side column
// runs to the bottom and owns its lower corner. Centre only keeps the pane in the conversation column.
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";
import { cn } from "@/components/lib/utils.js";
import {
  BOTTOM_DOCK_MIN_HEIGHT_PX,
  clampBottomDockHeight,
  unionDockRect,
  useBottomAlignmentStore,
  type BottomDockRect,
  type BottomDockTarget,
} from "@/lib/bottomAlignment.js";

// The terminal body (xterm and its addons) loads on first open (specs/desktop-build-contract.md).
const Terminal = lazy(() => import("@/Terminal.js").then((module) => ({ default: module.Terminal })));

const TARGET_SELECTORS: Record<BottomDockTarget, string> = {
  sidebar: "#sidebar",
  conversation: '[data-panel][id="conversation-column"]',
  "side-pane": '[data-panel][id="browser"]',
};

function measure(shell: HTMLElement, targets: readonly BottomDockTarget[]): BottomDockRect | null {
  const shellRect = shell.getBoundingClientRect();
  const columns = targets
    .map((target) => shell.querySelector<HTMLElement>(TARGET_SELECTORS[target]))
    .filter((element): element is HTMLElement => element !== null)
    .map((element) => element.getBoundingClientRect())
    .filter((rect) => rect.width > 0);
  return unionDockRect(shellRect, columns);
}

export function BottomPaneDock({
  shell,
  targets,
  open,
  services,
  workspaceAbsPath,
  workspaceIdentity,
  openWorkspaceKeys,
  onClose,
  onOpenBrowserUrl,
}: {
  shell: HTMLElement | null;
  targets: readonly BottomDockTarget[];
  open: boolean;
  services: IServiceAccessor;
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  openWorkspaceKeys?: string[];
  onClose: () => void;
  onOpenBrowserUrl: (url: string) => void;
}) {
  const height = useBottomAlignmentStore((state) => state.height);
  const setHeight = useBottomAlignmentStore((state) => state.setHeight);
  const [rect, setRect] = useState<BottomDockRect | null>(null);
  const [resizing, setResizing] = useState(false);
  const [hasRendered, setHasRendered] = useState(open);
  const targetsKey = targets.join("|");
  const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);

  useEffect(() => {
    if (open) setHasRendered(true);
  }, [open]);

  // Follow the spanned columns as the shell, the sidebar and the panels resize.
  useLayoutEffect(() => {
    if (!shell) return;
    const update = () => {
      const next = measure(shell, targets);
      setRect((current) =>
        current && next && current.left === next.left && current.width === next.width && current.bottom === next.bottom
          ? current
          : next,
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(shell);
    for (const target of targets) {
      const element = shell.querySelector<HTMLElement>(TARGET_SELECTORS[target]);
      if (element) observer.observe(element);
    }
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
    // targetsKey stands for the ordered target list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shell, targetsKey, open]);

  const shownHeight = open ? clampBottomDockHeight(height, shell ? shell.getBoundingClientRect().height * 0.5 : Number.POSITIVE_INFINITY) : 0;

  // The spanned columns end above the pane: attribute + variable on the shell, removed with the dock.
  useLayoutEffect(() => {
    if (!shell) return;
    shell.setAttribute("data-bottom-dock", targets.join(" "));
    shell.style.setProperty("--workspace-bottom-dock-height", `${shownHeight}px`);
    return () => {
      shell.removeAttribute("data-bottom-dock");
      shell.style.removeProperty("--workspace-bottom-dock-height");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shell, targetsKey, shownHeight]);

  const onResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = { startY: event.clientY, startHeight: height };
      setResizing(true);
    },
    [height],
  );
  const onResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const maxPx = shell ? shell.getBoundingClientRect().height * 0.5 : Number.POSITIVE_INFINITY;
      setHeight(clampBottomDockHeight(drag.startHeight + (drag.startY - event.clientY), maxPx));
    },
    [setHeight, shell],
  );
  const onResizeEnd = useCallback(() => {
    dragRef.current = null;
    setResizing(false);
  }, []);

  if (!shell || !rect) return null;
  return (
    <div
      data-bottom-pane-dock={targets.join(" ")}
      data-open={open ? "true" : "false"}
      style={{ left: rect.left, width: rect.width, bottom: rect.bottom, height: shownHeight }}
      className={cn(
        "absolute z-10 overflow-hidden border-t border-border bg-background",
        !open && "pointer-events-none border-transparent opacity-0",
      )}
    >
      {open ? (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize the bottom pane"
          aria-valuemin={BOTTOM_DOCK_MIN_HEIGHT_PX}
          aria-valuenow={shownHeight}
          data-bottom-pane-resize-handle="true"
          className={cn(
            "absolute inset-x-0 top-0 z-10 h-1 cursor-row-resize touch-none after:absolute after:inset-x-3 after:top-0 after:h-0.5 after:rounded-full after:bg-foreground-subtlest/50 after:opacity-0 after:transition-opacity hover:after:opacity-100",
            resizing && "after:opacity-100",
          )}
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
        />
      ) : null}
      {hasRendered ? (
        <div aria-hidden={!open} inert={!open} className="h-full">
          <ScopedErrorBoundary scope="workspace-terminal" resetKeys={[workspaceKey]} variant="panel" className="h-full">
            <Suspense fallback={null}>
              <Terminal
                services={services}
                cwd={workspaceAbsPath}
                workspaceIdentity={workspaceIdentity}
                openWorkspaceKeys={openWorkspaceKeys}
                isVisible={open}
                isPanelResizing={resizing}
                onClose={onClose}
                onOpenBrowserUrl={onOpenBrowserUrl}
              />
            </Suspense>
          </ScopedErrorBoundary>
        </div>
      ) : null}
    </div>
  );
}
