// Zustand store for the split-screen layout/focus layer.
// Models and pure state machines in paneLayoutTree.ts, and persistence in paneLayoutPersistence.ts —
// This file only sets up the store and subscribes to persistence, and re-exports both (a single entry point for consumers).
import { create } from "zustand";
import { isRendererReloadNavigation } from "@/lib/rendererNavigation.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { persistPaneLayout, readPersistedPaneLayout } from "@/v4/paneLayoutPersistence.js";
import {
  bindPaneSession,
  closePane,
  confirmRestoredPaneSession,
  focusPane,
  INITIAL_PANE_LAYOUT,
  openSessionInNewPane,
  replacePaneBinding,
  setPaneLayoutSplitSpan,
  setSplitNodeRatio,
  splitPaneAt,
  splitPaneAtSide,
  type PaneBinding,
  type PaneLayoutSnapshot,
  type PaneSplitSide,
  type PaneWorkspaceScope,
  type SplitDirection,
} from "@/v4/paneLayoutTree.js";

const persistedPaneLayoutAtModuleLoad = readPersistedPaneLayout();
const restoredPaneLayoutAtModuleLoad = isRendererReloadNavigation() && !isTaskWindow()
  ? persistedPaneLayoutAtModuleLoad
  : null;

/** Cold start handling: recognize and clean up the layout left by the last renderer, but do not restore it this time. */
export function hadPersistedPaneLayoutAtModuleLoad(): boolean {
  return persistedPaneLayoutAtModuleLoad !== null;
}

export * from "@/v4/paneLayoutTree.js";
export * from "@/v4/paneLayoutPersistence.js";

interface PaneLayoutStore extends PaneLayoutSnapshot {
  /** In the anchor pane, separate from the draft pane (connected scope; the first createSession is linked here). */
  splitPane: (
    anchorPaneId: string,
    direction: SplitDirection,
    scope: PaneWorkspaceScope,
    spanFull?: boolean,
  ) => void;
  /** Split-down width toggle for an open bottom split (same snapshot owner). */
  setSplitSpan: (splitId: string, full: boolean) => void;
  /** In the anchor pane, the four sides link to session panes (draft drop / non-group entry point). */
  splitPaneWithBinding: (anchorPaneId: string, side: PaneSplitSide, binding: PaneBinding) => void;
  /** Sidebar entry: opened → focus or split the focused pane and link it to the right session. */
  openSessionInNewPane: (scope: PaneWorkspaceScope, sessionId: string) => void;
  /** Draft temporary arrangement: a normal sidebar click only replaces the focused secondary, not the primary draft. */
  replacePaneBinding: (paneId: string, binding: PaneBinding) => void;
  closePane: (paneId: string) => void;
  focusPane: (paneId: string) => void;
  bindPaneSession: (paneId: string, sessionId: string) => void;
  setSplitRatio: (splitId: string, ratio: number) => void;
  confirmRestoredPaneSession: (paneId: string) => void;
  /** New task creation / returning from the screen returns to the screen's primary panel. */
  resetToPrimaryPane: () => void;
}

/** Each window action is stable and can be passed directly to a memoized component. */
export const usePaneLayoutStore = create<PaneLayoutStore>()((set) => ({
  // Only the same renderer reload restores the layout from localStorage; app cold start begins from a primary draft.
  ...(restoredPaneLayoutAtModuleLoad ?? INITIAL_PANE_LAYOUT),

  splitPane: (anchorPaneId, direction, scope, spanFull) => {
    set((state) =>
      splitPaneAt(
        state,
        anchorPaneId,
        direction,
        {
          workspaceScope: scope,
          sessionId: null,
        },
        spanFull ? { spanFull: true } : undefined,
      ),
    );
  },

  setSplitSpan: (splitId, full) => {
    set((state) => setPaneLayoutSplitSpan(state, splitId, full));
  },

  splitPaneWithBinding: (anchorPaneId, side, binding) => {
    set((state) => splitPaneAtSide(state, anchorPaneId, side, binding));
  },

  openSessionInNewPane: (scope, sessionId) => {
    set((state) => openSessionInNewPane(state, scope, sessionId));
  },

  replacePaneBinding: (paneId, binding) => {
    set((state) => replacePaneBinding(state, paneId, binding));
  },

  closePane: (paneId) => {
    set((state) => closePane(state, paneId));
  },

  focusPane: (paneId) => {
    set((state) => focusPane(state, paneId));
  },

  bindPaneSession: (paneId, sessionId) => {
    set((state) => bindPaneSession(state, paneId, sessionId));
  },

  setSplitRatio: (splitId, ratio) => {
    set((state) => setSplitNodeRatio(state, splitId, ratio));
  },

  confirmRestoredPaneSession: (paneId) => {
    set((state) => confirmRestoredPaneSession(state, paneId));
  },

  resetToPrimaryPane: () => {
    set(INITIAL_PANE_LAYOUT);
  },
}));

// Layout Changes i.e. the persistence (transfer function) no-op when the reference is zustand No notification, no reward in writing).
usePaneLayoutStore.subscribe((state) => {
  // A task window shares localStorage with its owner window but has no split layout of its own.
  if (!isTaskWindow()) {
    persistPaneLayout(state);
  }
});
