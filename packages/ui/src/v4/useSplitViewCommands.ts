// View ▸ Split View (specs/desktop-windows.md, section 1): window shortcut commands of the
// foreground workbench and the native menu state they report. The layout decisions are pure
// (splitViewCommands.ts); this hook binds them to the host's pane actions.
import { useEffect, useMemo, useRef } from "react";
import {
  EMPTY_SPLIT_VIEW_MENU_STATE,
  isSameSplitViewMenuState,
  type IPlatformService,
  type SplitViewMenuState,
} from "@orvlet/shared";
import { useAppKeyboard } from "@/hooks/useAppKeyboard.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { PaneLayoutNode } from "@/v4/paneLayoutTree.js";
import {
  computeSplitViewMenuState,
  cyclePaneId,
  findNeighborPane,
  resolveCloseSplit,
  type SplitMoveDirection,
} from "@/v4/splitViewCommands.js";

// Only one workbench of a window owns the native menu state at a time: the one that became
// foreground last. A workbench that goes to the background clears the state only while it still
// owns it, so the order in which sibling effects run does not matter.
let menuStateOwner: symbol | null = null;
let lastPublishedMenuState: SplitViewMenuState | null = null;

function publishSplitViewMenuState(platform: IPlatformService | null, state: SplitViewMenuState) {
  if (lastPublishedMenuState && isSameSplitViewMenuState(lastPublishedMenuState, state)) return;
  lastPublishedMenuState = state;
  platform?.syncSplitViewMenuState?.(state);
}

export interface SplitViewCommandHost {
  /** Split commands are available (desktop main window, foreground workspace). */
  enabled: boolean;
  /** New sessions may be created (the workspace is not read-only). */
  canCreate: boolean;
  root: PaneLayoutNode;
  focusedPaneId: string;
  /** Moving is off while an in-memory draft pane is shown beside a session group. */
  canMove: boolean;
  paneHasSession: (paneId: string) => boolean;
  newSession: (side: "right" | "down") => void;
  focusPane: (paneId: string) => void;
  swapPanes: (a: string, b: string) => void;
  closePane: (paneId: string) => void;
  keepOnly: (paneId: string) => void;
  /** Maximize the focused pane or restore the layout (specs/desktop-windows.md, "Maximized pane"). */
  toggleMaximizedPane: () => void;
}

export function useSplitViewCommands(host: SplitViewCommandHost): SplitViewMenuState {
  const platform = useOptionalPlatform();
  const menuState = useMemo(() => {
    const state = computeSplitViewMenuState({
      enabled: host.enabled,
      root: host.root,
      focusedPaneId: host.focusedPaneId,
      canMove: host.canMove,
      paneHasSession: host.paneHasSession,
    });
    return host.canCreate ? state : { ...state, canSplit: false };
  }, [host.canCreate, host.canMove, host.enabled, host.focusedPaneId, host.paneHasSession, host.root]);

  const hostRef = useRef(host);
  hostRef.current = host;
  const menuStateRef = useRef(menuState);
  menuStateRef.current = menuState;

  const ownerTokenRef = useRef<symbol>(Symbol("split-view-menu-owner"));
  useEffect(() => {
    const token = ownerTokenRef.current;
    if (!host.enabled) {
      if (menuStateOwner === token) {
        menuStateOwner = null;
        publishSplitViewMenuState(platform, EMPTY_SPLIT_VIEW_MENU_STATE);
      }
      return;
    }
    menuStateOwner = token;
    publishSplitViewMenuState(platform, menuState);
  }, [host.enabled, menuState, platform]);
  useEffect(() => {
    const token = ownerTokenRef.current;
    return () => {
      if (menuStateOwner === token) {
        menuStateOwner = null;
        publishSplitViewMenuState(platform, EMPTY_SPLIT_VIEW_MENU_STATE);
      }
    };
  }, [platform]);

  const commands = useMemo(() => {
    const focusBy = (delta: 1 | -1) => () => {
      const current = hostRef.current;
      if (!menuStateRef.current.canFocusOther) return;
      const next = cyclePaneId(current.root, current.focusedPaneId, delta);
      if (next) current.focusPane(next);
    };
    const move = (direction: SplitMoveDirection) => () => {
      const current = hostRef.current;
      if (!current.enabled || !current.canMove) return;
      const neighbor = findNeighborPane(current.root, current.focusedPaneId, direction);
      if (neighbor) current.swapPanes(current.focusedPaneId, neighbor);
    };
    return {
      splitNewSessionRight: () => {
        if (menuStateRef.current.canSplit) hostRef.current.newSession("right");
      },
      splitNewSessionBelow: () => {
        if (menuStateRef.current.canSplit) hostRef.current.newSession("down");
      },
      focusNextSplitPane: focusBy(1),
      focusPreviousSplitPane: focusBy(-1),
      moveSplitPaneLeft: move("left"),
      moveSplitPaneRight: move("right"),
      moveSplitPaneUp: move("up"),
      moveSplitPaneDown: move("down"),
      closeSplitPane: () => {
        const current = hostRef.current;
        if (!current.enabled) return;
        const decision = resolveCloseSplit(current);
        if (decision?.kind === "close-pane") current.closePane(decision.paneId);
        else if (decision?.kind === "keep-only") current.keepOnly(decision.paneId);
      },
      toggleSplitPaneMaximized: () => {
        if (menuStateRef.current.canToggleMaximized) hostRef.current.toggleMaximizedPane();
      },
    };
  }, []);

  useAppKeyboard(
    host.enabled
      ? commands
      : {
          splitNewSessionRight: null,
          splitNewSessionBelow: null,
          focusNextSplitPane: null,
          focusPreviousSplitPane: null,
          moveSplitPaneLeft: null,
          moveSplitPaneRight: null,
          moveSplitPaneUp: null,
          moveSplitPaneDown: null,
          toggleSplitPaneMaximized: null,
          closeSplitPane: null,
        },
  );
  return menuState;
}

/** Moves keyboard focus into the pane's composer after a Focus Next/Previous command. */
export function focusPaneComposer(container: HTMLElement | null, paneId: string): void {
  if (!container || typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    const pane = Array.from(container.querySelectorAll<HTMLElement>("[data-pane-id]")).find(
      (element) => element.dataset.paneId === paneId,
    );
    const editor = pane?.querySelector<HTMLElement>('[contenteditable="true"]');
    (editor ?? pane)?.focus({ preventScroll: true });
  });
}
