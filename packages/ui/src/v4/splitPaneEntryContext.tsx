// Availability switch for the sidebar session item's "open in split pane" entry point.
// session workbench groups are supported on desktop and the regular web app; not on phone or /remote web-remote.
// Context instead of threading props through levels: the session context menu and drag source are used in several places.
// Shared with the sidebar section; the source is determined in one place, WorkspaceShellLayout.
import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";
import type { WorkbenchSessionTarget } from "@/v4/workbenchSessionPlacement.js";

export type V4SplitPaneSessionTarget = WorkbenchSessionTarget;

interface V4SplitPaneEntryContextValue {
  readonly enabled: boolean;
  readonly canOpenSession: (target: V4SplitPaneSessionTarget) => boolean;
  readonly openSession: (target: V4SplitPaneSessionTarget) => void;
  readonly canMoveSession: (target: V4SplitPaneSessionTarget) => boolean;
  readonly moveSession: (target: V4SplitPaneSessionTarget) => void;
}

const DEFAULT_SPLIT_PANE_ENTRY_CONTEXT: V4SplitPaneEntryContextValue = {
  enabled: false,
  canOpenSession: () => false,
  openSession: () => {},
  canMoveSession: () => false,
  moveSession: () => {},
};

const V4SplitPaneEntryContext = createContext<V4SplitPaneEntryContextValue>(
  DEFAULT_SPLIT_PANE_ENTRY_CONTEXT,
);

export function V4SplitPaneEntryProvider({
  enabled,
  canOpenSession,
  onOpenSession,
  canMoveSession,
  onMoveSession,
  children,
}: {
  enabled: boolean;
  canOpenSession: (target: V4SplitPaneSessionTarget) => boolean;
  onOpenSession: (target: V4SplitPaneSessionTarget) => void;
  canMoveSession?: (target: V4SplitPaneSessionTarget) => boolean;
  onMoveSession?: (target: V4SplitPaneSessionTarget) => void;
  children: ReactNode;
}) {
  const controllerRef = useRef({ canOpenSession, onOpenSession, canMoveSession, onMoveSession });
  controllerRef.current = { canOpenSession, onOpenSession, canMoveSession, onMoveSession };
  const value = useMemo<V4SplitPaneEntryContextValue>(
    () => ({
      enabled,
      canOpenSession: (target) => enabled && controllerRef.current.canOpenSession(target),
      openSession: (target) => {
        if (enabled) controllerRef.current.onOpenSession(target);
      },
      canMoveSession: (target) =>
        enabled && Boolean(controllerRef.current.canMoveSession?.(target)),
      moveSession: (target) => {
        if (enabled && controllerRef.current.canMoveSession?.(target)) {
          controllerRef.current.onMoveSession?.(target);
        }
      },
    }),
    [enabled],
  );
  return (
    <V4SplitPaneEntryContext.Provider value={value}>{children}</V4SplitPaneEntryContext.Provider>
  );
}

/** Right-click entry shell decision; avoids the task row being wrapped by the active group/draft pane owner. */
export function useV4SplitPaneEntry(): V4SplitPaneEntryContextValue {
  return useContext(V4SplitPaneEntryContext);
}
